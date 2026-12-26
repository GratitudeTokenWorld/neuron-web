import { describe, it, expect } from 'vitest';
import {
  NeutralCalibrator, framingIssue, sweepLeg, neutralFrom, openEyeJitter, yawStable,
  FRAMES, MIN_FACE_FRAC, MAX_FACE_FRAC, START_MAX_FRAC, LEG_SIZE_RATIO, SHAPE_DELTA, FLAT_SIZE_MIN,
  DETECT_MAX_FRAC, TOO_CLOSE_MEMORY_FRAMES, EDGE_ROOM_MIN,
  MAX_ROLL_DEG, STABLE_YAW_RANGE,
} from './calibration';
import type { FaceMetrics } from './landmarks';
import { FLAT_IMAGE, ONE_FACE } from './cues';
import { ChallengeDetector } from './challenges';
import { at, mulberry32 } from './fixtures.test-util';

/**
 * Setup: framing gate, the depth sweep (the one check a flat screen cannot
 * pass) and the neutral baseline. A real head's eye-span/jaw ratio RISES on
 * approach (eyes are nearer the lens); a print's does not. Modelled as
 * shape ∝ frac^K for a head and shape = const for a photo.
 */

const F0 = 0.25;            // a good starting distance: inside [MIN_FACE_FRAC, MAX_FACE_FRAC]
const SHAPE0 = 0.62;
const K_HEAD = 0.15;        // DERIVED: 1.25^0.15 − 1 ≈ 0.034 > SHAPE_DELTA (0.022) per leg

const head = (frac: number): FaceMetrics => at({ frac, shape: SHAPE0 * (frac / F0) ** K_HEAD });
const photo = (frac: number): FaceMetrics => at({ frac, shape: SHAPE0 });

/** Frac along the three legs: in to 1.3×, back to 1×, in to 1.3×, at `perLeg` frames each. */
function sweepPath(perLeg = 10): number[] {
  const out: number[] = [];
  const lerp = (a: number, b: number) => { for (let i = 1; i <= perLeg; i++) out.push(a + (b - a) * (i / perLeg)); };
  lerp(F0, F0 * 1.3); lerp(F0 * 1.3, F0); lerp(F0, F0 * 1.3);
  return out;
}

type Kinds = string[];
function runCalibration(frames: FaceMetrics[]): { kinds: Kinds; cal: NeutralCalibrator; last: ReturnType<NeutralCalibrator['frame']> | null } {
  const cal = new NeutralCalibrator();
  const kinds: Kinds = [];
  let last = null;
  for (const m of frames) {
    last = cal.frame(m, 0);
    kinds.push(last.kind);
    if (last.kind !== 'continue') break;
  }
  return { kinds, cal, last };
}

describe('framing gate', () => {
  it('names the first problem in a fixed order, null when framed', () => {
    expect(framingIssue(at({ frac: MIN_FACE_FRAC - 0.01 }), 0)).toBe('Move closer');
    expect(framingIssue(at({ frac: MAX_FACE_FRAC + 0.01 }), 0)).toBe('Move back');
    expect(framingIssue(at({ frac: F0, centreX: 0.2 }), 0)).toBe('Centre your face');
    expect(framingIssue(at({ frac: F0 }), MAX_ROLL_DEG + 1)).toBe('Hold your head level');
    expect(framingIssue(at({ frac: F0, yaw: 0.75 }), 0)).toBe('Look straight at the camera');
    expect(framingIssue(at({ frac: F0, skew: 0.2 }), 0)).toBe('Look straight at the camera');
    expect(framingIssue(at({ frac: F0 }), 0)).toBeNull();
  });

  it('the face-size band is the traced 0.15 / 0.32 converted to the square short side', () => {
    expect(MIN_FACE_FRAC).toBeCloseTo(0.15 * 4 / 3, 12);
    expect(MAX_FACE_FRAC).toBeCloseTo(0.32 * 4 / 3, 12);
  });
});

describe('a blink during the baseline (2026-12-26: closing the eyes became impossible)', () => {
  const ears = [0.301, 0.297, 0.304, 0.299, 0.302, 0.296, 0.303, 0.300];
  const blinked = (depth: number, frames = 1) => ears.map((e, i) => (i >= 3 && i < 3 + frames ? e - depth : e));

  it.each([[0.03, 1], [0.06, 1], [0.1, 1], [0.1, 2]])('%f deep over %i frame(s) is left out of the jitter', (depth, frames) => {
    expect(openEyeJitter(blinked(depth, frames))).toBeLessThan(0.0035);
  });

  it('ordinary noise is measured whole, so open eyes in a noisy picture do not pass more easily', () => {
    const rnd = mulberry32(5);
    const sd = (v: number[]) => { const m = v.reduce((a, b) => a + b, 0) / v.length; return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length); };
    let trimmed = 0;
    for (let n = 0; n < 2000; n++) {
      const v = Array.from({ length: FRAMES }, () => 0.3 + 0.012 * Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd()));
      if (Math.abs(openEyeJitter(v) - sd(v)) > 1e-12) trimmed++;
    }
    expect(trimmed / 2000).toBeLessThan(0.1);
  });

  it('after it, a real closure held passes and open eyes do not, at 3 pictures a second', () => {
    const run = (drop: number) => {
      const det = new ChallengeDetector('close-eyes', neutralFrom(blinked(0.08).map(ear => at({ ear }))));
      for (let i = 0; i < 45; i++) if (det.step(at({ ear: ears[i % 8]! - (i > 5 ? drop : 0) }), 1000 + i * 333).kind === 'pass') return true;
      return false;
    };
    expect(run(0.035)).toBe(true);
    expect(run(0)).toBe(false);
  });
});

describe('depth sweep leg', () => {
  it('a real head confirms a 1.25× approach; a photo does not', () => {
    const f = F0 * LEG_SIZE_RATIO * 1.01;
    expect(sweepLeg(true, head(f), F0, SHAPE0).confirmed).toBe(true);
    expect(sweepLeg(true, photo(f), F0, SHAPE0).confirmed).toBe(false);
  });

  it('a photo moved FLAT_SIZE_MIN× the required change is declared flat; a head never is', () => {
    const f = F0 * (1 + (LEG_SIZE_RATIO - 1) * FLAT_SIZE_MIN);
    expect(sweepLeg(true, photo(f), F0, SHAPE0).flat).toBe(true);
    expect(sweepLeg(true, head(f), F0, SHAPE0).flat).toBe(false);
    // Just short of the flat line: not yet flat (a false flat locks a real person out).
    expect(sweepLeg(true, photo(f * 0.99), F0, SHAPE0).flat).toBe(false);
  });

  it('a receding leg needs the shape to FALL', () => {
    const f = F0 / (LEG_SIZE_RATIO * 1.01);
    expect(sweepLeg(false, head(f), F0, SHAPE0).confirmed).toBe(true);
    // Shape rising while receding is the wrong perspective response.
    expect(sweepLeg(false, at({ frac: f, shape: SHAPE0 * 1.05 }), F0, SHAPE0).confirmed).toBe(false);
  });

  it('bar vs test: the leg bar never reads 100 unless the leg confirmed (random property)', () => {
    const rnd = mulberry32(42);
    let full = 0;
    for (let i = 0; i < 5000; i++) {
      const goIn = rnd() < 0.5;
      const frac = F0 * (0.5 + rnd() * 1.5);
      const shape = SHAPE0 * (1 + (rnd() - 0.5) * 4 * SHAPE_DELTA);
      const s = sweepLeg(goIn, { frac, shape }, F0, SHAPE0);
      expect(s.pct).toBeLessThanOrEqual(99);
      expect(s.pct).toBeGreaterThanOrEqual(0);
      // The bar is min(size, shape): if it would be full, both terms are met.
      if (Math.min(s.sizeProgress, Math.max(s.shapeProgress, 0)) >= 1) { full++; expect(s.confirmed).toBe(true); }
    }
    expect(full).toBeGreaterThan(0);
  });
});

describe('the whole setup, frame by frame', () => {
  const framed = Array.from({ length: FRAMES }, () => head(F0));
  const baseline = Array.from({ length: FRAMES }, () => head(F0 * 1.3));

  it('a real head: frame → 3 legs → baseline → done, and the neutral is the baseline median', () => {
    const { kinds, cal, last } = runCalibration([...framed, ...sweepPath().map(head), ...baseline]);
    expect(last!.kind).toBe('done');
    expect(cal.leg).toBe(3);
    expect(kinds.filter(k => k === 'done').length).toBe(1);
    const res = cal.finish();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.neutral.frac).toBeCloseTo(F0 * 1.3, 9);
      expect(res.neutral.earSd).toBe(0);
    }
  });

  it('a flat photo walked through the same sweep fails "flat"', () => {
    // A photo cannot confirm leg 1, so it keeps approaching until it reads flat.
    const approach = Array.from({ length: 40 }, (_, i) => photo(F0 * (1 + i * 0.03)));
    const { last, cal } = runCalibration([...framed.map(m => photo(m.frac)), ...approach]);
    const step = last!;
    expect(step.kind).toBe('fail');
    if (step.kind === 'fail') {
      expect(step.reason).toBe('flat');
      expect(step.cue!.label).toBe(FLAT_IMAGE);
    }
    expect(cal.leg).toBe(0);
  });

  it('a still photo held in place never leaves the sweep', () => {
    const still = Array.from({ length: 500 }, () => photo(F0));
    const { kinds, cal } = runCalibration([...framed.map(m => photo(m.frac)), ...still]);
    expect(kinds.every(k => k === 'continue')).toBe(true);
    expect(cal.phase).toBe('sweep');
    expect(cal.finish().ok).toBe(false);
  });

  it('starting too close to move closer is told to move back first', () => {
    // The first leg needs ×LEG_SIZE_RATIO: from here it would end past the traced maximum.
    const close = START_MAX_FRAC * 1.05;
    expect(close).toBeLessThan(MAX_FACE_FRAC);   // inside the old gate, so this is new
    const cal = new NeutralCalibrator();
    for (let i = 0; i < FRAMES * 2; i++) {
      const step = cal.frame(head(close), 0);
      expect(step.kind === 'continue' && step.cue?.label).toBe('Move back');
    }
    expect(cal.phase).toBe('frame');
    // Once back inside, the sweep starts — and its first leg ends inside the measured detector range.
    for (let i = 0; i < FRAMES; i++) cal.frame(head(START_MAX_FRAC), 0);
    expect(cal.phase).toBe('sweep');
    expect(START_MAX_FRAC * LEG_SIZE_RATIO).toBeLessThan(DETECT_MAX_FRAC);
    expect(DETECT_MAX_FRAC).toBeLessThanOrEqual(MAX_FACE_FRAC);
  });

  // Lucian, first real-camera T1: a face already filling the oval was told "closer" and left the frame.
  it('a face filling the oval at the start is told to move back, never closer', () => {
    // DERIVED: oval width 88/150 of the square × eye-span/jaw 0.597 (MEASURED median, 18 faces) ⇒ frac ≈ 0.35.
    const oval = (88 / 150) * 0.597;
    expect(oval).toBeGreaterThan(START_MAX_FRAC);
    const cal = new NeutralCalibrator();
    for (let i = 0; i < FRAMES * 2; i++) {
      const step = cal.frame(head(oval), 0);
      expect(step.kind === 'continue' && step.cue?.label).toBe('Move back');
    }
    expect(cal.phase).toBe('frame');
  });

  it('a face touching the frame edge before the sweep is told to move back; the sweep does not start', () => {
    const cal = new NeutralCalibrator();
    for (let i = 0; i < FRAMES * 2; i++) {
      const step = cal.frame({ ...head(F0), room: EDGE_ROOM_MIN - 0.05 }, 0);
      expect(step.kind === 'continue' && step.cue?.label).toBe('Move back');
    }
    expect(cal.phase).toBe('frame');
    for (let i = 0; i < FRAMES; i++) cal.frame({ ...head(F0), room: EDGE_ROOM_MIN + 0.05 }, 0);
    expect(cal.phase).toBe('sweep');
  });

  it('a too-close face that drops out of detection reads "Move back", for a while, then "no face" again', () => {
    const cal = new NeutralCalibrator();
    cal.frame(head(DETECT_MAX_FRAC + 0.05), 0);
    for (let i = 0; i < TOO_CLOSE_MEMORY_FRAMES; i++) expect(cal.noFace()?.label).toBe('Move back');
    expect(cal.noFace()).toBeNull();
    // A face of ordinary size that is lost is just lost.
    cal.frame(head(F0), 0);
    expect(cal.noFace()).toBeNull();
  });

  it('in a "closer" leg past the detector range: "Move back", the leg unchanged, and it still needs the full approach', () => {
    const { cal } = runCalibration(Array.from({ length: FRAMES }, () => head(F0)));
    expect(cal.phase).toBe('sweep');
    // Big, with too little perspective change yet to confirm (and too much to read as flat).
    const cue = cal.frame(at({ frac: DETECT_MAX_FRAC + 0.02, shape: SHAPE0 * (1 + SHAPE_DELTA / 2) }), 0);
    expect(cue.kind === 'continue' && cue.cue?.label).toBe('Move back');
    expect(cal.leg).toBe(0);
    // Back off and approach as a real head: confirmed only by the size AND shape change from the SAME reference.
    cal.frame(head(F0 * 1.05), 0);
    expect(cal.leg).toBe(0);
    cal.frame(head(F0 * 1.3), 0);
    expect(cal.leg).toBe(1);
  });

  it('the "back" leg ends only within START_MAX_FRAC, so the last "closer" has room', () => {
    const start = START_MAX_FRAC;
    const { cal } = runCalibration(Array.from({ length: FRAMES }, () => head(start)));
    cal.frame(head(DETECT_MAX_FRAC * 0.99), 0);                // leg 1, overshooting
    expect(cal.leg).toBe(1);
    // Back by more than LEG_SIZE_RATIO from there, yet still past START_MAX_FRAC: not yet.
    const notFarEnough = (DETECT_MAX_FRAC * 0.99) / (LEG_SIZE_RATIO * 1.02);
    expect(notFarEnough).toBeGreaterThan(START_MAX_FRAC);
    const s = cal.frame(head(notFarEnough), 0);
    expect(cal.leg).toBe(1);
    expect(s.kind === 'continue' && s.cue?.label).toBe('Move back');
    cal.frame(head(START_MAX_FRAC * 0.98), 0);
    expect(cal.leg).toBe(2);
    // …and the last "closer" ends inside the detector range.
    cal.frame(head(START_MAX_FRAC * 0.98 * LEG_SIZE_RATIO * 1.01), 0);
    expect(cal.leg).toBe(3);
    expect(START_MAX_FRAC * 0.98 * LEG_SIZE_RATIO * 1.01).toBeLessThan(DETECT_MAX_FRAC);
  });

  it('"Move back" cues and misses never advance the sweep: a photo still fails flat or never leaves it', () => {
    const cal = new NeutralCalibrator();
    for (let i = 0; i < FRAMES; i++) cal.frame(photo(F0), 0);
    for (let i = 0; i < 200; i++) {
      cal.frame(photo(i % 2 ? DETECT_MAX_FRAC + 0.05 : F0), 0);
      cal.noFace();
      if (cal.leg > 0) break;
    }
    expect(cal.leg).toBe(0);
    expect(cal.finish().ok).toBe(false);
  });

  it('after the sweep, the baseline allows the full traced range again', () => {
    // Leg 3 ends "closer": the baseline must not send the user back for being past START_MAX_FRAC.
    const end = (START_MAX_FRAC + MAX_FACE_FRAC) / 2;
    const { last } = runCalibration([...framed, ...sweepPath().map(head), ...Array.from({ length: FRAMES }, () => head(end))]);
    expect(last!.kind).toBe('done');
  });

  it('a bad frame outside the sweep restarts the hold window', () => {
    const cal = new NeutralCalibrator();
    for (let i = 0; i < FRAMES - 1; i++) cal.frame(head(F0), 0);
    const bad = cal.frame(at({ frac: MIN_FACE_FRAC / 2 }), 0);
    expect(bad.kind === 'continue' && bad.cue?.label).toBe('Move closer');
    // One more good frame must NOT complete the window: it was cleared.
    cal.frame(head(F0), 0);
    expect(cal.phase).toBe('frame');
  });

  it('a second face clears the window', () => {
    const cal = new NeutralCalibrator();
    for (let i = 0; i < FRAMES - 1; i++) cal.frame(head(F0), 0);
    const multi = cal.multiFace(2);
    expect(multi.kind === 'continue' && multi.cue?.label).toBe(ONE_FACE);
    cal.frame(head(F0), 0);
    expect(cal.phase).toBe('frame');
  });

  it('yaw must be stable across the window before it is accepted', () => {
    const wobble = Array.from({ length: FRAMES }, (_, i) => at({ yaw: 0.55 + (i % 2 ? STABLE_YAW_RANGE : 0) * 1.5 }));
    expect(yawStable(wobble)).toBe(false);
    expect(yawStable(Array.from({ length: FRAMES }, () => at()))).toBe(true);
  });

  it('neutral EAR is the 70th percentile of OPEN frames, so a blink cannot drag it', () => {
    // Three frames mid-blink: counted, the 70th percentile of all 8 would be 0.32.
    const frames = [0.10, 0.30, 0.10, 0.31, 0.32, 0.10, 0.33, 0.34].map(ear => at({ ear }));
    expect(neutralFrom(frames).ear).toBe(0.33);
  });

  // Was a KNOWN defect (it.fails until fixed): `finish()` — which runs after
  // the 60 s deadline too — checked only `samples.length`, not the phase. In
  // the 'frame' phase an unstable-but-full window stays at FRAMES samples, so
  // a deadline landing there returned ok:true having SKIPPED the depth sweep.
  it('a deadline during framing does not yield a neutral (the depth sweep cannot be skipped)', () => {
    const cal = new NeutralCalibrator();
    for (let i = 0; i < FRAMES * 4; i++) {
      cal.frame(at({ frac: F0, yaw: 0.55 + (i % 2 ? STABLE_YAW_RANGE * 1.5 : 0) }), 0);
    }
    expect(cal.phase).toBe('frame');
    const res = cal.finish();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('timeout');
  });

  it('a deadline mid-sweep does not yield a neutral, even with a full window', () => {
    // Leg 1 confirmed, leg 2 never: the sweep has not PASSED.
    const legOne = sweepPath().slice(0, 10).map(head);
    const { cal } = runCalibration([...framed, ...legOne, ...Array.from({ length: 50 }, () => head(F0 * 1.3))]);
    expect(cal.phase).toBe('sweep');
    expect(cal.leg).toBe(1);
    expect(cal.finish().ok).toBe(false);
  });

  it('a deadline in the baseline phase with an unstable window does not yield a neutral', () => {
    const wobble = Array.from({ length: 40 }, (_, i) => at({ frac: F0 * 1.3, yaw: 0.55 + (i % 2 ? STABLE_YAW_RANGE * 1.5 : 0) }));
    const { cal, kinds } = runCalibration([...framed, ...sweepPath().map(head), ...wobble]);
    expect(cal.phase).toBe('baseline');
    expect(kinds.includes('done')).toBe(false);
    expect(cal.finish().ok).toBe(false);
  });
});
