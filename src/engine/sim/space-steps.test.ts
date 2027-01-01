import { describe, expect, it } from 'vitest';
import { givesEnough } from '../content/gives';
import { closedGroup, runSteps, type StepsReading, type StepsSetting } from './space-steps';
import { rng } from './placement';

/** The tables of docs/research/2027-01-01/offered-space.md §5: these settings, seeds 1, 2 and 3. */
const base: StepsSetting = { believe: 'steps', people: 300, liars: 0.1, days: 240, flow: 0.01, wanted: 1, churn: 0.05, found: 0.3, part: 0.5 };
const run = (s: Partial<StepsSetting>, seed = 1): StepsReading => runSteps({ ...base, ...s }, rng(seed));

describe('an offer is only a word (sim/space-steps.ts)', () => {
  it('believed as stated, one liar in ten makes files lose every true copy and leaves most short; believed in steps, none is lost', () => {
    for (const seed of [1, 2]) {
      const stated = run({ believe: 'stated' }, seed), steps = run({}, seed);
      expect(stated.gone).toBeGreaterThan(0.05);
      expect(stated.short).toBeGreaterThan(0.5);
      expect(steps.gone).toBe(0);
      expect(steps.short).toBeLessThan(0.06);
      expect(steps.wasted).toBeLessThan(stated.wasted / 5);
    }
  });

  it('holds with three liars in ten', () => {
    const r = run({ liars: 0.3 });
    expect(r.gone).toBe(0);
    expect(r.short).toBeLessThan(0.15);
  });

  it('an honest server of 1 TB waits longer, by less than three times; at twice what it was shown to keep it would wait far longer', () => {
    const stated = run({ liars: 0, believe: 'stated' }).bigHalfFull, steps = run({ liars: 0 }).bigHalfFull;
    expect(steps).toBeGreaterThan(stated);
    expect(steps).toBeLessThan(3 * stated);
    expect(run({ liars: 0, times: 2 }).bigHalfFull).toBeGreaterThan(2 * steps);
  });

  it('a larger step lets liars with a real disk take too much', () => {
    expect(run({ liarGB: 50, times: 9 }).gone).toBeGreaterThan(5 * run({ liarGB: 50 }).gone);
  });

  it('the free gigabyte: liars with 1 GB lose it, few honest people do, and nobody is judged while there is room', () => {
    const tight = run({ wanted: 0.65 });
    expect(tight.liarsKeep).toBe(0);
    expect(tight.honestCut).toBeLessThan(0.07);
    const roomy = run({ wanted: 0.2 });
    expect([roomy.honestCut, roomy.liarsKeep]).toEqual([0, 1]);
    // Judged then, too, one honest person in ten would lose it for nothing.
    expect(run({ wanted: 0.2, from: 0 }).honestCut).toBeGreaterThan(0.08);
  });

  it('below twenty people nobody is judged', () => {
    const r = run({ people: 15, days: 130 });
    expect([r.counted, r.honestCut]).toEqual([undefined, 0]);
  });

  it('half of 12.5 GB is no proof of 12.5 GB, and a closed group keeps half a gigabyte each', () => {
    expect([givesEnough(4.9, 0.8, 0.5), givesEnough(5, 0.8, 0.5)]).toEqual([false, true]);
    expect(closedGroup(0.8, 0.5)).toEqual({ own: 0.5, friends: 5 });
    expect(closedGroup(0.8, 1)).toEqual({ own: 0, friends: 10 });
  });
});
