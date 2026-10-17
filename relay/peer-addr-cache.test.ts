import { describe, it, expect } from 'vitest';
import { PeerAddrCache, PEER_ADDR_TTL_MS, PEER_ADDR_CACHE_MAX } from './peer-addr-cache.js';

const T = 'neuronchain/v1/testnet/peer-addrs';
const bytes = (n = 16) => new Uint8Array(n);
const all = () => true;

describe('PeerAddrCache — outsider-keyed, so it names its remover', () => {
  it('drops expired entries on WRITE, not only when read (the old map kept every peerId forever)', () => {
    const c = new PeerAddrCache();
    for (let i = 0; i < 500; i++) c.set(`stale-${i}`, T, bytes(), 0);
    expect(c.size).toBe(500);
    // One write after the TTL has passed evicts all of them.
    c.set('fresh', T, bytes(), PEER_ADDR_TTL_MS + 1);
    expect(c.size).toBe(1);
    expect(c.has('fresh')).toBe(true);
  });

  it('never exceeds its cap however many distinct peerIds a gossip flood names', () => {
    const c = new PeerAddrCache();
    for (let i = 0; i < PEER_ADDR_CACHE_MAX * 3; i++) c.set(`p${i}`, T, bytes(), 1_000);   // all fresh
    expect(c.size).toBe(PEER_ADDR_CACHE_MAX);
    // Oldest write went first; the newest survive.
    expect(c.has('p0')).toBe(false);
    expect(c.has(`p${PEER_ADDR_CACHE_MAX * 3 - 1}`)).toBe(true);
  });

  it('a re-write moves a peer to the back, so an active peer outlives a flood of older ones', () => {
    const c = new PeerAddrCache(PEER_ADDR_TTL_MS, 3);
    c.set('a', T, bytes(), 1); c.set('b', T, bytes(), 2); c.set('c', T, bytes(), 3);
    c.set('a', T, bytes(), 4);       // a refreshes
    c.set('d', T, bytes(), 5);       // evicts the oldest WRITE: b
    expect(c.has('a')).toBe(true);
    expect(c.has('b')).toBe(false);
    // And expiry still finds the front: a's old timestamp did not stay at the front.
    c.set('e', T, bytes(), 3 + PEER_ADDR_TTL_MS);   // c (ts 3) is now expired; a (ts 4) is not
    expect(c.has('c')).toBe(false);
    expect(c.has('a')).toBe(true);
  });

  it('refuses an oversized payload rather than buffering it', () => {
    const c = new PeerAddrCache();
    expect(c.set('big', T, bytes(c.maxBytes + 1), 0)).toBe(false);
    expect(c.size).toBe(0);
    expect(c.set('ok', T, bytes(200), 0)).toBe(true);
  });

  it('fresh() keeps the old read-side filters: topic, TTL and the connected predicate', () => {
    const c = new PeerAddrCache();
    c.set('old', T, bytes(), 0);
    c.set('other-topic', 'neuronchain/v1/mainnet/peer-addrs', bytes(), PEER_ADDR_TTL_MS - 10);
    c.set('connected', T, bytes(1), PEER_ADDR_TTL_MS - 10);
    c.set('not-connected', T, bytes(2), PEER_ADDR_TTL_MS - 10);
    const now = PEER_ADDR_TTL_MS + 1;   // 'old' expired, the rest not
    const got = [...c.fresh(T, id => id !== 'not-connected', now)];
    expect(got.map(e => e.data.byteLength)).toEqual([1]);
    expect([...c.fresh(T, all, now)]).toHaveLength(2);
  });
});
