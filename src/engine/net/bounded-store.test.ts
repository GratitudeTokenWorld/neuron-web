import { describe, it, expect } from 'vitest';
import { trimFairest, trimOldest } from './bounded-store.js';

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

describe('trimFairest', () => {
  type Owned = { owner: string };
  const owner = (r: Owned) => r.owner;
  const counts = (m: Map<string, Owned>) => {
    const n: Record<string, number> = {};
    for (const r of m.values()) n[r.owner] = (n[r.owner] ?? 0) + 1;
    return n;
  };
  const fill = (rows: Record<string, number>) => {
    const m = new Map<string, Owned>();
    for (const [o, n] of Object.entries(rows)) for (let i = 0; i < n; i++) m.set(`${o}${i}`, { owner: o });
    return m;
  };

  it('does nothing at or under the cap', () => {
    const m = fill({ a: 6, b: 4 });
    expect(trimFairest(m, 10, 3, owner)).toBe(0);
    expect(m.size).toBe(10);
  });

  it('a flooding owner loses only its own rows, the least recently updated first', () => {
    const m = new Map([...fill({ honest: 3, other: 1 }), ...fill({ flood: 10_000 })]);
    trimFairest(m, 1_000, 100, owner);
    expect(counts(m)).toEqual({ honest: 3, other: 1, flood: 896 });
    expect(m.has('flood9999')).toBe(true);
    expect(m.has('flood9103')).toBe(false);
    expect(m.has('flood9104')).toBe(true);
  });

  it('many owners with one row each: only the excess goes, never the whole store', () => {
    const m = new Map<string, Owned>(Array.from({ length: 11 }, (_, i) => [`k${i}`, { owner: `o${i}` }]));
    expect(trimFairest(m, 10, 2, owner)).toBe(3);
    expect([...m.keys()]).toEqual(['k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9', 'k10']);
  });

  it('trims to exactly cap - headroom, owners above the level within one row of each other', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    for (let round = 0; round < 200; round++) {
      const before = fill(Object.fromEntries(Array.from({ length: 1 + rnd(9) }, (_, i) => [`o${i}-`, 1 + rnd(30)])));
      const cap = 1 + rnd(before.size), headroom = rnd(5), was = counts(before), size = before.size;
      const dropped = trimFairest(before, cap, headroom, owner);
      if (size <= cap) { expect(dropped).toBe(0); continue; }
      expect(before.size).toBe(Math.max(0, cap - headroom));
      expect(dropped).toBe(size - before.size);
      const now = counts(before);
      const cut = Object.keys(was).filter(o => (now[o] ?? 0) < was[o]!).map(o => now[o] ?? 0);
      const kept = Object.keys(was).filter(o => now[o] === was[o]).map(o => was[o]!);
      expect(Math.max(...cut) - Math.min(...cut)).toBeLessThanOrEqual(1);
      if (kept.length) expect(Math.max(...kept)).toBeLessThanOrEqual(Math.min(...cut) + 1);
    }
  });
});
