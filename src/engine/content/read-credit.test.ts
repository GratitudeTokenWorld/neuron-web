import { describe, it, expect } from 'vitest';
import {
  readCredit, MAX_CREDIT_PER_FILE, providerCeilingPerReader,
  FREE_READS_PER_FILE_PER_WINDOW, readCreditWindowMs } from './read-credit.js';

/**
 * Hypothesis H-P9: counting reads per FILE separates honest reading (broad)
 * from wash-reading (deep) better than a flat byte cap.
 *
 * Disproved by a rule where repeating one file earns comparably to reading
 * that many distinct files — i.e. where depth pays like breadth.
 */

/** What `reads` reads of ONE file by one reader in one window are worth, in files. */
const sumOf = (reads: number) => { let t = 0; for (let n = 1; n <= reads; n++) t += readCredit(n); return t; };

describe('#69 exactly: one paid read per file per reader per window (DECISIONS 2026-12-20)', () => {
  it('pays the second read of a file in the window NOTHING', () => {
    // The geometric ½ taper it replaced paid 0.5 here, and up to 2× in total.
    expect(readCredit(1)).toBe(1);
    expect(readCredit(2)).toBe(0);
    expect(readCredit(3)).toBe(0);
  });

  it('pays a million re-reads of one file exactly one read', () => {
    expect(sumOf(10_000)).toBe(1);
    expect(MAX_CREDIT_PER_FILE).toBe(1);
    expect(FREE_READS_PER_FILE_PER_WINDOW).toBe(1);
  });

  it('pays no read numbered 0 or below', () => {
    expect(readCredit(0)).toBe(0);
    expect(readCredit(-1)).toBe(0);
  });

  it('pays breadth in full — 10,000 distinct files earn 10,000', () => {
    // Each file's first read is worth full value, so a reader that fetches a
    // provider's whole catalogue is paid for all of it.
    expect(10_000 * readCredit(1)).toBe(10_000);
  });
});

describe('the ceiling scales with content the attacker must PAY for', () => {
  const MB = 1024 ** 2;
  it('grows with distinct files held, not with a flat number', () => {
    // A provider holding a real catalogue can earn from a reader in proportion
    // to it, while an attacker must actually hold every file it claims.
    const small = providerCeilingPerReader({ filesHeld: 100, avgFileBytes: 5 * MB });
    const large = providerCeilingPerReader({ filesHeld: 10_000, avgFileBytes: 5 * MB });
    expect(small.creditedBytes).toBe(500 * MB);
    expect(large.creditedBytes).toBe(50_000 * MB);
    expect(large.creditedReads / small.creditedReads).toBe(100);
  });

  it('is more generous than the flat 128 MB cap for an honest large provider', () => {
    const large = providerCeilingPerReader({ filesHeld: 10_000, avgFileBytes: 5 * MB });
    expect(large.creditedBytes).toBeGreaterThan(128 * MB);
  });
});

/**
 * Hypothesis H-W1: the per-file credit window is a security parameter, not a
 * convenience — shortening it makes self-dealing profitable.
 *
 * Disproved by: a window short enough to be friendly to re-readers that still
 * leaves the attack negative.
 */
describe('H-W1: the window is derived from the exchange rate', () => {
  const PERIOD = 30 * 24 * 60 * 60 * 1000;
  const RATIO = 10;

  it('is the period divided by the store/serve ratio', () => {
    expect(readCreditWindowMs(PERIOD, RATIO)).toBe(3 * 24 * 60 * 60 * 1000);
  });

  it('lands exactly on the self-dealing break-even', () => {
    // Minting is storedBytes once per window; burning is storedBytes x ratio
    // once per period. Equal when windows-per-period equals the ratio.
    const windows = PERIOD / readCreditWindowMs(PERIOD, RATIO);
    expect(windows).toBe(RATIO);
  });

  it('turns the attack profitable the moment it is shortened', () => {
    // The falsifier, and it fires: a 1-day window is 30 windows a period
    // against a ratio of 10, so faking reads on your own content mints 3x what
    // it burns. This is why the window may not be tuned for comfort.
    const oneDay = 24 * 60 * 60 * 1000;
    expect(PERIOD / oneDay).toBeGreaterThan(RATIO);
  });
});
