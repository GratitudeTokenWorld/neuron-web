/**
 * "Same human?" and enrollment quality — pure arithmetic on RAW descriptors.
 * Matching is a separate subsystem from liveness (ARCHITECTURE.md §10.6): it
 * must never see a quantized descriptor.
 */

/**
 * Euclidean distance below which two RAW descriptors are the same person —
 * enforced in `compareFaces` (recovery) and the relay's `findMatchingFace`
 * (Sybil); the two gates must agree. Measured 2026-08-15, enrol dim → recover
 * daylight 0.295 PASS, reverse 0.285 PASS: a lighting change costs a stable
 * ~0.29. Do not lower toward 0.29 — the margin is room for every other
 * lighting/pose/camera, and the face is the last factor once a PIN leaks.
 * ARCHITECTURE.md §10.6.
 */
export const MATCH_THRESHOLD = 0.45;
export const ENROLLMENT_SAMPLES = 3;
/**
 * Quantization bin size. ⚠ For KEY DERIVATION ONLY (`deriveFaceKey` /
 * `deriveFaceRawBits` / `hashDescriptor`), applied to the stored canonical from
 * the blob, so the bins reproduce exactly. NEVER quantize before a distance
 * comparison: 0.1 bins vs per-component RMS ~0.088 amplify distance
 * (raw 0.20 → 0.42, 0.35 → 0.55, 0.45 → 0.65), i.e. a ~0.21 raw gate.
 */
export const QUANT_BIN = 0.1;

/** Round each component to QUANT_BIN — for key derivation only, never before a comparison. */
export function quantizeDescriptor(descriptor: number[]): number[] {
  return descriptor.map((v) => Math.round(v / QUANT_BIN) * QUANT_BIN);
}

/**
 * "Same person?" on RAW descriptors. Passing quantized ones roughly halves the
 * effective threshold (see QUANT_BIN) — the cross-lighting recovery bug.
 */
export function compareFaces(a: number[], b: number[]): { distance: number; match: boolean } {
  let sum = 0;
  for (let i = 0; i < 128; i++) sum += (a[i] - b[i]) ** 2;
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
 * gate. Measured 2026-08-15, same face: dim + flashlight max 0.150 (luma 147),
 * daylight max 0.154 (luma 172) — so tightening would reject the good capture
 * first. Recoverability is decided by the cross-session distance (`matchOrLog`).
 * ARCHITECTURE.md §10.6.
 */
export const ENROLL_SPREAD_LIMIT = MATCH_THRESHOLD;
/** Logged, not enforced; nothing measured so far (~0.15) has reached it. */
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

/** Component-wise mean of 128-D descriptors: the enrolled canonical. */
export function averageDescriptors(descriptors: number[][]): number[] {
  const canonical = new Array(128).fill(0);
  for (const d of descriptors) {
    for (let i = 0; i < 128; i++) canonical[i] += d[i];
  }
  for (let i = 0; i < 128; i++) canonical[i] /= descriptors.length;
  return canonical;
}
