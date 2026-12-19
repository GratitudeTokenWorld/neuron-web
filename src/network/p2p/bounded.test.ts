import { describe, it, expect } from 'vitest';
import { capSet, PeerRateLimiter, BUCKET_CAPACITY, BUCKET_IDLE_MS, MAX_BUCKETS } from './bounded';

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
