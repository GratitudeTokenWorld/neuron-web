import { describe, it, expect } from 'vitest';
import { finiteNum, fmtAgo, fmtBytes, fmtGB, fmtLockRemaining, fmtUptime } from './format.js';
import { HOSTILE } from './test-html.js';

describe('fmtBytes — never renders the unmeasured, never passes a string through', () => {
  it('renders "—" for NaN, ±Infinity and negatives instead of "NaN B"', () => {
    for (const v of [NaN, Infinity, -Infinity, -1]) expect(fmtBytes(v)).toBe('—');
  });
  it('a string size cannot reach the output (it used to fall through to `${n} B` — raw innerHTML)', () => {
    expect(fmtBytes(HOSTILE.tag as unknown as number)).toBe('—');
    expect(fmtBytes('2048' as unknown as number)).toBe('—');
  });
  it('keeps 0 as a real measurement', () => {
    expect(fmtBytes(0)).toBe('0 B');
  });
});

describe('finiteNum', () => {
  it('accepts only finite numbers', () => {
    expect(finiteNum(5)).toBe(5);
    expect(finiteNum(0)).toBe(0);
    expect(finiteNum(-2.5)).toBe(-2.5);
    for (const v of ['5', NaN, Infinity, null, undefined, 5n, {}, [5]]) expect(finiteNum(v)).toBeUndefined();
  });
});

describe('fmtGB', () => {
  it('switches to TB at 1024 GB', () => {
    expect(fmtGB(0)).toBe('0.0 GB');
    expect(fmtGB(1023.9)).toBe('1023.9 GB');
    expect(fmtGB(1024)).toBe('1.00 TB');
    expect(fmtGB(1536)).toBe('1.50 TB');
  });
  it('renders "—" for a non-finite total', () => {
    expect(fmtGB(NaN)).toBe('—');
    expect(fmtGB(Infinity)).toBe('—');
  });
});

describe('fmtAgo — no negative elapsed times', () => {
  it('formats seconds, minutes and hours at their boundaries', () => {
    expect(fmtAgo(0)).toBe('0s ago');
    expect(fmtAgo(59_999)).toBe('59s ago');
    expect(fmtAgo(60_000)).toBe('1m ago');
    expect(fmtAgo(3_599_999)).toBe('59m ago');
    expect(fmtAgo(3_600_000)).toBe('1h ago');
  });
  it('a future timestamp is unknown ("—"), not "-5s ago" and not "0s ago"', () => {
    expect(fmtAgo(-5_000)).toBe('—');
    expect(fmtAgo(-1)).toBe('—');
  });
  it('NaN (e.g. Math.max of an empty list) is unknown', () => {
    expect(fmtAgo(NaN)).toBe('—');
    expect(fmtAgo(Date.now() - Math.max())).toBe('—');
  });
});

describe('fmtUptime', () => {
  it("is '-' while stopped or unknown", () => {
    expect(fmtUptime(0)).toBe('-');
    expect(fmtUptime(-1000)).toBe('-');
    expect(fmtUptime(NaN)).toBe('-');
  });
  it('formats s / m s / h m', () => {
    expect(fmtUptime(999)).toBe('0s');
    expect(fmtUptime(59_000)).toBe('59s');
    expect(fmtUptime(61_000)).toBe('1m 1s');
    expect(fmtUptime(3_600_000 + 125_000)).toBe('1h 2m');
  });
});

describe('fmtLockRemaining', () => {
  it('rounds up to the whole second, so a lockout never reads as over early', () => {
    expect(fmtLockRemaining(1)).toBe('1s');
    expect(fmtLockRemaining(59_001)).toBe('1m 0s');
    expect(fmtLockRemaining(65_000)).toBe('1m 5s');
  });
  it('never renders a negative remainder (lockedUntil already passed)', () => {
    expect(fmtLockRemaining(-30_000)).toBe('0s');
    expect(fmtLockRemaining(NaN)).toBe('0s');
  });
});
