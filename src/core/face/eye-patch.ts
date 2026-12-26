/**
 * Did the picture around the eyes change when the eyes closed? Landmarks alone cannot say: behind dark lenses the
 * landmark model guesses where the lids are. Each person is compared with THEMSELVES, never with other people, so
 * no look of a face is judged. MEASUREMENT ONLY (D0b.8): logged by the judge, no gate reads it.
 *
 * Loaded by relay/judge/detect-worker.ts under plain Node type stripping: erasable syntax only, no imports.
 */

type P = { x: number; y: number };

/** Samples across and down one eye's patch. */
export const EYE_W = 20;
export const EYE_H = 12;
const EYE = EYE_W * EYE_H;
/** The patch spans the eye's corners plus a margin; its height is a share of that width, so lids and lashes are inside. */
const WIDER = 1.3;
const HEIGHT = 0.6;

/** Both eyes' brightness over the skin beside the nose: right eye (36–39) first, then left (42–45), row by row. */
export type EyePatch = Float32Array;

/** null when a patch would leave the picture. Corners only (36/39, 42/45): the lid points are the ones that are guessed. */
export function sampleEyes(img: ArrayLike<number>, width: number, height: number, channels: 3 | 4, pts: readonly P[]): EyePatch | null {
  const luma = (x: number, y: number): number => {
    const xi = Math.round(x), yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= width || yi >= height) return NaN;
    const o = (yi * width + xi) * channels;
    return 0.2126 * img[o]! + 0.7152 * img[o + 1]! + 0.0722 * img[o + 2]!;
  };
  // Below any lens, and lit like the eyes: dividing by it removes most of a change in exposure.
  let skin = 0, n = 0;
  for (const i of [30, 31, 33, 35]) for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++, n++) skin += luma(pts[i]!.x + dx, pts[i]!.y + dy);
  skin = Math.max(1, skin / n);
  const out = new Float32Array(2 * EYE);
  for (const [e, a, b] of [[0, pts[36]!, pts[39]!], [1, pts[42]!, pts[45]!]] as const) {
    const ux = (b.x - a.x) * WIDER, uy = (b.y - a.y) * WIDER;
    const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    for (let r = 0; r < EYE_H; r++) for (let c = 0; c < EYE_W; c++) {
      let sum = 0;
      // 2 × 2 points per sample: an eye is about 40 px wide, so single points would alias.
      for (const sr of [0.25, 0.75]) for (const sc of [0.25, 0.75]) {
        const u = (c + sc) / EYE_W - 0.5, v = ((r + sr) / EYE_H - 0.5) * HEIGHT;
        sum += luma(cx + u * ux - v * uy, cy + u * uy + v * ux);
      }
      out[e * EYE + r * EYE_W + c] = sum / 4 / skin;
    }
  }
  return Number.isFinite(skin) && out.every(Number.isFinite) ? out : null;
}

export interface EyeChange {
  /** Per eye [right, left]: how far the closed-eye frames are from this person's usual open eye. */
  closed: [number, number];
  /** Per eye: how far their ordinary open-eye frames are from it — movement, noise, reflections. */
  open: [number, number];
  /** Per eye: brightness of the open eye area over the skin beside the nose. Dark lenses are low; so is a shadow. */
  level: [number, number];
  frames: [number, number];
}

const MIN_OPEN = 4;
const MIN_CLOSED = 2;

const median = (xs: number[]): number => {
  const s = xs.sort((a, b) => a - b);
  return s[s.length >> 1]!;
};

/** Mean difference of one eye from `ref`, at the best of nine one-sample shifts: a landmark's jitter is not a closed eye. */
function difference(p: EyePatch, ref: EyePatch, eye: 0 | 1): number {
  let best = Infinity;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    let sum = 0;
    for (let r = 1; r < EYE_H - 1; r++) for (let c = 1; c < EYE_W - 1; c++) {
      sum += Math.abs(p[eye * EYE + (r + dy) * EYE_W + c + dx]! - ref[eye * EYE + r * EYE_W + c]!);
    }
    best = Math.min(best, sum / ((EYE_H - 2) * (EYE_W - 2)));
  }
  return best;
}

/** null with too few frames to say anything. */
export function eyeChange(open: readonly EyePatch[], closed: readonly EyePatch[]): EyeChange | null {
  if (open.length < MIN_OPEN || closed.length < MIN_CLOSED) return null;
  // Median per sample: a blink or a hand in some open frames does not move it.
  const usual = Float32Array.from({ length: 2 * EYE }, (_, i) => median(open.map(p => p[i]!)));
  const both = (f: (eye: 0 | 1) => number): [number, number] => [f(0), f(1)];
  return {
    closed: both(e => median(closed.map(p => difference(p, usual, e)))),
    open: both(e => median(open.map(p => difference(p, usual, e)))),
    level: both(e => usual.subarray(e * EYE, (e + 1) * EYE).reduce((a, b) => a + b, 0) / EYE),
    frames: [open.length, closed.length],
  };
}

/** For the log: `eyes=closed R/L open R/L level R/L n=open+closed`. Six averages; no picture can be rebuilt from them. */
export function eyeChangeText(c: EyeChange | null): string {
  if (!c) return 'none';
  const two = (x: [number, number]) => x.map(v => v.toFixed(3)).join('/');
  return `closed:${two(c.closed)} open:${two(c.open)} level:${two(c.level)} n=${c.frames.join('+')}`;
}
