// Shared synthetic measurements for the face/ tests. Not a test file itself
// (vitest only collects *.test.ts).
import type { FaceMetrics, NeutralBaseline, Point } from './landmarks';
import type { ChallengeDetector, ChallengeStep } from './challenges';

/** Deterministic PRNG so a failure is reproducible rather than "sometimes". */
export function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A plausible relaxed face, in the ranges the traces quoted beside each threshold. */
export const NEUTRAL: NeutralBaseline = {
  ear: 0.31, lift: 0.0, width: 0.55, open: 0.10,
  yaw: 0.55, skew: 0.0, centreX: 0.50, brow: 0.28,
  frac: 0.30, shape: 0.62, earSd: 0.009,
};

export const at = (over: Partial<FaceMetrics> = {}): FaceMetrics => ({ ...NEUTRAL, ...over });

export interface Run {
  passed: boolean;
  passAt: number;
  peakRatio: number;
  steps: { t: number; s: ChallengeStep }[];
}

/**
 * Feed a detector frames at `fps` for `durationMs` (12 s, the shipped timeout,
 * by default), measurements from `frame(elapsedMs)`. Integer ms timestamps,
 * as Date.now() gives.
 */
export function drive(
  det: ChallengeDetector, fps: number, frame: (elapsed: number) => FaceMetrics,
  durationMs = 12000, t0 = 100_000,
): Run {
  const period = 1000 / fps;
  const steps: Run['steps'] = [];
  for (let k = 0; k * period < durationMs; k++) {
    const elapsed = Math.round(k * period);
    const t = t0 + elapsed;
    const s = det.step(frame(elapsed), t);
    steps.push({ t: elapsed, s });
    if (s.kind === 'pass') return { passed: true, passAt: elapsed, peakRatio: s.peakRatio, steps };
  }
  return { passed: false, passAt: -1, peakRatio: 0, steps };
}

/**
 * A 68-point face-api-shaped landmark set, frontal, on a 640x480 feed. Only the
 * points the measurements read are placed meaningfully; the rest sit at the
 * centre. `eyeOpen` scales lid separation, `noseDx` shifts the nose (yaw).
 */
export function syntheticLandmarks(opts: { eyeOpen?: number; noseDx?: number; mouthOpen?: number; dx?: number; tiltDy?: number } = {}): Point[] {
  const { eyeOpen = 1, noseDx = 0, mouthOpen = 0, dx = 0, tiltDy = 0 } = opts;
  const cx = 320 + dx, cy = 240;
  const pts: Point[] = Array.from({ length: 68 }, () => ({ x: cx, y: cy }));
  pts[0] = { x: cx - 100, y: cy };          // jaw edges
  pts[16] = { x: cx + 100, y: cy };
  pts[30] = { x: cx + noseDx, y: cy + 10 }; // nose tip
  // Eyes: 36-41 (subject's right, lower x), 42-47. EAR ≈ 2h / (2w) with h = lid gap.
  const eye = (base: number, x0: number, yShift: number) => {
    const h = 9 * eyeOpen;
    pts[base + 0] = { x: x0, y: cy - 40 + yShift };
    pts[base + 1] = { x: x0 + 10, y: cy - 40 - h / 2 + yShift };
    pts[base + 2] = { x: x0 + 20, y: cy - 40 - h / 2 + yShift };
    pts[base + 3] = { x: x0 + 30, y: cy - 40 + yShift };
    pts[base + 4] = { x: x0 + 20, y: cy - 40 + h / 2 + yShift };
    pts[base + 5] = { x: x0 + 10, y: cy - 40 + h / 2 + yShift };
  };
  eye(36, cx - 60, 0);
  eye(42, cx + 30, tiltDy);
  // 36 = right outer corner, 45 = left outer corner (eye(42) puts its outer corner at base+3).
  pts[19] = { x: cx - 45, y: cy - 65 };     // brows
  pts[24] = { x: cx + 45, y: cy - 65 };
  pts[48] = { x: cx - 30, y: cy + 50 };     // mouth corners
  pts[54] = { x: cx + 30, y: cy + 50 };
  pts[51] = { x: cx, y: cy + 45 - mouthOpen / 2 };
  pts[57] = { x: cx, y: cy + 55 + mouthOpen / 2 };
  return pts;
}
