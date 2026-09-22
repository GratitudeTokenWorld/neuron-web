import { describe, it, expect } from 'vitest';
import { cumulativeCredit, providerCeilingPerReader, DEFAULT_TAPER } from '../content/read-credit.js';
import { PER_READER_EPOCH_CAP_BYTES } from '../content/read-receipts.js';

/**
 * Hypothesis H-C1: the flat per-pair byte cap and the per-file taper can both
 * be enforced without the cap destroying the breadth the taper exists to
 * permit.
 *
 * Disproved by: an honest reader reading a large catalogue ONCE — the exact
 * behaviour the taper calls legitimate — losing most of its credit to the cap.
 */
const MB = 1024 ** 2, GB = 1024 ** 3;

describe('H-C1: does the flat cap still earn its place?', () => {
  it('DISPROVED it at 128 MB, and the fix is measured here', () => {
    // Lucian, 2026-09-22: "allow at least 1 read for every file that a provider
    // has per day ... so people can read everything and cache it". One reader,
    // one pass over a catalogue, nothing repeated.
    const pass = (files: number) => Math.min(files * MB, PER_READER_EPOCH_CAP_BYTES) / (files * MB);

    // An ordinary catalogue is now credited in FULL, where 128 MB clipped it.
    expect(pass(500)).toBe(1);
    expect(500 * MB / (128 * MB)).toBeGreaterThan(3);   // it used to lose 74%

    // A very large one is still clipped, and that is the honest residual: a
    // flat number cannot know how much content legitimately exists. 10 GB of
    // first reads keeps ~10%, against ~1.3% before.
    expect(pass(10_000)).toBeGreaterThan(0.10);
    expect(pass(10_000)).toBeLessThan(0.11);
  });

  it('while the taper alone already reduces wash depth to nothing', () => {
    // 10,000 re-reads of one file are worth barely more than two reads.
    const deep = cumulativeCredit(10_000, DEFAULT_TAPER);
    expect(deep).toBeLessThan(2.01);
    expect(deep).toBeGreaterThan(1.99);
  });

  it('and scales the honest ceiling with DISTINCT content held', () => {
    // The attacker's cost is content it must actually hold and survive sampled
    // custody challenges on — which is the bound that replaces the flat one.
    const small = providerCeilingPerReader({ filesHeld: 100, avgFileBytes: MB, policy: DEFAULT_TAPER });
    const large = providerCeilingPerReader({ filesHeld: 10_000, avgFileBytes: MB, policy: DEFAULT_TAPER });
    expect(large.creditedBytes / small.creditedBytes).toBe(100);
    expect(large.creditedBytes).toBeGreaterThan(19 * GB);
  });
});
