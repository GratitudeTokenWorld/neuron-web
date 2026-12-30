import { describe, expect, it } from 'vitest';
import { runRefusal, type RefusalReading, type RefusalSetting } from './upload-refusal';
import { rng } from './placement';

const base: RefusalSetting = { people: 300, newUntil: 1, churn: 0.1, replaced: 1, wanted: 0.15, months: 24, shock: 0 };
const run = (s: Partial<RefusalSetting>, seed = 1): RefusalReading => runRefusal({ ...base, ...s }, rng(seed));
const middle = { newUntil: 0.9, middleUntil: 0.8 };

describe('more is asked for than there is room (sim/upload-refusal.ts)', () => {
  it('with nothing refused, files are lost for good and most are short of copies', () => {
    const r = run({});
    expect(r.lost).toBeGreaterThan(0.002);
    expect(r.short).toBeGreaterThan(0.5);
  });

  it('a reserve on each device alone does not hold: repair and newcomers fill the network anyway', () => {
    const r = run({ newUntil: 0.8 });
    expect(r.fill).toBeGreaterThan(0.95);
    expect(r.short).toBeGreaterThan(0.03);
  });

  it('new files stop while the middle device is 80 % full: every file keeps ten copies, also after a tenth leave at once', () => {
    for (const shock of [0, 0.1]) {
      const r = run({ ...middle, shock });
      expect(r.lost).toBe(0);
      expect(r.short).toBeLessThan(0.02);
      expect(r.fill).toBeLessThan(0.95);
    }
  });

  it('does not save a network that shrinks for good, nor the copies when three in ten lie; files are still not lost', () => {
    for (const s of [{ churn: 0.05, replaced: 0.5 }, { liars: 0.3 }]) {
      const r = run({ ...middle, ...s });
      expect(r.lost).toBeLessThan(0.001);
      expect(r.short).toBeGreaterThan(0.02);
    }
  });
});
