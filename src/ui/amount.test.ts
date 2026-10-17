import { describe, it, expect } from 'vitest';
import { formatUNIT, parseUNIT } from '../core/dag-block';
import { parseUnitAmount } from './amount.js';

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
    // The lenient parser silently sends 0 or a truncated amount for these:
    expect(parseUNIT('1.0005')).toBe(1000);
  });

  it('refuses a comma decimal instead of sending the integer part (the old parseInt behaviour)', () => {
    expect(parseUNIT('1,5')).toBe(1000);       // control: what the button used to send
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

  it('KNOWN GAP (core/dag-block): grouping follows the locale but the decimal point is always "."', () => {
    // In a locale that groups with "." (de, ro, …) 1234.567 UNIT renders
    // "1.234.567" — indistinguishable from 1,234,567 UNIT. Locale-independent
    // statement of the defect: the output is the locale's grouped integer + ".567".
    expect(formatUNIT(1_234_567)).toBe(`${(1234).toLocaleString()}.567`);
  });
});

describe('formatUNIT boundaries (core/dag-block, used by every amount cell)', () => {
  it('formats milli-UNIT, number or bigint, identically', () => {
    expect(formatUNIT(0)).toBe('0');
    expect(formatUNIT(1)).toBe('0.001');
    expect(formatUNIT(1500n)).toBe(formatUNIT(1500));
    expect(formatUNIT(10n ** 9n)).toBe((1_000_000).toLocaleString());
  });
  it('KNOWN GAP (not ui-owned): NaN and negatives render garbage, so UI callers must guard', () => {
    expect(formatUNIT(NaN)).toContain('NaN');
    expect(formatUNIT(-1500)).not.toBe('-1.5');
  });
});
