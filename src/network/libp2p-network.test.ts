import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { LockoutNotice } from '../core/pin-crypto';
import type { KnownRelayRecord } from './p2p/known-relays';

// ── Façade harness: a fake libp2p node and an in-memory store ──────────────
// Enough of each for start()/stop(), the publish paths and handleMessage;
// nothing here opens a socket or IndexedDB.

const h = vi.hoisted(() => ({
  dials: [] as string[],
  relayRows: new Map<string, unknown>(),
}));

vi.mock('libp2p', () => ({
  createLibp2p: async () => ({
    peerId: { toString: () => '12D3KooWSelf' },
    addEventListener: () => {},
    start: async () => {},
    stop: async () => {},
    dial: async (ma: { toString(): string }) => { h.dials.push(ma.toString()); throw new Error('unreachable'); },
    getConnections: () => [],
    getMultiaddrs: () => [],
    services: {
      pubsub: { subscribe: () => {}, publish: async () => {}, addEventListener: () => {} },
      ping: { ping: async () => 0 },
    },
  }),
}));

vi.mock('./gossipsub-compat.js', () => ({ applyGossipsubCompat: () => {} }));

vi.mock('./p2p/store', () => ({
  NeuronStore: class {
    async open() {}
    async loadKnownRelays() { return [...h.relayRows.values()]; }
    async putKnownRelay(r: { addr: string }) { h.relayRows.set(r.addr, r); }
    async deleteKnownRelay(addr: string) { h.relayRows.delete(addr); }
    putBlock() {}
    async saveEngineBlock() {}
    async clearForReset() {}
  },
}));

import { Libp2pNetwork, lockoutToEvict } from './libp2p-network';
import { topicRelays } from './p2p/topics';
import { encode } from './p2p/gossip';
import { MAX_PROCESSED } from './p2p/bounded';
import { MAX_CANDIDATE_RELAYS, NEW_RELAY_DIALS_PER_WINDOW } from './p2p/known-relays';
import { generateKeyPair } from '../engine/core/keys';
import { AccountAccumulator } from '../engine/core/accumulator';
import { createOpenBlock } from '../engine/core/block';
import { createAttestation } from '../engine/core/attestation';
import { deriveCommitment } from '../engine/core/identity';

const notice = (accountPub: string, lockedUntil: number): LockoutNotice =>
  ({ accountPub, failedAttempts: 3, lockedUntil, timestamp: 0 });

describe('lockout table eviction', () => {
  it('drops the lockout that expires first, not the first inserted', () => {
    const m = new Map<string, LockoutNotice>([
      ['long', notice('long', 9_000)],          // inserted first, protects longest
      ['short', notice('short', 1_000)],
      ['mid', notice('mid', 5_000)],
    ]);
    expect(lockoutToEvict(m)).toBe('short');
  });

  it('has nothing to evict from an empty table', () => {
    expect(lockoutToEvict(new Map())).toBeUndefined();
  });
});

/** Private state the tests inspect. */
type Internals = {
  handleMessage(topic: string, data: Uint8Array, fromPeer?: string): Promise<void>;
  processedVotes: Set<string>;
  processedBlocks: Set<string>;
  processedEngineBlocks: Set<string>;
  knownRelays: { size: number };
};
const internals = (n: Libp2pNetwork) => n as unknown as Internals;

beforeEach(() => { h.dials.length = 0; h.relayRows.clear(); });

describe('Libp2pNetwork timers', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('stop() clears every timer start() armed, and a restart arms exactly one of each', async () => {
    const net = new Libp2pNetwork('testnet');
    expect(vi.getTimerCount()).toBe(0);
    await net.start();
    const armed = vi.getTimerCount();
    // peer-addrs, relay-info and relay-ping intervals, the 20-min relay
    // re-gossip, the 3 s relay-info retry (no relay here) and the 5 s relay dial.
    expect(armed).toBe(6);
    await net.stop();
    expect(vi.getTimerCount()).toBe(0);
    await net.start();
    expect(vi.getTimerCount()).toBe(armed);
    await net.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Libp2pNetwork own publishes stay under the dedup cap', () => {
  it('publishVote, publishBlock and publishEngineBlock all cap their processed sets', async () => {
    const net = new Libp2pNetwork('testnet');
    await net.start();
    const n = internals(net);
    const fill = (s: Set<string>) => { for (let i = 0; i < MAX_PROCESSED; i++) s.add(`old-${i}`); };

    fill(n.processedVotes);
    net.publishVote({ blockHash: 'b', voterPub: 'v', approve: true, stake: 1, timestamp: 0, signature: 's' } as never);
    expect(n.processedVotes.size).toBe(MAX_PROCESSED);
    expect(n.processedVotes.has('b:v')).toBe(true);

    fill(n.processedBlocks);
    net.publishBlock({ hash: 'h1', accountPub: 'acct', index: 0, type: 'open', previousHash: '', balance: 0, timestamp: 0, signature: '' } as never);
    expect(n.processedBlocks.size).toBe(MAX_PROCESSED);

    const account = generateKeyPair();
    const commitment = deriveCommitment(account.pub.slice(0, 16), account.pub);
    const block = createOpenBlock(
      { accountId: account.pub, identityCommitment: commitment, attestations: [createAttestation('personhood', commitment, generateKeyPair())], timestamp: 1000 },
      account.priv, new AccountAccumulator(),
    );
    fill(n.processedEngineBlocks);
    net.publishEngineBlock(block);
    expect(n.processedEngineBlocks.size).toBe(MAX_PROCESSED);
    expect(n.processedEngineBlocks.has(block.hash)).toBe(true);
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
