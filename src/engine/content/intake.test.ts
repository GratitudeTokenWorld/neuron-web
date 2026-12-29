import { describe, expect, it } from 'vitest';
import { intakeAfter, intakeAt, intakeAtLeast } from './intake';
import { STORAGE_EPOCH_MS } from './provider-ledger';

const GB = 1024 ** 3, WEEK = 7 * STORAGE_EPOCH_MS;

describe('what a person got to keep lately', () => {
  it('halves every week, and is nothing below a megabyte, so every entry goes', () => {
    const i = intakeAfter(undefined, 8 * GB, 0);
    expect([intakeAt(i, 0), intakeAt(i, WEEK), intakeAt(i, 3 * WEEK)]).toEqual([8 * GB, 4 * GB, GB]);
    expect(intakeAt(i, 14 * WEEK)).toBe(0);
    expect(intakeAt(undefined, 5)).toBe(0);
  });

  it('adds to what is left; another\'s count counts only when it is more', () => {
    const i = intakeAfter(intakeAfter(undefined, 8 * GB, 0), GB, WEEK);
    expect(intakeAt(i, WEEK)).toBe(5 * GB);
    expect(intakeAt(intakeAtLeast(i, 2 * GB, WEEK), WEEK)).toBe(5 * GB);
    expect(intakeAt(intakeAtLeast(i, 6 * GB, WEEK), WEEK)).toBe(6 * GB);
  });

  it('a clock that went back does not make it more', () => {
    expect(intakeAt(intakeAfter(undefined, 8 * GB, WEEK), 0)).toBe(8 * GB);
  });
});
