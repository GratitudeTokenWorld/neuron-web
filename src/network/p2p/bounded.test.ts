import { describe, it, expect } from 'vitest';
import { capSet, upsertPeerAddrs, PeerRateLimiter, BUCKET_CAPACITY, PEER_ADDR_TTL_MS, type PeerAddrEntry } from './bounded';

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
});
