/**
 * The app's NeuronNode in plain Node, its records in a data directory (storage-node.md §2, §3; ARCHITECTURE §8.6).
 * A chain has one writer: before its first write after a start, the server's own chain is checked against every
 * relay it was given (engine/core/head-check.ts), and the key joins the node only if the check passes. After that,
 * every own-chain block, the node's automatic ones included, waits for the one before it to be on the publish
 * quorum (network/node/own-writes.ts).
 */
import { NeuronNode, useContentStore } from '../network/node';
import { bakedBootstrapAddrs, ServerResetError, useNodeRecords, useServerTransport } from '../network/libp2p-network';
import type { SmokeStore } from '../network/smoke-store';
import { useKeyValueStore, type KeyValueStore } from '../network/kv';
import { generateKeyPair, type KeyPair } from '../core/crypto';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { headCheck, type HeadCheck, type LocalChain } from '../engine/core/head-check';
import { acceptJoinAnswer, encodeJoinRequest, newJoinRequest, parseJoinRequest } from '../engine/core/join-request';
import { openDataDir } from './data-dir';
import { checkMarkDir, hasPublished, markPublished } from './published-mark';
import { installServerConstants, PRODUCTION_RELAYS } from './headless-constants';
import { answeredHeadIndex, onQuorum, publishQuorum, relayHeads, type AskOptions } from './headless-relay-heads';
import { QuorumWriteGate } from '../network/node/own-writes';
import { checkpointBeforeSend, checkpointDue } from '../network/node/checkpoints';
import { fetchProviderGenesis, relayHttpBase } from '../network/account-resolver';
import type { KeptReceipts } from '../network/storage/economy';
import { ConfigError } from './program-config';
import { forwardPlan, revokeServed, type ForwardResult } from './program-forward';

export interface ServerNodeOptions {
  dataDir: string;
  /** Outside `dataDir`: where "this key has published" is kept (published-mark.ts). */
  markDir: string;
  /** Create both directories and the device key; without it both must exist. */
  init?: boolean;
  network?: 'testnet' | 'mainnet';
  /** The relays; the baked production relays when absent. */
  relays?: readonly string[];
  /** The block store. */
  contentStore: () => SmokeStore;
  log?: (m: string) => void;
  fetchFn?: typeof fetch;
  /** How long the start check, and each write's wait for the publish quorum, may take. */
  confirmWithinMs?: number;
}

export type Outcome = { ok: true } | { ok: false; error: string };

export interface ServerNode {
  readonly node: NeuronNode;
  /** The device key: its engine account id. */
  readonly pub: string;
  /** The request the owner pastes under Account → Devices; the same until it is answered. */
  joinRequest(label: string): string;
  join(answer: string): Promise<Outcome>;
  registerProvider(capacityGB: number): Promise<Outcome>;
  /** The own-chain head every write waits for to reach the publish quorum, and for how long; undefined: none waits. */
  writesWaiting(): { index: number; waitedMs: number } | undefined;
  /**
   * The download limit is used up since then (this machine's clock), 'full' when only new blocks are refused, undefined
   * once it takes them again (D33.3): said in the node's beacons, so owners place nothing new here and, a lease after
   * the download limit was used up, count nothing held here.
   */
  setPaused(p: number | 'full' | undefined): void;
  /** The shared key of the account its blocks are in, named in its beacons beside the device's (StorageManager.setAccountGroup). */
  setAccountGroup(key: { pub: string; priv: string } | undefined): void;
  /** One try at sending what the chain can spend to the main account in its genesis (program-forward.ts), as one own-chain write. */
  forwardEarnings(): Promise<ForwardResult>;
  stop(): Promise<void>;
}

/** Always safe, whether or not the lost chain was ever sent: a new key cannot fork the old one. */
const MISSING_HELP = '. If it never finished joining, or its records are gone for good: move this data directory away, start'
  + ' with init on an empty one, and pair the new key again under Account → Devices; this key stays unused';

const keyName = (network: string) => `storage_node_key_${network}`;
const requestName = (network: string) => `storage_node_join_request_${network}`;
const receiptsName = (network: string) => `storage_node_receipts_${network}`;

function deviceKey(kv: KeyValueStore, network: string, dataDir: string): KeyPair | null {
  const raw = kv.get(keyName(network));
  if (raw === null) return null;
  // The parser's message would quote the key.
  try { const keys = JSON.parse(raw) as KeyPair; engineKeysFromAppPrivate(keys.priv); return keys; } catch {
    throw new ConfigError(`the device key for ${network} in ${dataDir} is damaged: not started`);
  }
}

/** Module-wide stores (kv, records, content, constants) serve one node: a second would rewire the first. */
let running = false;

/**
 * Opens the data directory, builds and starts the node, and checks the own chain against the relays. Throws,
 * leaving the directory unlocked, when anything is missing, unreadable or unconfirmed.
 */
export async function startServerNode(o: ServerNodeOptions): Promise<ServerNode> {
  if (running) throw new Error('a server node is already running in this process: not started');
  running = true;
  try { return await startOnce(o); } catch (e) { running = false; throw e; }
}

async function startOnce(o: ServerNodeOptions): Promise<ServerNode> {
  const network = o.network ?? 'testnet';
  const log = o.log ?? ((m: string) => console.log(`[storage-node] ${m}`));
  const ask: AskOptions = { fetchFn: o.fetchFn };
  const within = o.confirmWithinMs ?? 30_000;
  installServerConstants(o.relays ?? PRODUCTION_RELAYS);
  const relays = bakedBootstrapAddrs();
  const quorum = publishQuorum(relays.length);
  checkMarkDir(o.markDir, o.dataDir, !!o.init);
  const dir = await openDataDir(o.dataDir, { init: o.init, log });
  let node: NeuronNode | undefined;
  try {
    let keys = deviceKey(dir.kv, network, o.dataDir);
    if (!keys) {
      if (!o.init) throw new ConfigError(`${o.dataDir} holds no device key for ${network}: not started`);
      keys = await generateKeyPair();
      dir.kv.set(keyName(network), JSON.stringify(keys));
    }
    const appKeys = keys;
    const engine = engineKeysFromAppPrivate(appKeys.priv);
    const pub = engine.pub;
    useKeyValueStore(dir.kv);
    useNodeRecords((n) => dir.records(n));
    useContentStore(o.contentStore);
    useServerTransport();
    const started = node = new NeuronNode(network);
    const gate = new QuorumWriteGate({
      governs: (p) => p === pub,
      chain: (p) => started.ledger.getAccountChain(p),
      onQuorum: (hash) => onQuorum(relays, network, hash, quorum, 0, ask),
      relayHeadIndex: (p) => answeredHeadIndex(relays, network, p, relays.length - quorum + 1, ask),
      save: (block) => started.net.saveEngineBlock(block),
      publish: (block) => started.net.publishEngineBlock(block),
      log,
    });
    started.useOwnWriteGate(gate);
    started.net.on('generation:refused', (g) => log(`the network states reset generation ${g}: these records are kept, the operator decides`));
    // Only the operator can answer a reset: no restart helps.
    await started.start().catch((e: unknown) => { throw e instanceof ServerResetError ? new ConfigError(e.message) : e; });
    // Before any write: relays join a shard's topic only once a peer subscribes to it, and a block sent first is lost.
    started.net.subscribeEngineShard(started.ledger.getShardOf(pub));

    const head = () => started.ledger.getAccountHead(pub);
    const local = (): LocalChain => ({
      index: head()?.index ?? -1,
      hashAt: (i) => started.ledger.getAccountChain(pub).find(b => b.index === i)?.hash,
      publishedBefore: hasPublished(o.markDir, network, pub),
    });
    // Unconfirmed is retried: the node republishes its chain once connected, and relays may lag. Monotonic: a clock
    // stepped at boot must not stretch or cut the wait.
    const deadline = performance.now() + within;
    let check: HeadCheck;
    for (;;) {
      check = headCheck(local(), await relayHeads(relays, network, pub, local(), ask), quorum);
      if (check.write || check.reason !== 'unconfirmed' || performance.now() >= deadline) break;
      await new Promise(r => setTimeout(r, 2_000));
    }
    if (!check.write) {
      const why = `refusing to write (${check.reason}): ${check.detail}`;
      // `missing` is this disk's own fact. The others are relays' words, and one relay's lie must not stop a node for good.
      throw check.reason === 'missing' ? new ConfigError(why + MISSING_HELP) : new Error(why);
    }
    let kept: KeptReceipts | undefined;
    if (head()) {
      started.addLocalKey(pub, appKeys);
      void gate.settle(pub);   // the check asks less than the publish quorum: a head short of it is sent again
      // Before the node takes a receipt: what readers handed it before a restart is income not yet settled.
      kept = started.storage.keepReceiptsIn(dir.kv, receiptsName(network));
    }
    log(`started as ${pub.slice(0, 12)}… with its chain to #${head()?.index ?? -1}`);
    if (quorum === relays.length) {
      log(`each block needs all ${relays.length} relay(s): while any one is down, this node writes nothing (give it more relays)`);
    }

    /** The publish rule (the gate asks once; a command waits up to `within`). */
    const onQuorumNow = async (hash: string) => {
      const held = await onQuorum(relays, network, hash, quorum, within, ask);
      if (held) gate.confirm(pub, hash);
      return held;
    };
    const headOnQuorum = async () => { const h = head(); return !h || onQuorumNow(h.hash); };
    const published = async (hash: string): Promise<Outcome> => await onQuorumNow(hash)
      ? { ok: true } : { ok: false, error: `written, but fewer than ${quorum} relay(s) hold it yet` };

    // A revoke is for good: once seen, nothing more is asked or sent.
    const bases = () => relays.map(relayHttpBase).filter((b): b is string => !!b);
    let revoked = false;
    const isRevoked = async (main: string): Promise<boolean> => {
      if (revoked || started.ledger.cutOffOf(pub)) return revoked = true;
      const answers = await fetchProviderGenesis(bases(), network, [pub], ask.fetchFn);
      return revoked = revokeServed(answers, pub, main, started.ledger.checkpointPolicy);
    };
    const spendable = () => BigInt(started.ledger.getAccountBalance(pub));

    let stopped = false;
    return {
      node: started,
      pub,
      joinRequest(label) {
        if (head()) throw new Error('this device has already joined');
        const stored = dir.kv.get(requestName(network));
        const old = stored === null ? undefined : parseJoinRequest(stored).request;
        if (old && old.label === label && old.child === pub && old.network === network) return stored!;
        const text = encodeJoinRequest(newJoinRequest(network, pub, label));
        dir.kv.set(requestName(network), text);
        return text;
      },
      async join(answer) {
        if (head()) return { ok: false, error: 'this device has already joined' };
        const stored = dir.kv.get(requestName(network));
        const request = stored === null ? undefined : parseJoinRequest(stored).request;
        if (!request) return { ok: false, error: 'no request was made on this device' };
        const accepted = acceptJoinAnswer(answer, request);
        if (!accepted.delegation) return { ok: false, error: accepted.error ?? 'answer refused' };
        // Before the block exists: from here on, an empty chain for this key is a lost one.
        markPublished(o.markDir, network, pub);
        const r = started.ledger.openFromJoinAnswer(engine, request, answer);
        if (!r.block) return { ok: false, error: r.error ?? 'not joined' };
        await started.net.saveEngineBlock(r.block);
        started.addLocalKey(pub, appKeys);
        started.net.publishEngineBlock(r.block);
        return published(r.block.hash);
      },
      async registerProvider(capacityGB) {
        if (!head()) return { ok: false, error: 'join an account first' };
        if (!await headOnQuorum()) return { ok: false, error: `the last block is not on ${quorum} relay(s) yet` };
        const r = await started.registerStorage(pub, capacityGB, appKeys);
        if (!r.success) return { ok: false, error: r.error ?? 'not registered' };
        return published(head()!.hash);   // saved by the gate before it let the next write in
      },
      writesWaiting: () => gate.waiting(pub),
      setPaused: (p) => started.storage.setPaused(p),
      setAccountGroup: (key) => started.storage.setAccountGroup(key),
      async forwardEarnings(): Promise<ForwardResult> {
        const first = forwardPlan(started.ledger.getAccountChain(pub), spendable(), Date.now());
        if (!('amount' in first)) return first;
        if (await isRevoked(first.to)) return { revoked: true };
        // createSend names the payee only once this ledger knows its account.
        if (!await started.resolveAccount(first.to)) return { error: 'the account could not be looked up on the relays' };
        // The yearly checkpoint makes old blocks prunable (ARCHITECTURE §4.6); one written only to cover the send
        // would not help: light claims of a device's sends are refused anyway (§10.7).
        // Added to the ledger only: the gate saves it before it gossips it, so the relays are never ahead of the disk.
        const due = checkpointDue(started.ledger.getAccountChain(pub), first.amount, Date.now());
        if (due === 'period' || due === 'length') {
          const cp = await gate.run(pub, async () => {
            const r = await checkpointBeforeSend(started.ledger, bases(), pub, engine, first.amount, Date.now(), ask.fetchFn);
            return r.block ? null : r.error ?? null;   // createCheckpoint adds it to the ledger; the gate saves it
          });
          if (cp) log(`checkpoint before the forward not written: ${cp}`);
          // The gate lets no write past a head the quorum does not hold yet: waited for as registerProvider does.
          else if (!await headOnQuorum()) return { wait: `the checkpoint is not on ${quorum} relay(s) yet` };
        }
        // Nothing but a forward spends from this chain, so what it can spend has only grown since `first`.
        const r = await gate.run(pub, async (): Promise<ForwardResult> => {
          const res = await started.ledger.createSend(pub, first.to, Number(first.amount), engine);
          return res.block ? { sent: { amount: first.amount, hash: res.block.hash } } : { error: res.error ?? 'not sent' };
        });
        return r ?? { wait: `the last block is not on ${quorum} relay(s) yet` };
      },
      async stop() {
        if (stopped) return;   // a second stop must not free the process for another node while one runs
        stopped = true;
        try { await gate.stop(); await started.stop(); kept?.stop(); await dir.close(); } finally { running = false; }
      },
    };
  } catch (e) {
    await node?.stop().catch(() => {});
    await dir.close();
    throw e;
  }
}
