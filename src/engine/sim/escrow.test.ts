import { describe, expect, it } from 'vitest';
import { cheapest, runEscrow } from './escrow.js';

describe('the escrow, over years', () => {
  it('neither makes nor loses a milli, and two referees that exchange what they hold agree', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const r = runEscrow({ seed });
      expect(r.end, `seed ${seed}`).toBe(r.start);
      expect(r.split).toBe(0);
    }
  });

  it('the run is not an idle one: people earn, get back, are refused, lose what they never collect', () => {
    const rs = Array.from({ length: 5 }, (_, i) => runEscrow({ seed: i + 1, periods: 40 }));
    for (const k of ['burned', 'collected', 'back', 'expired'] as const) expect(rs.every(r => r[k] > 0n), k).toBe(true);
    expect(rs.some(r => r.refused > 0)).toBe(true);
  });

  it('a checkpoint kept back brings nobody a milli: what it could have doubled is lost', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const r = runEscrow({ seed, hidden: true });
      expect(r.end, `seed ${seed}`).toBeLessThanOrEqual(r.start);
    }
  });

  it('finds the two mistakes when they are put back', () => {
    const hidden = Array.from({ length: 5 }, (_, i) => runEscrow({ seed: i + 1, hidden: true, forgetful: true }));
    expect(hidden.every(r => r.end > r.start)).toBe(true);                             // UNIT from nothing
    expect(runEscrow({ oneSided: true }).split).toBeGreaterThan(0);
  });
});

describe('the price', () => {
  it('nobody has more kept than it pays for, however it commits and checkpoints', () => {
    let kept = 0;
    for (let seed = 1; seed <= 3_000; seed++) {
      const r = cheapest({ seed });
      expect(r.worth, `seed ${seed}`).toBeLessThanOrEqual(r.paid);
      if (r.worth > 0n) kept++;
    }
    expect(kept).toBeGreaterThan(1_000);
  });

  it('without the fee at the commit it finds the days of grace for nothing', () => {
    expect(Array.from({ length: 200 }, (_, i) => cheapest({ seed: i + 1, free: true })).some(r => r.worth > 2n * r.paid)).toBe(true);
  });
});
