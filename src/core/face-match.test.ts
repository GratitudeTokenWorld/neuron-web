import { describe, it, expect } from 'vitest';

import {
  compareFaces, quantizeDescriptor, descriptorSpread, readCanonical,
  MATCH_THRESHOLD, ENROLL_SPREAD_LIMIT, ENROLL_SPREAD_WARN,
} from './face/matching.js';

/**
 * The gap these tests close: every existing face test compares a descriptor
 * either to ITSELF (distance 0) or to an obviously different one (distance ~1).
 * Real recovery lives in neither case — it is the same person re-scanned hours
 * later in different light, which lands just under the threshold. Nothing covered
 * that band, so a comparison that was roughly twice as strict as intended
 * shipped and made dim-room accounts unrecoverable in daylight.
 */

/** Deterministic PRNG so a failure is reproducible rather than "sometimes". */
function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const gauss = (rnd: () => number) => {
  let u = 0, v = 0, s = 0;
  do { u = rnd() * 2 - 1; v = rnd() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
  return u * Math.sqrt(-2 * Math.log(s) / s);
};

/** The face model's output is scaled to length 1 (face/sface.ts); model that exactly. */
function descriptor(seed: number): number[] {
  const rnd = mulberry32(seed);
  const v = Array.from({ length: 128 }, () => gauss(rnd));
  const n = Math.hypot(...v);
  return v.map(x => x / n);
}

/** The same face re-scanned: `base` displaced by ~`target` and renormalised. */
function rescan(base: number[], seed: number, target: number): number[] {
  const rnd = mulberry32(seed);
  const n = Array.from({ length: 128 }, () => gauss(rnd));
  const nn = Math.hypot(...n);
  const v = base.map((x, i) => x + (n[i] / nn) * target);
  const vn = Math.hypot(...v);
  return v.map(x => x / vn);
}

describe('compareFaces — the band real recovery lives in', () => {
  it('accepts the same face re-scanned under different lighting', () => {
    const enrolled = descriptor(1);
    // Inside what the relay's Sybil check treats as "the same human". Recovery must agree with that, or the
    // network refuses a second account for a face it will not let its owner recover with.
    for (const target of [0.35, 0.6, 0.9]) {
      const live = rescan(enrolled, 7, target);
      const { distance, match } = compareFaces(enrolled, live);
      expect(distance).toBeLessThan(MATCH_THRESHOLD);
      expect(match).toBe(true);
    }
  });

  it('rejects a different person', () => {
    const { distance, match } = compareFaces(descriptor(1), descriptor(2));
    expect(distance).toBeGreaterThan(MATCH_THRESHOLD);
    expect(match).toBe(false);
  });

  it('REGRESSION: quantizing before comparing turns an owner near the threshold into a stranger', () => {
    // The shipped bug, pinned so it cannot come back. Rounding to 0.1 bins is a
    // large fraction of a unit-norm descriptor's per-component RMS (~0.088).
    // Every one of these pairs passes the raw test; quantized, none does.
    const enrolled = descriptor(3);
    for (const target of [1.2, 1.25, 1.3]) {
      const live = rescan(enrolled, 11, target);
      expect(compareFaces(enrolled, live).match).toBe(true);

      const quantized = compareFaces(quantizeDescriptor(enrolled), quantizeDescriptor(live));
      expect(quantized.distance).toBeGreaterThan(compareFaces(enrolled, live).distance);
      expect(quantized.match).toBe(false);
    }
  });
});

describe('descriptorSpread — enrollment capture quality', () => {
  it('is ~0 for identical samples and grows with disagreement', () => {
    const base = descriptor(8);
    expect(descriptorSpread([base, base, base]).max).toBeCloseTo(0, 6);

    const clean = [base, rescan(base, 21, 0.08), rescan(base, 22, 0.09)];
    expect(descriptorSpread(clean).max).toBeLessThan(ENROLL_SPREAD_WARN);
  });

  it('flags a sitting whose own samples are as far apart as two people', () => {
    const base = descriptor(9);
    // A dark/blurry capture: three shots of ONE face, seconds apart, landing
    // further from each other than the match threshold. Whatever their mean
    // encodes, its owner cannot reproduce it later — so enrollFace refuses it
    // rather than minting an account that is unrecoverable by construction.
    const noisy = [base, rescan(base, 31, 1.2), rescan(base, 32, 1.4)];
    expect(descriptorSpread(noisy).max).toBeGreaterThanOrEqual(ENROLL_SPREAD_LIMIT);
  });
});
