import { describe, it, expect } from 'vitest';
import type { Block } from '../../engine/core/block.js';
import { EpochWeights, snapshotWeights } from './epoch-weights.js';
import { classifyBlockStatus, countBlockStatuses } from './status.js';
import { CHALLENGE_WINDOW_MS } from './types.js';

describe('epoch weight snapshots', () => {
  it('snapshot sums the registry', () => {
    const reg = { validators: () => ['a', 'b'], weightOf: (id: string) => (id === 'a' ? 2 : 3) };
    const s = snapshotWeights(reg);
    expect(s.total).toBe(5);
    expect([...s.byId]).toEqual([['a', 2], ['b', 3]]);
  });

  it('a snapshotted epoch ignores live drift; others read live', () => {
    const w = new EpochWeights(4);
    let live = { weightOf: (_: string) => 1, totalWeight: () => 1 };
    const src = w.source(() => live);
    w.record(1, { total: 10, byId: new Map([['a', 10]]) });
    live = { weightOf: () => 99, totalWeight: () => 99 };   // registry swapped (reset)
    expect(src.weightOf('a', 1)).toBe(10);
    expect(src.weightOf('ghost', 1)).toBe(0);
    expect(src.totalWeight(1)).toBe(10);
    expect(src.weightOf('a', 0)).toBe(99);
    expect(src.totalWeight(2)).toBe(99);
  });

  it('retains only the window, so memory is bounded', () => {
    const w = new EpochWeights(4);
    for (let e = 1; e <= 20; e++) w.record(e, { total: e, byId: new Map() });
    expect(w.size).toBe(5);
    expect(w.has(15)).toBe(false);
    expect(w.has(16)).toBe(true);
  });
});

describe('block status', () => {
  const now = 1_000_000;
  it('frozen beats final beats the challenge window', () => {
    expect(classifyBlockStatus({ frozen: true, final: true, appliedAt: now, now }).status).toBe('rejected');
    expect(classifyBlockStatus({ frozen: false, final: true, appliedAt: now, now }).status).toBe('final');
    expect(classifyBlockStatus({ frozen: false, final: false, appliedAt: now, now }))
      .toEqual({ status: 'pending', settled: false });
  });
  it('a window entry settles once elapsed; own blocks never had one', () => {
    expect(classifyBlockStatus({ frozen: false, final: false, appliedAt: now - CHALLENGE_WINDOW_MS, now }))
      .toEqual({ status: 'confirmed', settled: true });
    expect(classifyBlockStatus({ frozen: false, final: false, appliedAt: undefined, now }))
      .toEqual({ status: 'confirmed', settled: false });
  });
  it('counts by status over held chains', () => {
    const b = (hash: string) => ({ hash }) as Block;
    const st: Record<string, 'final' | 'pending' | 'rejected' | 'confirmed'> = { a: 'final', b: 'pending', c: 'rejected', d: 'confirmed' };
    expect(countBlockStatuses([[b('a'), b('b')], [b('c'), b('d'), b('d')]], h => st[h]!)).toEqual(
      { blocks: 5, finalBlocks: 1, confirmedBlocks: 2, pendingBlocks: 1, rejectedBlocks: 1 });
  });
});
