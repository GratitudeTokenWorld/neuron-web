import { describe, it, expect } from 'vitest';
import { FutureDeferrals } from './future-deferrals.js';
import { MAX_FUTURE_SKEW_MS, admissibleAt } from '../core/timestamps.js';

/** T2 at first sight (DECISIONS.md 2026-12-19 → D1): defer, never refuse. */

const NOW = 1_700_000_000_000;
const b = (hash: string, timestamp: number) => ({ hash, timestamp });

describe('T2: a future-dated block waits, it is never judged early', () => {
  it('admits up to now + 5 min, inclusive; holds anything later', () => {
    const d = new FutureDeferrals();
    expect(d.admit(b('a', NOW + MAX_FUTURE_SKEW_MS), NOW)).toBe(true);
    expect(d.admit(b('b', NOW + MAX_FUTURE_SKEW_MS + 1), NOW)).toBe(false);
    expect(d.size).toBe(1);
    expect(admissibleAt(NOW - 1e12, NOW)).toBe(true);   // one-sided: no "too old" bound
  });

  it('releases a held block once the clock reaches it — deferred, not refused', () => {
    const d = new FutureDeferrals();
    const far = b('far', NOW + 10 * 60_000);
    expect(d.admit(far, NOW)).toBe(false);
    expect(d.takeDue(NOW + 4 * 60_000)).toEqual([]);
    expect(d.takeDue(NOW + 5 * 60_000)).toEqual([far]);
    expect(d.size).toBe(0);
    expect(d.admit(far, NOW + 5 * 60_000)).toBe(true);
  });

  it('releases in timestamp order (a chain\'s own order under T1) and holds a re-delivery once', () => {
    const d = new FutureDeferrals();
    d.admit(b('2', NOW + 20 * 60_000), NOW);
    d.admit(b('1', NOW + 10 * 60_000), NOW);
    d.admit(b('1', NOW + 10 * 60_000), NOW);
    expect(d.size).toBe(2);
    expect(d.takeDue(NOW + 60 * 60_000).map(x => x.hash)).toEqual(['1', '2']);
  });

  it('is bounded: past the cap the FARTHEST-dated goes, so a far-future flood cannot displace a nearer block', () => {
    const d = new FutureDeferrals(3);
    const honest = b('honest', NOW + 6 * 60_000);
    d.admit(honest, NOW);
    for (let i = 0; i < 100; i++) d.admit(b(`flood${i}`, NOW + 365 * 24 * 3_600_000 + i), NOW);
    expect(d.size).toBe(3);
    expect(d.takeDue(NOW + 60_000)).toEqual([honest]);
    // A newcomer dated beyond everything held is the one not kept.
    const full = new FutureDeferrals(1);
    full.admit(b('near', NOW + 6 * 60_000), NOW);
    full.admit(b('later', NOW + 7 * 60_000), NOW);
    expect(full.takeDue(NOW + 60 * 60_000).map(x => x.hash)).toEqual(['near']);
  });

  it('hands a timestamp no rule can compare to the validator instead of holding it forever', () => {
    const d = new FutureDeferrals();
    for (const ts of [Infinity, NaN, 1.5, 2 ** 53, '9'.repeat(20) as unknown as number]) {
      expect(d.admit(b(String(ts), ts), NOW)).toBe(true);
    }
    expect(d.size).toBe(0);
  });
});
