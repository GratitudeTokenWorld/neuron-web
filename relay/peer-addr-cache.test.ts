import { describe, it, expect } from 'vitest';
import { PeerAddrCache, PEER_ADDR_TTL_MS, PEER_ADDR_CACHE_MAX } from './peer-addr-cache.js';
import {
  PEER_ADDR_TTL_MS as CLIENT_PEER_ADDR_TTL_MS, MAX_ADDRS_PER_PEER, upsertPeerAddrs, type PeerAddrEntry,
} from '../src/network/p2p/bounded.js';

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

describe('PeerAddrCache.offer — only a peer may publish its own addresses', () => {
  const enc = (body: unknown) => new TextEncoder().encode(JSON.stringify(body));
  const addrsOf = (peerId: string, addrs = [`/p2p/relay/p2p-circuit/p2p/${peerId}`]) => enc({ peerId, addrs });

  it('caches a payload whose peerId is the authenticated gossip sender', () => {
    const c = new PeerAddrCache();
    expect(c.offer('alice', T, addrsOf('alice'), 0)).toBe(true);
    expect(c.has('alice')).toBe(true);
  });

  it("refuses a payload naming another peer's id, and the owner's entry is what the relay replays", () => {
    const c = new PeerAddrCache();
    const own = addrsOf('alice');
    c.offer('alice', T, own, 0);
    expect(c.offer('mallory', T, addrsOf('alice', ['/ip4/6.6.6.6/tcp/1']), 1)).toBe(false);
    expect([...c.fresh(T, all, 2)].map(e => e.data)).toEqual([own]);
    // Nor can a spoofer plant an entry for a peer the relay has not heard from.
    expect(c.offer('mallory', T, addrsOf('bob'), 3)).toBe(false);
    expect(c.has('bob')).toBe(false);
  });

  it("caches only what a client would accept: the sender's own circuit addrs, capped, and its own smoke address", () => {
    const c = new PeerAddrCache();
    const own = (i: number) => `/dns4/r.example/tcp/9090/ws/p2p/hop${i}/p2p-circuit/p2p/mallory`;
    const many = Array.from({ length: MAX_ADDRS_PER_PEER * 4 }, (_, i) => own(i));
    const payload = {
      peerId: 'mallory', smokeAddr: 'honest-provider',
      addrs: ['/dns4/victim.example/tcp/443/wss/p2p/mallory', '/p2p/relay/p2p-circuit/p2p/bob', ...many],
    };
    expect(c.offer('mallory', T, enc(payload), 0)).toBe(true);
    const [replayed] = [...c.fresh(T, all, 1)];
    expect(JSON.parse(new TextDecoder().decode(replayed.data))).toEqual({
      peerId: 'mallory',
      addrs: Array.from({ length: MAX_ADDRS_PER_PEER }, (_, i) => `/p2p/hop${i}/p2p-circuit/p2p/mallory`),
    });
    // An honest payload is replayed as sent.
    const honest = enc({ peerId: 'alice', addrs: ['/p2p/relay/p2p-circuit/p2p/alice'], smokeAddr: 'alice' });
    c.offer('alice', T, honest, 2);
    expect([...c.fresh(T, id => id === 'alice', 3)].map(e => e.data)).toEqual([honest]);
  });

  it('refuses a payload with none of its own circuit addrs, which leaves nothing to dial', () => {
    const c = new PeerAddrCache();
    expect(c.offer('mallory', T, addrsOf('mallory', ['/dns4/victim.example/tcp/443/wss/p2p/mallory']), 0)).toBe(false);
    expect(c.offer('mallory', T, addrsOf('mallory', ['/p2p/relay/p2p-circuit/p2p/bob']), 0)).toBe(false);
    expect(c.size).toBe(0);
  });

  it('refuses an unsigned message (no authenticated sender) and malformed payloads', () => {
    const c = new PeerAddrCache();
    expect(c.offer(undefined, T, addrsOf('alice'), 0)).toBe(false);
    expect(c.offer('alice', T, new TextEncoder().encode('{nope'), 0)).toBe(false);
    expect(c.offer('alice', T, enc({ peerId: 'alice', addrs: [] }), 0)).toBe(false);
    expect(c.offer('alice', T, enc({ peerId: 'alice', addrs: 'x' }), 0)).toBe(false);
    expect(c.offer('alice', T, enc(null), 0)).toBe(false);
    expect(c.size).toBe(0);
  });
});

describe('one peer-addr TTL for relay and client (src/network/p2p/bounded.ts)', () => {
  it('the relay cache and the client table share the constant', () => {
    expect(new PeerAddrCache().ttlMs).toBe(CLIENT_PEER_ADDR_TTL_MS);
  });

  it('a client forgets an address no later than the relay stops replaying it', () => {
    const relay = new PeerAddrCache();
    const client = new Map<string, PeerAddrEntry>();
    relay.set('p', T, bytes(), 0);
    upsertPeerAddrs(client, 'p', ['/a'], 0);
    const t = relay.ttlMs;                         // the relay no longer replays p from here
    expect([...relay.fresh(T, all, t)]).toHaveLength(0);
    upsertPeerAddrs(client, 'q', ['/b'], t + 1);   // the client's next insert sweeps
    expect(client.has('p')).toBe(false);
  });
});
