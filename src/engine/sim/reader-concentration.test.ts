import { describe, it, expect } from 'vitest';
import {
  concentration, providersNeededForNoClipping, derivedCeiling,
  HEAVY_READER_MONTHLY_BYTES,
} from './reader-concentration.js';

/**
 * The flat per-pair ceiling, as it stood before removal. Kept as a LITERAL so
 * this file goes on measuring the thing that justified removing it — importing
 * the live constant would make the evidence move with the code it indicts.
 */
const FORMER_FLAT_CAP = 1024 * 1024 * 1024;
import { maxCreditPerFile, DEFAULT_TAPER } from '../content/read-credit.js';

/**
 * Hypothesis H-C2: a flat per-pair ceiling of 1 GB is invisible to honest
 * traffic, because a heavy reader's month spreads across many providers.
 *
 * Disproved by: a plausible provider-selection skew under which a heavy reader
 * still concentrates enough traffic on one provider to clip it.
 *
 * This is the question the earlier cap measurements did not ask — they looked
 * at one pair in isolation, which cannot see concentration at all.
 */

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

describe('H-C2: why the flat per-pair ceiling was removed', () => {
  it('first, the scope: the ceiling is per PAIR, so nothing limits a reader overall', () => {
    // Lucian's objection, answered directly. 300 GB a month spread over 500
    // providers is 600 MB per pair — every byte credited, nothing clipped.
    const r = concentration({
      monthlyBytes: HEAVY_READER_MONTHLY_BYTES,
      providers: 500, skew: 0, ceilingBytes: FORMER_FLAT_CAP,
    });
    expect(r.readBytes / GB).toBe(300);
    expect(r.clippedProviders).toBe(0);
    expect(r.lostFraction).toBeCloseTo(0, 10);
  });

  it('DISPROVED once traffic is skewed the way real selection is', () => {
    // Providers are not equal: one holding a big catalogue is chosen more
    // often, because it holds more of what anyone wants. At a classic Zipf the
    // top provider takes a large share of the month and is clipped hard.
    const r = concentration({
      monthlyBytes: HEAVY_READER_MONTHLY_BYTES,
      providers: 500, skew: 1, ceilingBytes: FORMER_FLAT_CAP,
    });
    expect(r.biggestPairBytes).toBeGreaterThan(40 * GB);   // legitimately served
    expect(r.clippedProviders).toBeGreaterThan(5);
    expect(r.lostFraction).toBeGreaterThan(0.49);          // ~half of honest service unpaid
  });

  it('and it is the BIGGEST honest providers that lose', () => {
    // The part that makes a flat ceiling the wrong shape rather than merely
    // the wrong number: it is regressive. The provider that served most is
    // the one paid least relative to its work.
    const r = concentration({
      monthlyBytes: HEAVY_READER_MONTHLY_BYTES,
      providers: 500, skew: 1, ceilingBytes: FORMER_FLAT_CAP,
    });
    const topShare = r.biggestPairBytes / r.readBytes;
    const topPaid = FORMER_FLAT_CAP / r.biggestPairBytes;
    expect(topShare).toBeGreaterThan(0.1);                 // served >10% of the month
    expect(topPaid).toBeLessThan(0.03);                    // paid <3% of what it served
  });

  it('exposes the topology assumption hidden in the constant', () => {
    // A flat ceiling of C silently asserts that every reader's month is spread
    // over at least monthlyBytes / C providers. Written down, that assumption
    // is obviously not something a constant should be making.
    expect(providersNeededForNoClipping(HEAVY_READER_MONTHLY_BYTES, FORMER_FLAT_CAP))
      .toBe(300);
  });
});

describe('what a derived ceiling would do instead', () => {
  it('never clips a big honest provider, because it grows with the catalogue', () => {
    // The provider serving 45 GB to one reader is the one with a large
    // catalogue. Derived from what it demonstrably holds, its ceiling is far
    // above what it served — so honest service is paid in full.
    const perFile = maxCreditPerFile(DEFAULT_TAPER);        // 2.0 under geometric(0.5)
    const ceiling = derivedCeiling({ filesHeld: 50_000, avgFileBytes: 4 * MB, maxCreditPerFile: perFile });
    expect(ceiling / GB).toBeGreaterThan(380);
    expect(ceiling).toBeGreaterThan(45 * GB);
  });

  it('still bounds a fabricator, because the input costs real storage', () => {
    // A liar cannot inflate `filesHeld` without holding the content and
    // surviving sampled custody challenges. A provider claiming 10 files gets
    // a ceiling of 80 MB, however many receipts it produces.
    const perFile = maxCreditPerFile(DEFAULT_TAPER);
    const tiny = derivedCeiling({ filesHeld: 10, avgFileBytes: 4 * MB, maxCreditPerFile: perFile });
    expect(tiny / MB).toBe(80);
    expect(tiny).toBeLessThan(FORMER_FLAT_CAP);
  });

  it('scales with content held, which is the property a flat number lacks', () => {
    const perFile = maxCreditPerFile(DEFAULT_TAPER);
    const small = derivedCeiling({ filesHeld: 100, avgFileBytes: 4 * MB, maxCreditPerFile: perFile });
    const large = derivedCeiling({ filesHeld: 100_000, avgFileBytes: 4 * MB, maxCreditPerFile: perFile });
    expect(large / small).toBe(1000);
  });
});
