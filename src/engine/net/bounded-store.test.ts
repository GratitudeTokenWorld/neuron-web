import { describe, it, expect } from 'vitest';
import { trimOldest } from './bounded-store.js';

type Row = { ts: number };
const age = (r: Row) => r.ts;

function storeOf(n: number): Map<string, Row> {
  const m = new Map<string, Row>();
  // Inserted newest-first, so insertion order and age disagree: the trim must use age.
  for (let i = n - 1; i >= 0; i--) m.set(`k${i}`, { ts: i });
  return m;
}

describe('trimOldest', () => {
  it('does nothing at or under the cap', () => {
    const m = storeOf(10);
    expect(trimOldest(m, 10, 3, age)).toBe(0);
    expect(m.size).toBe(10);
  });

  it('over the cap, drops the OLDEST by claimed time down to cap - headroom', () => {
    const m = storeOf(11);
    expect(trimOldest(m, 10, 3, age)).toBe(4);
    expect(m.size).toBe(7);
    // k0..k3 were the oldest; everything newer survives.
    for (let i = 0; i < 4; i++) expect(m.has(`k${i}`)).toBe(false);
    for (let i = 4; i < 11; i++) expect(m.has(`k${i}`)).toBe(true);
  });

  it('headroom 0 is the exact-cap behaviour (drops only the excess)', () => {
    const m = storeOf(13);
    expect(trimOldest(m, 10, 0, age)).toBe(3);
    expect(m.size).toBe(10);
    expect(m.has('k2')).toBe(false);
    expect(m.has('k3')).toBe(true);
  });

  it('never leaves more than cap rows, and sorts once per headroom writes, not per write', () => {
    const cap = 1_000;
    const headroom = 100;
    const m = new Map<string, Row>();
    let trims = 0;
    for (let i = 0; i < 5_000; i++) {
      m.set(`r${i}`, { ts: i });
      if (trimOldest(m, cap, headroom, age) > 0) trims++;
      expect(m.size).toBeLessThanOrEqual(cap);
    }
    // 4,000 writes past the cap, one trim (one sort) per 101 of them.
    expect(trims).toBeLessThanOrEqual(Math.ceil(4_000 / headroom));
    expect(trims).toBeGreaterThan(0);
    // The newest record is always kept.
    expect(m.has('r4999')).toBe(true);
  });

  it('clamps a headroom larger than the cap to an empty store, never a negative target', () => {
    const m = storeOf(5);
    expect(trimOldest(m, 4, 99, age)).toBe(5);
    expect(m.size).toBe(0);
  });
});
