/**
 * The storage node program's commands (storage-node.md §6, steps 8 and 9; ARCHITECTURE §8.6): init, join, run, status.
 * A local disk, or one in front of the operator's S3 account. Loaded by headless-program-main.ts once the WebRTC globals are in place.
 */
import { join } from 'node:path';
import { startServerNode, type ServerNode } from './headless-node';
import { noBlocks } from './headless-no-blocks';
import { SmokeStore } from '../network/smoke-store';
import { bakedBootstrapAddrs, peerIdFromMultiaddr } from '../network/p2p/relay-info';
import { joinFingerprint } from '../engine/core/join-request';
import type { ServedBlocks } from './block-store-served';
import { RecordDir } from './file-records-dir';
import { FillerDir } from './program-filler';
import { onQuorum, publishQuorum } from './headless-relay-heads';
import { ConfigError, EXIT_CONFIG, deviceLabel, type ProgramConfig } from './program-config';
import { claimStoreAccount, fillerTight, freeBytes, openStore, prepareStoreDirs, type OpenStore } from './program-dirs';
import { accountFigures, describeAccount, type AccountOptions, type Pause } from './program-account';
import { watchPause } from './program-pause';
import { keepSharedKey, type SharedKey } from './program-group';
import { keepOffer } from './program-offer';
import { figure, NOT_KNOWN, RelayStanding, serveStatus, statusEndpoint, type StatusFigures } from './program-status';
import { exitOnSignals, STOP_WITHIN_MS, type Ending } from './program-process';
import { watchTwin } from './headless-twin';
import { fetchPresence, relayHttpBase } from '../network/account-resolver';

export interface ProgramIo extends Ending {
  /** What the operator asked for (the join request): stdout. Everything else goes to `log`. */
  out(s: string): void;
  /** The owner's answer: from stdin or a file, never the command line, where any user could read it. */
  readAnswer(): Promise<string>;
}

const nodeOptions = (cfg: ProgramConfig, io: ProgramIo) => ({
  dataDir: cfg.dataDir, markDir: cfg.markDir, relays: cfg.relays, log: io.log,
});

/** The account's settings, when the operator gave one. */
const accountOptions = (cfg: ProgramConfig): (AccountOptions & { localGB: number }) | undefined =>
  cfg.s3 ? { s3: cfg.s3, budget: cfg.budget!, localGB: cfg.localGB! } : undefined;

/** Creates the directories and the key, and prints the request the owner pastes under Account → Devices. */
export async function initCommand(cfg: ProgramConfig, io: ProgramIo): Promise<void> {
  const label = deviceLabel(cfg);
  prepareStoreDirs(cfg, true);
  const account = accountOptions(cfg);
  if (account) {
    await claimStoreAccount({ ...cfg, account });
    io.log(`${describeAccount(account.s3)} holds this node's blocks`);
  }
  const s = await startServerNode({ ...nodeOptions(cfg, io), init: true, contentStore: noBlocks });
  try {
    if (joined(s)) { io.log('this device has already joined: nothing to do'); return; }
    io.out(`${s.joinRequest(label)}\n`);
    io.log(`code ${joinFingerprint(s.pub)}: approve only if the app shows the same code`);
    io.log('paste the line above under Account → Devices → Add a server, then give the answer to join on its input');
  } finally { await s.stop(); }
}

export async function joinCommand(cfg: ProgramConfig, io: ProgramIo): Promise<void> {
  prepareStoreDirs(cfg, false);
  const answer = (await io.readAnswer()).trim();
  if (!answer) throw new ConfigError('no answer given: pipe it in, or name a file with --answer-file');
  const s = await startServerNode({ ...nodeOptions(cfg, io), contentStore: noBlocks });
  try {
    if (joined(s)) { io.log('this device has already joined: nothing to do'); return; }
    const r = await s.join(answer);
    if (!r.ok) throw new ConfigError(`not joined: ${r.error}`);
    const g = s.node.ledger.getAccountChain(s.pub)[0];
    io.log(`joined as ${g?.label ?? '?'}; start the service now`);
  } finally { await s.stop(); }
}

export interface Running {
  readonly server: ServerNode;
  readonly blocks: ServedBlocks;
  /** Whether the node takes in nothing new and why, as of now (the disk, the account's limits). */
  paused(): Pause;
  /** Settles, with why, only when another copy of this node runs and this one must stop (headless-twin.ts). */
  readonly mustStop: Promise<string>;
  stop(): Promise<void>;
}

/** Starts serving and keeps the offer registered; resolves once the status socket answers. */
export async function runCommand(cfg: ProgramConfig, io: ProgramIo): Promise<Running> {
  prepareStoreDirs(cfg, false);
  // Held until exit, before the index or the blocks are touched: a second run on the same settings stops here.
  const store: OpenStore = await openStore({ ...cfg, log: io.log, account: accountOptions(cfg) });
  let server: ServerNode | undefined;
  let unwatchPause = () => {};
  let shared: SharedKey | undefined;
  try {
    const records = await RecordDir.open(join(cfg.dataDir, 'records'));
    const served = store.blocks;
    // With an account behind the disk the offer is the account's, which this disk cannot show.
    const dir = new FillerDir(cfg.blocksDir, () => fillerTight(cfg.blocksDir)), filler = store.account ? undefined : dir;
    if (!filler) await dir.clear();
    server = await startServerNode({ ...nodeOptions(cfg, io), contentStore: () => new SmokeStore({ blocks: served, records, filler }) });
    if (!joined(server)) throw new ConfigError('this device has not joined an account: run join first');
    const s = server;
    s.setLeaving(cfg.leaving);
    await s.setRefused(cfg.refuse);
    if (cfg.refuse.length > 0) io.log(`${cfg.refuse.length} file(s) are refused here`);
    unwatchPause = watchPause({ pause: () => store.pause(), say: p => s.setPaused(p), dir: cfg.indexDir, log: io.log });
    const account = store.account;
    // Past the measured account: a refusal at the bucket's root, as a key limited to its prefix gets, says nothing of the blocks.
    if (account) shared = keepSharedKey({ remote: account.remote.s3, where: account.where, dir: cfg.indexDir, use: k => s.setAccountGroup(k), log: io.log });
    const relays = bakedBootstrapAddrs();
    const relayIds = new Set(relays.map(peerIdFromMultiaddr));
    const standing = new RelayStanding(s.node.net);
    const snapshot = async (): Promise<StatusFigures> => {
      const ledger = s.node.ledger;
      const chain = ledger.getAccountChain(s.pub);
      return {
        running: true,
        joined: await figure(() => chain[0]?.type === 'sub-open' ? { as: chain[0].label!, account: chain[0].parent! } : false),
        registered: await figure(() => { const c = ledger.storageProviders.get(s.pub)?.capacityGB; return c && c > 0 ? { capacityGB: c, onRelays: standing.onRelays } : false; }),
        waitingForRelays: s.writesWaiting() ?? null,
        resetTo: standing.resetTo,
        offeredGB: cfg.offerGB,
        blocksHeld: await figure(() => { const st = served.keeper.state(); return st.released + st.spare + st.leased; }),
        bytesHeld: await figure(() => served.bytesUsed()),
        diskFree: await figure(() => freeBytes(cfg.blocksDir)),
        bytesServedSinceStart: served.counts.bytesServed,
        relays: {
          connected: await figure(() => new Set(s.node.net.libp2p.getConnections().map(c => c.remotePeer.toString()).filter(p => relayIds.has(p))).size),
          given: relays.length,
        },
        pay: await figure(async () => { const p = await s.node.storage.payFigures(s.pub); return p && { days: p.days, soFar: String(p.soFar), ...(p.waiting ? { waiting: { amount: String(p.waiting.amount), until: new Date(p.waiting.until).toISOString().slice(0, 10) } } : {}) }; }),
        reachableFromOutside: NOT_KNOWN,
        peerId: await figure(() => s.node.net.libp2p.peerId.toString()),
        paused: store.pause(),
        leaving: cfg.leaving ? await figure(() => s.node.storage.countedOn(s.pub)) : null,
        account: store.account ? accountFigures(store.account, await store.tierState().catch(() => undefined), shared?.figures()) : null,
      };
    };
    const status = await serveStatus(statusEndpoint(cfg.dataDir), snapshot);
    let stopped = false;
    const wakers = new Set<() => void>();
    const sleep = (ms: number) => new Promise<void>(ok => {
      const wake = () => { clearTimeout(t); wakers.delete(wake); ok(); };
      const t = setTimeout(wake, ms);
      wakers.add(wake);
    });
    const ownChain = () => s.node.ledger.getAccountChain(s.pub);
    const registerBlock = () => ownChain().filter(b => b.type === 'storage-register').at(-1);
    let stopFor = (_why: string) => {};
    const mustStop = new Promise<string>(ok => { stopFor = ok; });
    const twin = watchTwin({
      pub: s.pub,
      address: async () => s.node.net.libp2p.peerId.toString(),
      ask: () => fetchPresence(relays.map(relayHttpBase).filter((b): b is string => !!b), s.node.ledger.network, [s.pub]),
      repost: () => s.node.storage.broadcastStorageStatsForLocalProviders(),
      onTwin: stopFor,
      log: io.log,
    });
    void keepOffer(cfg.offerGB, {
      declared: () => s.node.ledger.storageProviders.get(s.pub)?.capacityGB,
      register: async (gb) => twin.suspected() ? { ok: false, error: 'another copy of this node may be running' } : s.registerProvider(gb),
      registerBlock,
      onQuorum: (hash) => onQuorum(relays, s.node.ledger.network, hash, publishQuorum(relays.length), 0),
      resend: (hash) => { const b = ownChain().find(x => x.hash === hash); if (b) s.node.net.publishEngineBlock(b); },
      onRelays: (held) => { standing.onRelays = held; },
      log: io.log,
      sleep,
      stopped: () => stopped,
    });
    if (cfg.leaving) io.log('leaving: takes in nothing new and serves until others have its files; status says when it can be switched off');
    io.log(`running: offering ${cfg.offerGB} GB from ${cfg.blocksDir}${store.account ? ` (${cfg.localGB} GB of it) in front of ${describeAccount(store.account.where)}` : ''}`);
    await store.running();
    return {
      server: s,
      blocks: served,
      paused: () => store.pause(),
      mustStop,
      stop: async () => {
        if (stopped) return;
        stopped = true;
        for (const wake of [...wakers]) wake();
        twin.stop();
        unwatchPause();
        shared?.stop();
        await status.close();
        await s.stop();
        await store.close();
      },
    };
  } catch (e) {
    unwatchPause();
    shared?.stop();
    await server?.stop().catch(() => {});
    await store.close().catch(() => {});
    throw e;
  }
}

const joined = (s: ServerNode) => !!s.node.ledger.getAccountHead(s.pub);

/** `run` as the service runs it: until SIGTERM or SIGINT, then a clean stop, then exit. */
export async function runUntilSignal(cfg: ProgramConfig, io: ProgramIo): Promise<void> {
  const r = await runCommand(cfg, io);
  // Not restarted by the service: only the operator can say which copy stays.
  exitOnSignals(() => r.stop(), io, STOP_WITHIN_MS, { reason: r.mustStop, code: EXIT_CONFIG });
}
