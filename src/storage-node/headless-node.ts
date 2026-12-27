/**
 * The app's NeuronNode in plain Node, its records in a data directory (storage-node.md §2, §3; ARCHITECTURE §8.6).
 * A chain has one writer: before its first write after a start, the server's own chain is checked against every
 * relay it was given (engine/core/head-check.ts), and the key joins the node only if the check passes.
 */
import { NeuronNode, useContentStore } from '../network/node';
import { bakedBootstrapAddrs, useNodeRecords, useServerTransport } from '../network/libp2p-network';
import type { SmokeStore } from '../network/smoke-store';
import { useKeyValueStore, type KeyValueStore } from '../network/kv';
import { generateKeyPair, type KeyPair } from '../core/crypto';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { headCheck, type HeadCheck, type LocalChain } from '../engine/core/head-check';
import { acceptJoinAnswer, encodeJoinRequest, newJoinRequest, parseJoinRequest } from '../engine/core/join-request';
import { openDataDir } from './data-dir';
import { checkMarkDir, hasPublished, markPublished } from './published-mark';
import { installServerConstants, PRODUCTION_RELAYS } from './headless-constants';
import { onQuorum, publishQuorum, relayHeads, type AskOptions } from './headless-relay-heads';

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
  stop(): Promise<void>;
}

/** Always safe, whether or not the lost chain was ever sent: a new key cannot fork the old one. */
const MISSING_HELP = '. If it never finished joining, or its records are gone for good: move this data directory away, start'
  + ' with init on an empty one, and pair the new key again under Account → Devices; this key stays unused';

const keyName = (network: string) => `storage_node_key_${network}`;
const requestName = (network: string) => `storage_node_join_request_${network}`;

function deviceKey(kv: KeyValueStore, network: string, dataDir: string): KeyPair | null {
  const raw = kv.get(keyName(network));
  if (raw === null) return null;
  // The parser's message would quote the key.
  try { const keys = JSON.parse(raw) as KeyPair; engineKeysFromAppPrivate(keys.priv); return keys; } catch {
    throw new Error(`the device key for ${network} in ${dataDir} is damaged: not started`);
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
      if (!o.init) throw new Error(`${o.dataDir} holds no device key for ${network}: not started`);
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
    started.net.on('generation:refused', (g) => log(`the network states reset generation ${g}: these records are kept, the operator decides`));
    await started.start();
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
      throw new Error(`refusing to write (${check.reason}): ${check.detail}${check.reason === 'missing' ? MISSING_HELP : ''}`);
    }
    if (head()) started.addLocalKey(pub, appKeys);
    log(`started as ${pub.slice(0, 12)}… with its chain to #${head()?.index ?? -1}`);

    /** The publish rule: a block is written only once the one before it is on the quorum. */
    const headOnQuorum = async () => { const h = head(); return !h || onQuorum(relays, network, h.hash, quorum, within, ask); };
    const published = async (hash: string): Promise<Outcome> => await onQuorum(relays, network, hash, quorum, within, ask)
      ? { ok: true } : { ok: false, error: `written, but fewer than ${quorum} relay(s) hold it yet` };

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
        const block = head()!;
        await started.net.saveEngineBlock(block);
        return published(block.hash);
      },
      async stop() {
        if (stopped) return;   // a second stop must not free the process for another node while one runs
        stopped = true;
        try { await started.stop(); await dir.close(); } finally { running = false; }
      },
    };
  } catch (e) {
    await node?.stop().catch(() => {});
    await dir.close();
    throw e;
  }
}
