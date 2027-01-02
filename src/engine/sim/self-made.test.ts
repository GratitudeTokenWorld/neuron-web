import { describe, expect, it } from 'vitest';
import { STORAGE_CHARGE_MILLI_PER_GB_PERIOD } from '../content/storage-charge.js';
import { burnOfSwap, payOfHidden, walkPasses, type Shelf } from './self-made.js';

/** A device with 100 strangers' files, and as many friends as said, each with ten gigabytes that need no disk. */
const shelf = (friends: number, strangers = 100): Shelf => ({ strangers, strangersGB: strangers, friends, friendsGB: 10 * friends });
const best = (s: Shelf, ownersCheck: number) => Math.max(...[0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1].map(g => payOfHidden(s, g, ownersCheck) - (1 - g)));

describe('made-up files among friends', () => {
  it('hide little while there are fewer friends than strangers', () => {
    expect(walkPasses(shelf(0), 0.05)).toBeLessThan(0.01);
    expect(walkPasses(shelf(50), 0.05)).toBeLessThan(0.1);
    expect(payOfHidden(shelf(50), 0.1, 0)).toBeLessThan(0.05);
  });

  it('water the walk down when they are many: alone it would not find what is gone', () => {
    expect(walkPasses(shelf(10_000), 1)).toBeGreaterThan(0.4);
    expect(best(shelf(10_000), 0)).toBeGreaterThan(0.4);
  });

  it('and then the owners find it: a file that is gone is paid for about a week, however many friends there are', () => {
    for (const friends of [0, 100, 10_000, 1_000_000]) expect(best(shelf(friends), 1 / 7), `${friends}`).toBeLessThan(0.25);
    expect(payOfHidden(shelf(1_000_000), 1, 1 / 7, 365)).toBeLessThan(0.02);   // over a year: those of the first week
  });

  it('cost a tenth of what they pay each other past a hundred gigabytes kept, and nothing up to there', () => {
    expect([burnOfSwap(100), burnOfSwap(110), burnOfSwap(10_000)]).toEqual([0n, BigInt(STORAGE_CHARGE_MILLI_PER_GB_PERIOD), 990n * BigInt(STORAGE_CHARGE_MILLI_PER_GB_PERIOD)]);
  });
});
