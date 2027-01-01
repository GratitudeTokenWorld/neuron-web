import { describe, expect, it } from 'vitest';
import { COPIES, runNetwork, SLICES, type Mix } from './slices-network.js';

/** Two people in ten are on most of the time, half in the evening only, the rest on a phone now and then. */
const EVENING: Mix = { server: 0.05, on: 0.15, evening: 0.55, phone: 0.25 };
const at = { files: 60, days: 20, mix: EVENING, zones: 4, churn: 0.1, cut: { part: 0.2, hours: 30 } };

describe('files as slices over a whole network', () => {
  it('take half the room of ten copies or less, and are read as surely, also with a fifth of the people cut off', () => {
    const copies = runNetwork(COPIES, { ...at, people: 400 }), slices = runNetwork(SLICES, { ...at, people: 400, leastOn: 0.6 });
    for (const x of [copies, slices]) expect([x.unreadable, x.unreadableCut, x.lost]).toEqual([0, 0, 0]);
    expect(copies.room / slices.room).toBeGreaterThan(2);
    expect(slices.traffic).toBeLessThan(copies.traffic);
  });

  it('need some eighty people who are on most of the time: with forty the lost ones are made again all day, and a cut leaves files unreadable', () => {
    const few = runNetwork(SLICES, { ...at, people: 200, leastOn: 0.6 }), enough = runNetwork(SLICES, { ...at, people: 400, leastOn: 0.6 });
    expect(few.traffic).toBeGreaterThan(20 * enough.traffic);
    const any = runNetwork(SLICES, { ...at, people: 60 });       // given to anybody, for want of better
    expect(any.unreadableCut).toBeGreaterThan(0.2);
    expect(runNetwork(COPIES, { ...at, people: 60 }).unreadableCut).toBe(0);
  });
});
