/**
 * The node's records in files (storage-node/), injected where the browser uses
 * IndexedDB and localStorage: gossip → ledger → files → restart through the
 * real handler, node and ledger. Transport, smoke and storage are faked as in
 * node/restart-replay.test.ts; the records are not.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('libp2p', () => ({ createLibp2p: async () => { throw new Error('unused: start() is stubbed'); } }));
vi.mock('./gossipsub-compat.js', () => ({ applyGossipsubCompat: () => {} }));
vi.mock('./smoke-store', () => ({
  SmokeStore: class { async start() {} async stop() {} async getSmokeHostname() { return null; } addPeerFallback() {} },
  setTurnCredentialBases: () => {},
}));
vi.mock('./storage-manager', async () => {
  const { EventEmitter } = await import('../core/events');
  return {
    StorageManager: class extends EventEmitter {
      setArchiveProbe() {} setPresenceTransport() {} setGenesisTransport() {} async showHumans() {}
      setCalibrationTransport() {} setPayBases() {} setHolderListTransport() {} setSeatsTransport() {} setFeeLocker() {} setRelayWord() {} async refreshPresence() { return 0; }
      async start() {} stop() {}
    },
  };
});
const h = vi.hoisted(() => ({ fileRecords: null as null | (() => Promise<unknown>) }));
vi.mock('./account-resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./account-resolver')>()),
  fetchFileRecords: async (...a: unknown[]) => h.fileRecords ? h.fileRecords()
    : (await importOriginal<typeof import('./account-resolver')>()).fetchFileRecords(...a as Parameters<typeof import('./account-resolver').fetchFileRecords>),
  fetchProviders: async () => [], SENDS_NAMED_MAX: 50, fetchPendingSends: async () => ({ headIndex: -1, sends: [] }),
  fetchHeadProof: async () => null, fetchMintProof: async () => null,
  fetchCheckpointStart: async () => null, fetchEarlierBlock: async () => null,
}));

import { NeuronNode } from './node';
import { Libp2pNetwork, useNodeRecords } from './libp2p-network';
import { NeuronStore } from './p2p/store';
import { kv, useKeyValueStore, type KeyValueStore } from './kv';
import { deviceGroupKey, getDeviceId } from './node/device';
import { lsLoadRelayAddrs, lsSaveRelayAddrs } from './p2p/known-relays';
import { buildBootstrapList } from './p2p/relay-info';
import { WITHDRAWAL_FULL_CHECK_KEY } from './node/withdrawal-sweep';
import { topicEngineBlocks } from './p2p/topics';
import { openDataDir, type DataDir } from '../storage-node/data-dir';
import { MINT } from '../ledger/engine/types';
import { generateKeyPair } from '../engine/core/keys';
import { testIdentity, testIdentityPolicy } from '../engine/core/test-identity';
import { testLedger } from '../ledger/test-ledger';
import { encodeBlock, type Block } from '../engine/core/block';
import { encodeBlockMessage } from '../engine/core/block-codec';

const fakeLibp2p = {
  peerId: { toString: () => '12D3KooWSelf' },
  services: { pubsub: { publish: async (_topic: string, _data?: Uint8Array) => {}, subscribe: () => {}, addEventListener: () => {}, removeEventListener: () => {} } },
  getConnections: () => [], getMultiaddrs: () => [], dial: async () => {}, stop: async () => {},
};

let root: string;
let dd: DataDir | null = null;
const nodes: NeuronNode[] = [];
const browserKv = kv();

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'neuron-node-records-'));
  vi.spyOn(Libp2pNetwork.prototype, 'start').mockImplementation(async function (this: Libp2pNetwork) {
    // What the real start() reads first: an unreadable file stops it here.
    await (this as unknown as { store: { open(): Promise<void> } }).store.open();
    this.running = true;
    (this as unknown as { libp2p: unknown }).libp2p = fakeLibp2p;
  });
});

afterEach(async () => {
  for (const n of nodes.splice(0)) await n.stop();
  await dd?.close(); dd = null;
  useKeyValueStore(browserKv);
  useNodeRecords((network) => new NeuronStore(network));
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

/** A "process": open the data directory, inject it, start a node over it. */
async function boot(): Promise<NeuronNode> {
  dd = await openDataDir(root, { init: true });
  const opened = dd;
  useKeyValueStore(opened.kv);
  useNodeRecords((network) => opened.records(network));
  const node = new NeuronNode('testnet', testIdentityPolicy());
  nodes.push(node);
  await node.start();
  return node;
}

async function shutdown(node: NeuronNode): Promise<void> {
  await node.stop();
  nodes.splice(nodes.indexOf(node), 1);
  await dd!.close(); dd = null;
}

/** As a peer answers a pull: the account was asked for (node/interest.ts). */
async function gossip(node: NeuronNode, block: Block): Promise<void> {
  (node as unknown as { interest: { ask(pub: string): void } }).interest.ask(block.accountId);
  const net = node.net as unknown as { handleMessage(topic: string, data: Uint8Array, from?: string): Promise<void> };
  await net.handleMessage(topicEngineBlocks('testnet', block.shard), encodeBlockMessage(0, encodeBlock(block)), '');
  await new Promise(r => setTimeout(r, 0));
}

async function honestWorld() {
  const src = testLedger();
  const alice = generateKeyPair(), bob = generateKeyPair();
  await src.openAccount(alice.pub, alice, testIdentity(alice.pub, `nid-a-${alice.pub.slice(0, 8)}#0`));
  await src.openAccount(bob.pub, bob, testIdentity(bob.pub, `nid-b-${bob.pub.slice(0, 8)}#0`));
  src.registerAccount({ username: 'bob', pub: bob.pub });
  const pay1 = (await src.createSend(alice.pub, bob.pub, 25, alice)).block!;
  const pay2 = (await src.createSend(alice.pub, bob.pub, 5, alice)).block!;
  await src.createReceive(bob.pub, pay1.hash, bob);
  return { alice, bob, pay1, pay2, aliceChain: [...src.getAccountChain(alice.pub)], bobChain: [...src.getAccountChain(bob.pub)] };
}

describe('a node whose records are files', () => {
  it('replays the same chains after a restart, and keeps its device id', async () => {
    const w = await honestWorld();
    let node = await boot();
    const device = getDeviceId();
    expect(device).not.toBe('');
    for (const b of [...w.bobChain, ...w.aliceChain]) await gossip(node, b);
    await shutdown(node);

    node = await boot();
    expect(getDeviceId()).toBe(device);
    expect(node.ledger.getAccountChain(w.alice.pub).map(b => b.hash)).toEqual(w.aliceChain.map(b => b.hash));
    expect(node.ledger.getAccountChain(w.bob.pub).map(b => b.hash)).toEqual(w.bobChain.map(b => b.hash));
    expect(node.ledger.getAccountBalance(w.bob.pub)).toBe(Number(MINT) + 25);
    expect(node.ledger.getUnclaimedForAccount(w.bob.pub).map(u => u.sendBlockHash)).toEqual([w.pay2.hash]);
  });

  it('an unreadable records file stops the start; nothing is written over it', async () => {
    const w = await honestWorld();
    const node = await boot();
    for (const b of w.aliceChain) await gossip(node, b);
    await shutdown(node);
    const log = join(root, 'records-testnet.log');
    await fs.writeFile(log, (await fs.readFile(log, 'utf8')).replace('"engineblocks"', '"engineblocks",'));
    const before = await fs.readFile(log);
    await expect(boot()).rejects.toThrow(/unreadable/);
    expect(await fs.readFile(log)).toEqual(before);
  });
});

describe('every key a node keeps between runs goes through the injected store', () => {
  const mapKv = () => {
    const m = new Map<string, string>();
    useKeyValueStore({ get: k => m.get(k) ?? null, set: (k, v) => { m.set(k, v); } });
    return m;
  };

  it('device id, device group key, relay cache and bootstrap override', () => {
    const m = mapKv();
    getDeviceId();
    expect(m.has('neuronchain_device_id')).toBe(true);
    const key = deviceGroupKey();
    expect(m.get('neuronchain_device_group')).toBe(key!.priv);
    expect(m.has('neuronchain_device_group_at')).toBe(true);
    lsSaveRelayAddrs(['/dns4/r/tcp/1/ws/p2p/x']);
    expect(lsLoadRelayAddrs()).toEqual(['/dns4/r/tcp/1/ws/p2p/x']);
    expect(m.get('neuronchain_known_relays')).toBe('["/dns4/r/tcp/1/ws/p2p/x"]');
    m.set('neuronchain_bootstrap', '["/dns4/mine/tcp/1/ws/p2p/y"]');
    vi.stubGlobal('window', {});
    try { expect(buildBootstrapList(null)).toEqual(['/dns4/mine/tcp/1/ws/p2p/y']); } finally { vi.unstubAllGlobals(); }
  });

  it('the generation and the browser store\'s version counters', async () => {
    const m = mapKv();
    m.set('neuronchain_generation_testnet', '4');
    m.set('neuronchain_acc_ver_testnet', '11');
    m.set('neuronchain_eng_blk_ver_testnet', '12');
    const store = new NeuronStore('testnet');
    expect(store.getAccountVersionCounter()).toBe(11);
    expect(store.getEngineBlockVersionCounter()).toBe(12);
    const cleared: string[] = [];
    useNodeRecords(() => ({ clearForReset: async () => { cleared.push(m.get('neuronchain_generation_testnet')!); } }) as never);
    const net = new Libp2pNetwork('testnet');
    expect((net as unknown as { generation: number }).generation).toBe(4);
    await (net as unknown as { applyReset(g: number): Promise<void> }).applyReset(5);
    // Cleared while the old generation was still the saved one: a kill between them repeats the reset.
    expect(cleared).toEqual(['4']);
    expect(m.get('neuronchain_generation_testnet')).toBe('5');
  });

  it('the time of the last full withdrawal check', async () => {
    const node = await boot();
    const m = mapKv();
    const store = node.store as unknown as { isStarted(): boolean; listCached(): Promise<string[]> };
    store.isStarted = () => true;
    store.listCached = async () => ['cid-1'];
    (node as unknown as { relayResolveBases(): string[] }).relayResolveBases = () => ['http://archive.invalid'];
    h.fileRecords = async () => ({ records: [], archiveTotals: [], answered: 1, lists: [] });
    try { await node.sweepWithdrawnContent(); } finally { h.fileRecords = null; }
    expect(Number(m.get(WITHDRAWAL_FULL_CHECK_KEY))).toBeGreaterThan(0);
  });
});

describe('gossiping a block and saving it', () => {
  it.each([true, undefined])('records with saveBeforeGossip=%s', async (saveBeforeGossip) => {
    const saves: { ok(): void; fail(e: Error): void }[] = [];
    useNodeRecords(() => ({
      saveBeforeGossip,
      open: async () => {},
      saveEngineBlock: () => new Promise<void>((ok, fail) => { saves.push({ ok, fail }); }),
    }) as never);
    const net = new Libp2pNetwork('testnet');
    await net.start();
    const published: string[] = [];
    vi.spyOn(fakeLibp2p.services.pubsub, 'publish').mockImplementation(async (topic: string) => { published.push(topic); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = await honestWorld();
    net.publishEngineBlock(w.aliceChain[0]!);
    net.publishEngineBlock(w.aliceChain[1]!);
    await new Promise(r => setTimeout(r, 0));
    const topic = topicEngineBlocks('testnet', w.aliceChain[0]!.shard);
    // A browser whose IndexedDB fails must still send payments; a server must send nothing its restart would lose.
    expect(published).toEqual(saveBeforeGossip ? [] : [topic, topic]);
    saves[0]!.ok();
    saves[1]!.fail(new Error('disk full'));
    await new Promise(r => setTimeout(r, 0));
    expect(published).toEqual(saveBeforeGossip ? [topic] : [topic, topic]);
  });
});

describe('the browser stays the default', () => {
  it('without injection, the key-value store is localStorage', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
    try {
      const id = getDeviceId();
      expect(store.get('neuronchain_device_id')).toBe(id);
    } finally { vi.unstubAllGlobals(); }
    // And where there is none, the device claims no id, as before.
    expect(getDeviceId()).toBe('');
  });

  it('a store injected for one node does not leak: a later default is localStorage again', () => {
    const mem: KeyValueStore = { get: () => 'x', set: () => {} };
    useKeyValueStore(mem);
    expect(getDeviceId()).toBe('x');
    useKeyValueStore(browserKv);
    expect(getDeviceId()).toBe('');
  });
});
