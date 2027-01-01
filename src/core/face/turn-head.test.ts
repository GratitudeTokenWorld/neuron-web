import { describe, expect, it } from 'vitest';
import { ChallengeDetector } from './challenges';
import { TURN_IN_PLACE } from './cues';
import { metricsOf, type FaceMetrics, type Point } from './landmarks';

/**
 * A head seen by a camera: `deg` turned about the neck, `slide` cm to the side, its eyes `frac` of the picture apart
 * when facing it. Adult sizes in cm in front of the neck's axis (ASSUMED average head), 50 cm away. Geometry, not real faces.
 */
function head(deg: number, slide = 0, frac = 0.32): FaceMetrics {
  const EYE_X = 4.75, EYE_Z = 8, NOSE_Z = 12, JAW_X = 7, JAW_Z = 1, FAR = 50, a = (deg * Math.PI) / 180;
  const f = (frac * 480 * (FAR - EYE_Z)) / (2 * EYE_X);
  const see = (x: number, y: number, z: number): Point => {
    const X = x * Math.cos(a) + z * Math.sin(a) + slide, Z = z * Math.cos(a) - x * Math.sin(a);
    return { x: 320 + (f * X) / (FAR - Z), y: 240 + (f * y) / (FAR - Z) };
  };
  const pts: Point[] = Array.from({ length: 68 }, () => see(0, 5, 9));
  Object.assign(pts, { 0: see(-JAW_X, 0, JAW_Z), 16: see(JAW_X, 0, JAW_Z), 30: see(0, 4, NOSE_Z), 36: see(-EYE_X, 0, EYE_Z), 45: see(EYE_X, 0, EYE_Z) });
  return metricsOf(pts, { videoWidth: 640, videoHeight: 480 });
}
/** Facing the camera for a second, then moving over half a second and staying there. */
function turnRun(fps: number, frac: number, deg: number, slide = 0, from = 0): { passed: boolean; label: string } {
  const det = new ChallengeDetector('look-left', { ...head(0, 0, frac), earSd: 0.009 });
  let label = '';
  for (let t = 0; t < 12_000; t += 1000 / fps) {
    const k = Math.max(0, Math.min(1, (t - 1000) / 500));
    const s = det.step(head(deg * k, from + slide * k, frac), 100_000 + Math.round(t));
    label = s.cue.label;
    if (s.kind === 'pass') return { passed: true, label };
  }
  return { passed: false, label };
}

describe('a head turn on a 3D head, at the sizes setup ends with', () => {
  it('an honest turn passes: small and large, near and far, from a slightly shifted seat', () => {
    for (const fps of [3, 5, 16]) for (const frac of [0.25, 0.30, 0.34, 0.375]) for (const deg of [25, 35, 45, 55]) for (const from of [0, 2, -2]) {
      expect(turnRun(fps, frac, deg, 0, from).passed, `${fps} fps, size ${frac}, ${deg} deg, seat ${from} cm`).toBe(true);
      expect(turnRun(fps, frac, -deg, 0, from).passed, `${fps} fps, size ${frac}, -${deg} deg, seat ${from} cm`).toBe(true);
    }
  });
  it('a slide never passes, however far, nor one with a 4 degree turn', () => {
    for (const frac of [0.2, 0.28, 0.375]) for (let slide = -14; slide <= 14; slide++) for (const deg of [0, 4]) {
      expect(turnRun(16, frac, Math.sign(slide || 1) * deg, slide).passed, `size ${frac}, ${slide} cm, ${deg} deg`).toBe(false);
    }
    expect(turnRun(16, 0.32, 0, 10).label).toBe(TURN_IN_PLACE);
    expect(turnRun(16, 0.32, 25, -12).passed, 'the body moving against the turn').toBe(false);
  });
});
