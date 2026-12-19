import { describe, it, expect } from 'vitest';
import {
  capSet, upsertPeerAddrs, PeerRateLimiter, BUCKET_CAPACITY, PEER_ADDR_TTL_MS, BUCKET_IDLE_MS, MAX_BUCKETS,
  MAX_PEER_ADDRS, MAX_ADDRS_PER_PEER, PEER_ADDR_BROADCAST_MS, sanitizePeerAddrs, type PeerAddrEntry,
} from './bounded';

describe('capSet', () => {
  it('trims to the cap, dropping the oldest insertions', () => {
    const s = new Set(['a', 'b', 'c', 'd', 'e']);
    capSet(s, 3);
    expect([...s]).toEqual(['c', 'd', 'e']);
  });

  it('leaves a set at or under the cap alone', () => {
    const s = new Set(['a', 'b']);
    capSet(s, 2);
    expect([...s]).toEqual(['a', 'b']);
  });

  it('holds the bound under a sustained flood', () => {
    const s = new Set<string>();
    for (let i = 0; i < 1000; i++) { s.add(String(i)); capSet(s, 100); }
    expect(s.size).toBe(100);
    expect(s.has('999')).toBe(true);
    expect(s.has('899')).toBe(false);
  });
});

describe('upsertPeerAddrs', () => {
  it('evicts entries past the TTL on insert', () => {
    const m = new Map<string, PeerAddrEntry>();
    upsertPeerAddrs(m, 'old', ['/a'], 0);
    upsertPeerAddrs(m, 'mid', ['/b'], PEER_ADDR_TTL_MS);
    upsertPeerAddrs(m, 'new', ['/c'], PEER_ADDR_TTL_MS + 1);
    expect([...m.keys()].sort()).toEqual(['mid', 'new']);
    expect(m.get('new')).toEqual({ addrs: ['/c'], updatedAt: PEER_ADDR_TTL_MS + 1 });
  });

  it('is capped inside the TTL, dropping the least recently updated (minted peer ids cost nothing)', () => {
    const m = new Map<string, PeerAddrEntry>();
    for (let i = 0; i < 5_000; i++) upsertPeerAddrs(m, `p${i}`, ['/a'], 0);
    expect(m.size).toBe(MAX_PEER_ADDRS);
    expect(m.has('p4999')).toBe(true);
    expect(m.has('p0')).toBe(false);
    // An update moves a peer to the back of the eviction order.
    const small = new Map<string, PeerAddrEntry>();
    upsertPeerAddrs(small, 'a', ['/1'], 0, PEER_ADDR_TTL_MS, 2);
    upsertPeerAddrs(small, 'b', ['/1'], 0, PEER_ADDR_TTL_MS, 2);
    upsertPeerAddrs(small, 'a', ['/2'], 1, PEER_ADDR_TTL_MS, 2);
    upsertPeerAddrs(small, 'c', ['/1'], 2, PEER_ADDR_TTL_MS, 2);
    expect([...small.keys()]).toEqual(['a', 'c']);
  });

  it('the TTL outlasts several broadcast periods, so a lost broadcast or two does not drop a live peer', () => {
    expect(PEER_ADDR_BROADCAST_MS).toBeGreaterThan(0);
    expect(PEER_ADDR_TTL_MS / PEER_ADDR_BROADCAST_MS).toBeGreaterThanOrEqual(4);
    // …and a live peer refreshing on that cadence is never swept.
    const m = new Map<string, PeerAddrEntry>();
    for (let t = 0; t <= 3 * PEER_ADDR_TTL_MS; t += PEER_ADDR_BROADCAST_MS) {
      upsertPeerAddrs(m, 'live', ['/a'], t);
      upsertPeerAddrs(m, `other-${t}`, ['/b'], t);
    }
    expect(m.has('live')).toBe(true);
  });

  it('keeps at most MAX_ADDRS_PER_PEER addrs per peer', () => {
    const m = new Map<string, PeerAddrEntry>();
    upsertPeerAddrs(m, 'p', Array.from({ length: 500 }, (_, i) => `/a${i}`), 0);
    expect(m.get('p')!.addrs).toHaveLength(MAX_ADDRS_PER_PEER);
  });
});

describe('PeerRateLimiter', () => {
  it('allows a burst of BUCKET_CAPACITY, then refills over time', () => {
    const r = new PeerRateLimiter();
    for (let i = 0; i < BUCKET_CAPACITY; i++) expect(r.consume('p', 0)).toBe(true);
    expect(r.consume('p', 0)).toBe(false);
    expect(r.consume('q', 0)).toBe(true); // per peer
    expect(r.consume('p', 100)).toBe(true); // 0.1 s × 10/s = 1 token
    expect(r.consume('p', 100)).toBe(false);
  });

  it('refill never exceeds capacity', () => {
    const r = new PeerRateLimiter(2, 10);
    r.consume('p', 0);
    let ok = 0;
    for (let i = 0; i < 5; i++) if (r.consume('p', 1_000_000)) ok++;
    expect(ok).toBe(2);
  });

  it('evicts idle buckets (idle means full, so dropping one is lossless)', () => {
    const r = new PeerRateLimiter();
    for (let i = 0; i < 1_000; i++) r.consume(`minted-${i}`, 0);
    expect(r.size).toBe(1_000);
    r.consume('later', BUCKET_IDLE_MS + 1);
    expect(r.size).toBe(1);
  });

  it('a recently used bucket survives the sweep and keeps its debt', () => {
    const r = new PeerRateLimiter(2, 0.001); // refills ~never
    r.consume('old', 0);
    r.consume('busy', 0); r.consume('busy', 0);
    r.consume('busy', BUCKET_IDLE_MS); // touched again: back of the order
    const later = BUCKET_IDLE_MS + 60_001; // past the sweep interval
    r.consume('x', later);
    expect(r.size).toBe(2); // 'old' swept, 'busy' kept
    expect(r.consume('busy', later + 1)).toBe(false); // still drained
  });

  it('never holds more than maxBuckets, even with no idle time', () => {
    const r = new PeerRateLimiter(BUCKET_CAPACITY, 10, BUCKET_IDLE_MS, 100);
    for (let i = 0; i < 10_000; i++) r.consume(`minted-${i}`, i);
    expect(r.size).toBe(100);
    expect(new PeerRateLimiter().size).toBe(0);
    expect(MAX_BUCKETS).toBeGreaterThan(0);
  });
});

describe('sanitizePeerAddrs', () => {
  const via = (transport: string, relay: string, tail = '/p2p-circuit/p2p/M') => `${transport}/p2p/${relay}${tail}`;

  it('keeps only the relay hop: a transport aimed at another host never reaches the dialer or the relay cache', () => {
    const out = sanitizePeerAddrs({ peerId: 'M', addrs: [via('/dns4/victim.example/tcp/443/wss', '12D3KooWX')] });
    expect(out?.addrs).toEqual(['/p2p/12D3KooWX/p2p-circuit/p2p/M']);
    expect(out!.addrs.some(a => a.includes('victim.example'))).toBe(false);
  });

  it('one entry per hop across the transports a relay listens on; webrtc circuits kept as such', () => {
    const out = sanitizePeerAddrs({ peerId: 'M', addrs: [
      via('/ip4/1.2.3.4/tcp/9090/ws', 'R'), via('/dns4/r.example/tcp/443/wss', 'R'),
      via('/dns4/r.example/tcp/443/wss', 'R', '/p2p-circuit/webrtc/p2p/M'),
    ] });
    expect(out?.addrs).toEqual(['/p2p/R/p2p-circuit/p2p/M', '/p2p/R/p2p-circuit/webrtc/p2p/M']);
  });

  it('drops what is not exactly a hop to the named peer', () => {
    for (const a of [
      '/dns4/victim.example/tcp/443/wss/p2p-circuit/p2p/M',           // no relay hop
      '/p2p-circuit/p2p/M',
      via('/dns4/r.example/tcp/443/wss', 'R', '/p2p-circuit/p2p/M/p2p/X'),
      via('/dns4/r.example/tcp/443/wss', 'R', '/p2p-circuit/p2p/X/p2p-circuit/p2p/M'),
      via('/dns4/r.example/tcp/443/wss', 'R', '/p2p-circuit/tcp/1/p2p/M'),
      via('', '', '/p2p-circuit/p2p/M'),                                // empty hop id
    ]) expect(sanitizePeerAddrs({ peerId: 'M', addrs: [a] }), a).toBeNull();
  });
});
