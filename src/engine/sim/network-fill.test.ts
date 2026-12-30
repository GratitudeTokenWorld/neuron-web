import { describe, it, expect } from 'vitest';
import { byMedian, run, type Reading, type Setting } from './network-fill';
import { rng } from './placement';

const base: Setting = { people: 3_000, liars: 0, attack: 'none', target: 0.7, churn: 0.002 };
const read = (s: Partial<Setting>, seed = 1): Reading => run({ ...base, ...s }, rng(seed));

describe('how full is the network (sim/network-fill.ts)', () => {
  it('with honest people all but the head count follow the truth', () => {
    for (const target of [0.3, 0.5, 0.7, 0.85]) {
      const r = read({ target });
      expect(Math.abs(r.sum - r.truth)).toBeLessThan(0.02);
      // Always early, never late: somebody who just came is empty and has kept little.
      expect(r.median - r.truth).toBeGreaterThan(0);
      expect(r.median - r.truth).toBeLessThan(0.12);
    }
  });

  it('a few who state a hundred times their space hide any shortage from the sum, and not from the median', () => {
    for (const liars of [0.01, 0.05, 0.2, 0.3]) {
      const r = read({ liars, attack: 'hide', target: 0.85 });
      expect(r.median).toBeGreaterThan(0.75);
      if (liars >= 0.05) expect(r.sum).toBeLessThan(0.4);
    }
  });

  it('made-up files that need no disk buy a voice only if a person may count for much', () => {
    const at = (counted: number) => read({ liars: 0.3, attack: 'stuff', target: 0.85, counted }).median;
    expect(at(1_000)).toBeLessThan(0.1);
    expect(at(30)).toBeGreaterThan(0.8);
  });

  it('those who state only what is full make it look full only once they keep half of everything', () => {
    for (const liars of [0.05, 0.2, 0.3]) {
      const r = read({ liars, attack: 'feign', target: 0.5 });
      expect(r.median).toBeLessThan(0.7);
    }
    expect(byMedian([{ real: 1, stated: 1, held: 1, liar: true }, { real: 9, stated: 9, held: 0.9, liar: false }])).toBe(1);
  });
});
