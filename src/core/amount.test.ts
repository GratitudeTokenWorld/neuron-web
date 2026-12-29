import { describe, it, expect } from 'vitest';
import { formatUNIT } from './dag-block.js';
import { milliUnits, parseUNIT, parseUnitAmount } from './amount.js';

describe('parseUnitAmount — the send path takes only exact, positive amounts', () => {
  it('converts UNIT to milli-UNIT', () => {
    expect(parseUnitAmount('1')).toBe(1000);
    expect(parseUnitAmount('0.001')).toBe(1);
    expect(parseUnitAmount('1.5')).toBe(1500);
    expect(parseUnitAmount('.5')).toBe(500);
    expect(parseUnitAmount('2.')).toBe(2000);
    expect(parseUnitAmount('  3.25  ')).toBe(3250);
  });

  it('accepts trailing zeros past the milli-UNIT (exact), refuses real sub-milli digits (would truncate)', () => {
    expect(parseUnitAmount('1.5000')).toBe(1500);
    expect(parseUnitAmount('1.0005')).toBeUndefined();
    expect(parseUnitAmount('0.0001')).toBeUndefined();
  });

  it('refuses a comma decimal instead of sending the integer part (the old parseInt behaviour)', () => {
    expect(parseUnitAmount('1,5')).toBeUndefined();
  });

  it('refuses malformed, signed, exponent and non-numeric input', () => {
    for (const s of ['', ' ', '.', 'abc', '1.2.3', '1e3', '-1', '+1', '0x10', '1 000', 'Infinity', 'NaN']) {
      expect(parseUnitAmount(s), s).toBeUndefined();
    }
  });

  it('refuses zero', () => {
    for (const s of ['0', '0.000', '.0']) expect(parseUnitAmount(s), s).toBeUndefined();
  });

  it('refuses an amount that is not a safe integer of milli-UNIT (float would send a different number)', () => {
    const max = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
    expect(parseUnitAmount(String(max))).toBe(max * 1000);
    expect(parseUnitAmount('99999999999999999999')).toBeUndefined();
  });

  it('round-trips through formatUNIT for the amounts the toast reports', () => {
    for (const s of ['1', '0.001', '1.5', '999.25']) {
      expect(formatUNIT(parseUnitAmount(s)!)).toBe(s);
    }
  });

  it('groups with "," whatever the locale, because the decimal point is always "."', () => {
    // Fixed 2026-10-17: a "." locale used to render 1234.567 UNIT as "1.234.567".
    expect(formatUNIT(1_234_567)).toBe('1,234.567');
  });
});

describe('parseUNIT, which other apps call', () => {
  it('reads what the send form reads, and zero', () => {
    expect(parseUNIT('1.5')).toBe(1500);
    expect(parseUNIT('0')).toBe(0);
  });
  it('throws on what it cannot read exactly: it read "1,5" as 1', () => {
    for (const s of ['1,5', '1.0005', '1e3', '-1', '', 'abc', '99999999999999999999']) expect(() => parseUNIT(s), s).toThrow(RangeError);
  });
});

describe('milliUnits — an amount from a caller is taken as it is or refused', () => {
  it('takes a whole positive number or bigint', () => {
    expect(milliUnits(1)).toBe(1n);
    expect(milliUnits(10n ** 18n)).toBe(10n ** 18n);
    expect(milliUnits(Number.MAX_SAFE_INTEGER)).toBe(BigInt(Number.MAX_SAFE_INTEGER));
  });
  it('refuses a fraction, zero, a negative, an unsafe number and what is no number', () => {
    for (const a of [0.4, 1.5, 0, 0n, -1, -1n, NaN, Infinity, 2 ** 53, '5', undefined, null]) expect(milliUnits(a as never), String(a)).toBeUndefined();
  });
});

describe('formatUNIT boundaries (core/dag-block, used by every amount cell)', () => {
  it('formats milli-UNIT, number or bigint, identically', () => {
    expect(formatUNIT(0)).toBe('0');
    expect(formatUNIT(1)).toBe('0.001');
    expect(formatUNIT(1500n)).toBe(formatUNIT(1500));
    expect(formatUNIT(10n ** 9n)).toBe('1,000,000');
  });
  it('renders NaN/Infinity as "—" and negatives with their sign (fixed 2026-10-17)', () => {
    expect(formatUNIT(NaN)).toBe('—');
    expect(formatUNIT(Infinity)).toBe('—');
    expect(formatUNIT(-1500)).toBe('-1.5');
    expect(formatUNIT(-1)).toBe('-0.001');
  });
});
