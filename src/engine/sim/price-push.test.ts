import { describe, expect, it } from 'vitest';
import { RATE_FROM, RATE_PLAIN, RATE_TO, RATE_TOP, rateOf } from '../content/escrow.js';
import { bestPush, pushPaysFrom, rateAt } from './price-push.js';

/** What the fee is built with, and past what the relays take no more lines (relay/day-pay.ts). */
const built = { from: RATE_FROM / 100, to: RATE_TO / 100, top: RATE_TOP / RATE_PLAIN, stop: 0.9 };

describe('filling the network to earn more', () => {
  it('is computed over the fee that is built', () => {
    for (const full of [0, 60, 63, 75, 90, 100]) expect(Math.abs(rateAt(full / 100, built) * 100 - rateOf(full))).toBeLessThan(1);
  });
  it('takes more than a third of all that is kept, even when every byte is paid for', () => {
    expect([1, 0.5, 0.2].map(paidPart => pushPaysFrom({ ...built, paidPart }))).toEqual([0.38, 0.57, 0.8]);
    for (const held of [0.05, 0.2, 0.33]) for (const fill of [0.5, 0.6, 0.7, 0.8, 0.88]) expect(bestPush({ ...built, held, fill, paidPart: 1 }).gain).toBe(0);
  });
  it('would have paid for a tenth, had the fee tripled from 80 % on', () => {
    expect(pushPaysFrom({ from: 0.8, to: 0.95, top: 3, stop: 0.9, paidPart: 1 })).toBeLessThanOrEqual(0.12);
  });
});
