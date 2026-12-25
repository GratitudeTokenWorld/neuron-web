/**
 * "Same human?" and enrollment quality — pure arithmetic on RAW descriptors.
 * Matching is a separate subsystem from liveness (ARCHITECTURE.md §10.6): it
 * must never see a quantized descriptor.
 */

import { DESCRIPTOR_LENGTH, FACE_MODEL, unitLength } from './sface.js';

/**
 * Euclidean distance below which two RAW descriptors are the same person —
 * enforced in `compareFaces` (recovery) and the relay's `findMatchingFace`
 * (Sybil); the two gates must agree. PROVISIONAL (D0b.1): set on published photographs, three averaged against three,
 * through this code path — misses 0.03 % (press, other days) and 0.2 % (webcams), no stranger in 1.1 M press pairs;
 * one frame against three misses 2.7 % and 0.5 %. To be reset from our own webcam captures. ARCHITECTURE.md §10.6.
 */
export const MATCH_THRESHOLD = 0.9;
export const ENROLLMENT_SAMPLES = 3;
/**
 * Quantization bin size. ⚠ For KEY DERIVATION ONLY (`deriveFaceKey` /
 * `deriveFaceRawBits` / `hashDescriptor`), applied to the stored canonical from
 * the blob, so the bins reproduce exactly. NEVER quantize before a distance
 * comparison: 0.1 bins vs per-component RMS ~0.088 add noise to every distance.
 */
export const QUANT_BIN = 0.1;

/** Round each component to QUANT_BIN — for key derivation only, never before a comparison. */
export function quantizeDescriptor(descriptor: number[]): number[] {
  return descriptor.map((v) => Math.round(v / QUANT_BIN) * QUANT_BIN);
}

/**
 * "Same person?" on RAW descriptors, never quantized (see QUANT_BIN) — the cross-lighting recovery bug.
 */
export function compareFaces(a: number[], b: number[]): { distance: number; match: boolean } {
  let sum = 0;
  for (let i = 0; i < DESCRIPTOR_LENGTH; i++) sum += (a[i] - b[i]) ** 2;
  const distance = Math.sqrt(sum);
  return { distance, match: distance < MATCH_THRESHOLD };
}

/**
 * How much one sitting's enrollment samples disagree (pairwise `max`, `mean`).
 * Measures capture STABILITY, not fidelity (see ENROLL_SPREAD_LIMIT). No luma
 * floor is used: webcam auto-gain makes a dark room read bright.
 */
export function descriptorSpread(descriptors: number[][]): { mean: number; max: number } {
  let sum = 0, max = 0, pairs = 0;
  for (let i = 0; i < descriptors.length; i++) {
    for (let j = i + 1; j < descriptors.length; j++) {
      const d = compareFaces(descriptors[i], descriptors[j]).distance;
      sum += d; pairs++;
      if (d > max) max = d;
    }
  }
  return { mean: pairs ? sum / pairs : 0, max };
}

/**
 * Reject an enrollment whose own samples are as far apart as two different
 * people may be — a backstop against captures that cannot work, not a lighting
 * gate: spread did not separate dim from daylight captures (2026-08-15).
 * Recoverability is decided by the cross-session distance (`matchOrLog`).
 * ARCHITECTURE.md §10.6.
 */
export const ENROLL_SPREAD_LIMIT = MATCH_THRESHOLD;
/** Logged, not enforced. */
export const ENROLL_SPREAD_WARN = MATCH_THRESHOLD / 2;

/**
 * What `enrollFace` does with a spread: `reject` at or past the limit, `warn`
 * (logged only, until traces show where good and bad captures separate) in the
 * band below it, else `ok`. Luma is deliberately not an input (see above).
 */
export function classifySpread(max: number): 'reject' | 'warn' | 'ok' {
  if (max >= ENROLL_SPREAD_LIMIT) return 'reject';
  if (max >= ENROLL_SPREAD_WARN) return 'warn';
  return 'ok';
}

/**
 * The mean of several descriptors, scaled back to length 1: the enrolled canonical. Unscaled, a mean is shorter the more
 * its samples disagree, which pulls it towards everyone and loosens the gate.
 */
export function averageDescriptors(descriptors: number[][]): number[] {
  const sum = new Array<number>(DESCRIPTOR_LENGTH).fill(0);
  for (const d of descriptors) {
    for (let i = 0; i < DESCRIPTOR_LENGTH; i++) sum[i]! += d[i]!;
  }
  return unitLength(sum);
}

/** The canonical as it goes into a key blob (before encryption), named after the model that made it. */
export function writeCanonical(descriptor: number[]): string {
  return JSON.stringify({ model: FACE_MODEL, descriptor });
}

/**
 * The reverse, or null when malformed. Keys derive from a stored canonical of ANY model (exact bytes, no comparison);
 * only comparing it with a live face needs the same model.
 */
export function readCanonical(json: string): { model: string; descriptor: number[] } | null {
  try {
    const v = JSON.parse(json) as { model?: unknown; descriptor?: unknown } | null;
    if (!v || typeof v.model !== 'string' || !Array.isArray(v.descriptor) || !v.descriptor.length || !v.descriptor.every(Number.isFinite)) return null;
    return { model: v.model, descriptor: v.descriptor as number[] };
  } catch { return null; }
}
