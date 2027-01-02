import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { KnownRelayRecord } from './p2p/known-relays';

// ── Façade harness: a fake libp2p node and an in-memory store ──────────────
// Enough of each for start()/stop(), the publish paths and handleMessage;
// nothing here opens a socket or IndexedDB.

const h = vi.hoisted(() => ({
  dials: [] as string[],
  relayRows: new Map<string, unknown>(),
  savedEngineBlocks: [] as string[],
  subscribed: [] as string[],
  multiaddrs: [] as string[],
  published: [] as string[],
  /** What the relays' /relay-info aggregate says (fetchNetworkStatus); -1 = silence. */
  status: { generation: -1, operators: [] as string[] },
}));

vi.mock('libp2p', () => ({
  createLibp2p: async () => ({
    peerId: { toString: () => '12D3KooWSelf' },
    addEventListener: () => {},
    start: async () => {},
    stop: async () => {},
    dial: async (ma: { toString(): string }) => { h.dials.push(ma.toString()); throw new Error('unreachable'); },
    getConnections: () => [],
    getMultiaddrs: () => h.multiaddrs.map(a => ({ toString: () => a })),
    services: {
      pubsub: {
        subscribe: (t: string) => { h.subscribed.push(t); },
        unsubscribe: (t: string) => { h.subscribed = h.subscribed.filter(x => x !== t); },
        publish: async (t: string) => { h.published.push(t); },
        addEventListener: () => {},
      },
      ping: { ping: async () => 0 },
    },
  }),
}));

vi.mock('./gossipsub-compat.js', () => ({ applyGossipsubCompat: () => {} }));

vi.mock('./p2p/relay-info', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./p2p/relay-info')>()),
  fetchNetworkStatus: async () => ({ ...h.status }),
}));

vi.mock('./p2p/store', () => ({
  NeuronStore: class {
    async open() {}
    async loadKnownRelays() { return [...h.relayRows.values()]; }
    async putKnownRelay(r: { addr: string }) { h.relayRows.set(r.addr, r); }
    async deleteKnownRelay(addr: string) { h.relayRows.delete(addr); }
    async saveEngineBlock(b: { hash: string }) { h.savedEngineBlocks.push(b.hash); }
    async clearForReset() {}
  },
}));

import { Libp2pNetwork } from './libp2p-network';
import { topicRelays, topicEngineBlocks, topicGeneration } from './p2p/topics';
import { encode } from './p2p/gossip';
import { MAX_PROCESSED } from './p2p/bounded';
import { MAX_CANDIDATE_RELAYS, NEW_RELAY_DIALS_PER_WINDOW } from './p2p/known-relays';
import { generateKeyPair } from '../engine/core/keys';
import { AccountAccumulator } from '../engine/core/accumulator';
import { createOpenBlock, encodeBlock } from '../engine/core/block';
import { encodeBlockMessage } from '../engine/core/block-codec';
import { deriveCommitment } from '../engine/core/identity';
import { attestAt } from '../engine/core/test-identity';

/** Private state the tests inspect. */
type Internals = {
  handleMessage(topic: string, data: Uint8Array, fromPeer?: string): Promise<void>;
  processedEngineBlocks: Set<string>;
  knownRelays: { size: number };
};
const internals = (n: Libp2pNetwork) => n as unknown as Internals;

beforeEach(() => {
  h.dials.length = 0; h.relayRows.clear(); h.savedEngineBlocks.length = 0;
  h.subscribed.length = 0; h.published.length = 0; h.multiaddrs.length = 0; h.status = { generation: -1, operators: [] };
});

describe('Libp2pNetwork timers', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('stop() clears every timer start() armed, and a restart arms exactly one of each', async () => {
    const net = new Libp2pNetwork('testnet');
    expect(vi.getTimerCount()).toBe(0);
    await net.start();
    const armed = vi.getTimerCount();
    // shard sweep, home-relay, circuit-check, relay-info and relay-ping intervals, the 20-min relay
    // re-gossip, the 3 s relay-info retry (no relay here) and the 5 s relay dial.
    expect(armed).toBe(8);
    await net.stop();
    expect(vi.getTimerCount()).toBe(0);
    await net.start();
    expect(vi.getTimerCount()).toBe(armed);
    await net.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Libp2pNetwork shards of others are heard for a while, our own for good', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const MIN = 60_000;
  /** Shards with all four topics, each joined once. */
  const heard = () => {
    const n = new Map<number, number>();
    for (const t of h.subscribed) { const s = /\/engine-[a-z-]+\/(\d+)$/.exec(t); if (s) n.set(Number(s[1]), (n.get(Number(s[1])) ?? 0) + 1); }
    expect([...n.values()].every(c => c === 4)).toBe(true);
    return [...n.keys()].sort((a, b) => a - b);
  };

  it('a thousand strangers\' shards end, one of them heard of again later, our own never', async () => {
    const net = new Libp2pNetwork('testnet');
    net.subscribeEngineShard(1); net.watchEngineShard(2, 15 * MIN);   // before start: joined by it
    await net.start();
    expect(heard()).toEqual([1, 2]);
    for (let s = 1; s <= 1_000; s++) net.watchEngineShard(s, 15 * MIN);
    expect(heard()).toHaveLength(1_000);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    net.watchEngineShard(7, 15 * MIN);      // paid again
    net.subscribeEngineShard(9);            // a device of ours is there too
    net.watchEngineShard(9, 15 * MIN);
    await vi.advanceTimersByTimeAsync(6 * MIN);
    expect(heard()).toEqual([1, 7, 9]);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(heard()).toEqual([1, 9]);
    net.watchEngineShard(7, 15 * MIN);
    expect(heard()).toEqual([1, 7, 9]);
    await net.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Libp2pNetwork own publishes stay under the dedup cap', () => {
  it('publishEngineBlock caps its processed set', async () => {
    const net = new Libp2pNetwork('testnet');
    await net.start();
    const n = internals(net);
    const fill = (s: Set<string>) => { for (let i = 0; i < MAX_PROCESSED; i++) s.add(`old-${i}`); };

    const account = generateKeyPair();
    const commitment = deriveCommitment(account.pub.slice(0, 16), account.pub);
    const block = createOpenBlock(
      { accountId: account.pub, identityCommitment: commitment, attestations: attestAt(account.pub, commitment, 1000), timestamp: 1000 },
      account.priv, new AccountAccumulator(),
    );
    fill(n.processedEngineBlocks);
    net.publishEngineBlock(block);
    expect(n.processedEngineBlocks.size).toBe(MAX_PROCESSED);
    expect(n.processedEngineBlocks.has(block.hash)).toBe(true);
    await net.stop();
  });
});

describe('Libp2pNetwork engine-block gossip', () => {
  it('hands a gossiped block to the node without writing it: only a block the ledger accepts is persisted', async () => {
    // Written before validation, a block addBlock refused was re-seated at the
    // next start by restoreVerifiedBlock (research 2026-12-19 §2.3, restore bypass).
    const net = new Libp2pNetwork('testnet');
    await net.start();
    const received: string[] = [];
    net.on('engineblock:received', (b: unknown) => received.push((b as { hash: string }).hash));
    const account = generateKeyPair();
    const commitment = deriveCommitment(account.pub.slice(0, 16), account.pub);
    const block = createOpenBlock(
      { accountId: account.pub, identityCommitment: commitment, attestations: [], timestamp: 1000 },
      account.priv, new AccountAccumulator(),
    );
    await internals(net).handleMessage(
      topicEngineBlocks('testnet', block.shard), encodeBlockMessage(0, encodeBlock(block)), '');
    expect(received).toEqual([block.hash]);
    expect(h.savedEngineBlocks).toEqual([]);
    await net.stop();
  });

  it('asks the filter before it checks a signature, and a block refused once is not taken for one already seen', async () => {
    const net = new Libp2pNetwork('testnet');
    await net.start();
    const received: string[] = [], asked: string[] = [];
    let want = false;
    net.on('engineblock:received', (b: unknown) => received.push((b as { hash: string }).hash));
    net.setBlockFilter((b) => { asked.push(b.hash); return want; });
    const account = generateKeyPair();
    const block = createOpenBlock({ accountId: account.pub, identityCommitment: 'ab'.repeat(32), attestations: [], timestamp: 1000 }, account.priv, new AccountAccumulator());
    const hear = (b: typeof block) => internals(net).handleMessage(topicEngineBlocks('testnet', b.shard), encodeBlockMessage(0, encodeBlock(b)), '');
    await hear({ ...block, signature: '00'.repeat(64) });
    expect(asked).toHaveLength(1);                          // not verified first
    await hear(block);
    expect([received, internals(net).processedEngineBlocks.size]).toEqual([[], 0]);
    want = true;
    await hear({ ...block, signature: '00'.repeat(64) });   // wanted, and still has to be signed
    expect([received, internals(net).processedEngineBlocks.size]).toEqual([[], 0]);
    await hear(block); await hear(block);
    expect([received, asked.length]).toEqual([[block.hash], 4]);   // seen: neither asked about nor verified again
    await net.stop();
  });
});

describe('Libp2pNetwork relay announcements', () => {
  const addr = (i: number) => `/dns4/r${i}.example/tcp/9090/ws/p2p/12D3KooWFlood${i}`;

  it('a flood of unsigned announcements is capped in memory AND storage, and dials are budgeted', async () => {
    const net = new Libp2pNetwork('testnet');
    await net.start();
    const real = '/dns4/real.example/tcp/9090/ws/p2p/12D3KooWReal';
    await net.upsertKnownRelay(real, ''); // one relay we actually reached
    const n = internals(net);
    const topic = topicRelays('testnet');
    for (let i = 0; i < 200; i++) await n.handleMessage(topic, encode({ addr: addr(i) }), '');

    expect(h.dials.length).toBeLessThanOrEqual(NEW_RELAY_DIALS_PER_WINDOW);
    expect(n.knownRelays.size).toBe(MAX_CANDIDATE_RELAYS + 1);
    expect(h.relayRows.size).toBe(MAX_CANDIDATE_RELAYS + 1); // the IDB mirror is trimmed too
    expect(h.relayRows.has(real)).toBe(true);                 // a confirmed relay survives the flood

    // Re-announcing a known address neither re-dials nor refreshes it.
    const dialsBefore = h.dials.length;
    const known = addr(199);
    const before = { ...(net.getKnownRelays().find(r => r.addr === known) as KnownRelayRecord) };
    await n.handleMessage(topic, encode({ addr: known }), '');
    expect(h.dials.length).toBe(dialsBefore);
    expect(net.getKnownRelays().find(r => r.addr === known)).toEqual(before);
    await net.stop();
  });

  it('an unsigned announcement cannot attribute itself to an announcer', async () => {
    const net = new Libp2pNetwork('testnet');
    await net.start();
    await internals(net).handleMessage(topicRelays('testnet'), encode({ addr: addr(1), pub: 'VICTIM-PUB', signature: '' }), '');
    expect(net.getKnownRelays().find(r => r.addr === addr(1))?.announcerPub).toBe('');
    await net.stop();
  });
});

describe('Libp2pNetwork reset epoch with no periodic generation gossip (D8)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('a client that missed the operator reset learns it from the relays\' /relay-info aggregate — no gossip', async () => {
    const net = new Libp2pNetwork('testnet');
    await net.start();
    const resets: unknown[] = [];
    net.on('generation:changed', (r: unknown) => resets.push(r));
    h.status = { generation: 3, operators: [] };       // the relays moved on while we were not listening
    await vi.advanceTimersByTimeAsync(120_000);       // the 2-min poll
    expect(resets).toEqual([true]);
    await net.stop();
  });

  it('nothing is published on the generation topic on a timer — only an operator\'s signed reset goes there', async () => {
    const net = new Libp2pNetwork('testnet');
    await net.start();
    expect(h.subscribed).toContain(topicGeneration('testnet'));   // still how a live reset arrives at once
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.published.filter(t => t === topicGeneration('testnet'))).toEqual([]);
    await net.stop();
  });
});

describe('Libp2pNetwork without peer-addrs gossip (D8)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('neither subscribes to nor publishes peer-addrs', async () => {
    const net = new Libp2pNetwork('testnet');
    await net.start();
    expect(h.subscribed.filter(t => t.endsWith('/peer-addrs'))).toEqual([]);
    // Nor any storage topic: the start-up set is the reset epoch and relay list (D8).
    expect(h.subscribed.filter(t => !t.endsWith('/generation') && !t.endsWith('/relays'))).toEqual([]);
    h.multiaddrs.push('/dns4/relay.example/tcp/443/wss/p2p/12D3KooWRelay/p2p-circuit/p2p/12D3KooWSelf');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.published.filter(t => t.endsWith('/peer-addrs'))).toEqual([]);
    await net.stop();
  });

  it('still tells the storage layer when it becomes reachable through a relay — the event peer-addrs used to raise', async () => {
    const net = new Libp2pNetwork('testnet');
    await net.start();
    let ready = 0;
    net.on('relay:addresses-ready', () => { ready++; });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await vi.advanceTimersByTimeAsync(15_000);       // no reservation yet: nothing
    expect(ready).toBe(0);
    h.multiaddrs.push('/dns4/relay.example/tcp/443/wss/p2p/12D3KooWRelay/p2p-circuit/p2p/12D3KooWSelf');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ready).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);       // once per appearance, not per check
    expect(ready).toBe(1);
    await net.stop();
  });
});
