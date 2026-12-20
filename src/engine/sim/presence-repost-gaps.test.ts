import { describe, it, expect } from 'vitest';
import { quantile, summarizeGaps, chooseListingWindow, formatGapSummary } from './presence-repost-gaps.js';

describe('presence re-post gaps — the summary and the window rule', () => {
  it('nearest-rank quantiles, and exceedances counted per threshold', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2);
    expect(quantile([1, 2, 3, 4], 0.99)).toBe(4);
    expect(quantile([], 0.5)).toBeNaN();
    const s = summarizeGaps([1, 1, 1, 2.1, 3.5]);
    expect(s.n).toBe(5);
    expect(s.over).toEqual([[1.5, 2], [2, 2], [3, 1]]);
    expect(formatGapSummary(s)).toMatch(/>1\.5: 2 >2: 2 >3: 1$/);
    expect(formatGapSummary(s)).toContain('>3: 1');
    expect(summarizeGaps([]).n).toBe(0);
  });

  it('too little data cannot set the window: the assumed value stands', () => {
    const c = chooseListingWindow(Array(500).fill(1), 0.001);
    expect(c).toMatchObject({ periods: 3, resolvable: false, needN: 3000, n: 500 });
  });

  it('enough data sets the smallest whole window whose exceedance is within the target', () => {
    // 1 % of posts lost once (gap 2), 0.01 % lost twice (gap 3): with target 0.1 %, k = 2 suffices.
    const gaps = [...Array(9_890).fill(1.01), ...Array(100).fill(2.01), ...Array(10).fill(3.01)];
    expect(chooseListingWindow(gaps, 0.001)).toMatchObject({ periods: 3, resolvable: true });
    expect(chooseListingWindow(gaps, 0.02)).toMatchObject({ periods: 2, resolvable: true });
    // Never below the floor, whatever the data.
    expect(chooseListingWindow(Array(10_000).fill(1), 0.001).periods).toBe(2);
  });
});
