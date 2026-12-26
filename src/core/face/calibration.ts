/**
 * The SETUP stage's decisions, pure: framing/pose gate, the depth sweep (the
 * one check a flat screen cannot pass — see FaceMetrics.shape) and the neutral
 * baseline. Measurements in, next action out; the detector loop, the clock and
 * the camera stay in face-verify.ts.
 */
import { FLAT_IMAGE, ONE_FACE, type CaptureCue } from './cues';
import { type FaceLog, NO_LOG } from './debug';
import type { FaceMetrics, NeutralBaseline } from './landmarks';

export type CalibrationFailure = 'presence' | 'flat' | 'multi-face' | 'timeout' | 'no-face';
export type CalibrationResult =
  | { ok: true; neutral: NeutralBaseline }
  | { ok: false; reason: CalibrationFailure };

export const FRAMES = 8;
export const FRONTAL_YAW = 0.13;      // |yaw − 0.55| — covers normal facial asymmetry
export const FRONTAL_SKEW = 0.15;
export const STABLE_YAW_RANGE = 0.04;
export const MAX_ROLL_DEG = 16;       // head tilt; beyond this the landmarks skew
// Eye span as a fraction of the SQUARE crop's side (capture-guide.ts), mid-range
// so the sweep has room both ways. 0.15 / 0.32 are the TRACED values, measured
// against a 640x480 feed's 640 px width; × 640/480 converts them to the 480 px
// short side (kept as a ratio so measured and derived stay distinguishable).
export const SHORT_SIDE_RATIO = 4 / 3;
export const MIN_FACE_FRAC = 0.15 * SHORT_SIDE_RATIO;
export const MAX_FACE_FRAC = 0.32 * SHORT_SIDE_RATIO;
export const CENTRE_MIN = 0.25, CENTRE_MAX = 0.75;
// Depth sweep, THREE legs, each measured from the end of the last: perspective
// must reverse on demand, which a coincidental wobble cannot. Ending "closer"
// leaves a good distance for the baseline and capture.
export const LEGS = [
  { in: true,  label: 'Move closer' },
  { in: false, label: 'Move back' },
  { in: true,  label: 'Move closer' },
] as const;
export const LEG_SIZE_RATIO = 1.25;   // per leg, inverted when receding
/**
 * Largest face the detector still finds as often as at mid-range: 16/18 real
 * faces from frac 0.25 to 0.42, then 13/18 at 0.46, 10/18 at 0.50, 5/18 at 0.55
 * (MEASURED 2026-12-20, client-shaped 640×480 q85 JPEGs through the judge's own
 * worker, TinyFaceDetector input 320; TESTPLAN T1 log). Past it a face that
 * "fills the oval and more" drops out and the user, still told "closer", leaves
 * the frame (Lucian, first real-camera T1).
 */
export const DETECT_MAX_FRAC = 0.42;
/**
 * DERIVED. Closest allowed when the sweep STARTS, and where the "back" leg must end, so
 * every "closer" leg ends at START_MAX_FRAC × LEG_SIZE_RATIO = 0.375 (about a
 * face filling the on-screen oval) with 12% of overshoot left before
 * DETECT_MAX_FRAC. It was MAX_FACE_FRAC / LEG_SIZE_RATIO = 0.341: the first
 * leg then ended at 0.427, past the measured range, and the "back" leg had no
 * end bound, so the last "closer" could start anywhere.
 */
export const START_MAX_FRAC = 0.30;
/** A face seen this close and then lost is too close, not gone: cue "Move back" (DETECT_MAX_FRAC, measured). */
export const TOO_CLOSE_FRAC = DETECT_MAX_FRAC;
/**
 * Least room (FaceMetrics.room, eye spans) between the face outline and the frame edge before the sweep starts.
 * Frames found by input 320 or its 224 second look: 0.98 at room ≥ 0.3, 0.93 at 0–0.3, 0.87 at −0.2–0, 0.71
 * when cut off further (MEASURED 2026-12-20, 864 frames of 18 real faces; TESTPLAN T1 log).
 */
export const EDGE_ROOM_MIN = 0.15;
/** Analysed frames after the last face for which a too-close face is still taken as the reason for a miss. ASSUMED (cue text only): the presence frame limit. */
export const TOO_CLOSE_MEMORY_FRAMES = 10;
export const SHAPE_DELTA = 0.022;     // relative change in eye-span / jaw-width, per leg
// "Flat" must be egregious: the jaw silhouette is the least reliable landmark
// group (same face measured 0.007 on one approach, 0.030 the next), and a false
// "flat" locks a real person out — worse than a spoof getting another try.
export const FLAT_SIZE_MIN = 2.5;     // multiples of the required size change
export const FLAT_SHAPE_MAX = 0.12;   // fraction of SHAPE_DELTA that still reads as "flat"
/** Whole-setup deadline. */
export const CALIBRATION_TIMEOUT_MS = 60000;
/**
 * Relay judge only: setup ends if no single face has been seen this long after it began, because a stream without
 * one held the box's only worker for the whole 60 s (ARCHITECTURE §13 S38 (e)). 4× the slowest first face of the
 * four sessions logged (555, 682, 733 and 5008 ms, MEASURED T1 2026-12-20; the margin is ASSUMED, n = 4).
 */
export const FIRST_FACE_TIMEOUT_MS = 20000;

/** Framing + pose, enforced outside the sweep: the cue to show, or null when good. */
export function framingIssue(m: FaceMetrics, rollDeg: number, maxFrac = MAX_FACE_FRAC, minRoom = -Infinity): string | null {
  return m.frac < MIN_FACE_FRAC ? 'Move closer' :
    m.frac > maxFrac ? 'Move back' :
    // Touching the edge: moving back both shrinks the face and draws it toward the middle of the frame.
    (m.room !== undefined && m.room < minRoom) ? 'Move back' :
    (m.centreX < CENTRE_MIN || m.centreX > CENTRE_MAX) ? 'Centre your face' :
    rollDeg > MAX_ROLL_DEG ? 'Hold your head level' :
    (Math.abs(m.yaw - 0.55) > FRONTAL_YAW || Math.abs(m.skew) > FRONTAL_SKEW) ? 'Look straight at the camera' : null;
}

/** One depth-sweep leg's progress, measured from the leg's start frame. */
export function sweepLeg(
  goIn: boolean, m: Pick<FaceMetrics, 'frac' | 'shape'>, startFrac: number, startShape: number,
): { sizeProgress: number; shapeRel: number; shapeProgress: number; confirmed: boolean; flat: boolean; pct: number } {
  const sizeProgress = goIn
    ? (m.frac / startFrac - 1) / (LEG_SIZE_RATIO - 1)
    : (1 - m.frac / startFrac) / (1 - 1 / LEG_SIZE_RATIO);
  const shapeRel = startShape > 0 ? (m.shape / startShape - 1) : 0;
  const shapeProgress = (goIn ? shapeRel : -shapeRel) / SHAPE_DELTA;
  return {
    sizeProgress, shapeRel, shapeProgress,
    confirmed: sizeProgress >= 1 && shapeProgress >= 1,
    // Moved a long way with no perspective response ⇒ the surface is flat.
    flat: sizeProgress >= FLAT_SIZE_MIN && shapeProgress < FLAT_SHAPE_MAX,
    // Bar = the WEAKER of the two terms the leg needs, as for a challenge.
    pct: Math.max(0, Math.min(99, Math.round(Math.min(sizeProgress, Math.max(shapeProgress, 0)) * 100))),
  };
}

/** Yaw held within STABLE_YAW_RANGE across the window. */
export function yawStable(samples: readonly FaceMetrics[]): boolean {
  const yaws = samples.map(x => x.yaw);
  return Math.max(...yaws) - Math.min(...yaws) <= STABLE_YAW_RANGE;
}

/**
 * How much the open eyes jitter, a blink left out: close-eyes asks for 3× this, and one blink among the 8 frames
 * raised that past a real closure. Only one or two frames far below ALL
 * the others count as a blink: a looser line also trims ordinary noise, and open eyes then pass more often.
 */
export function openEyeJitter(ears: readonly number[]): number {
  const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
  const sd = (xs: readonly number[]) => { const mu = mean(xs); return Math.sqrt(mean(xs.map(x => (x - mu) ** 2))); };
  const v = [...ears].sort((a, b) => a - b);
  for (const blinks of [2, 1]) {
    const rest = v.slice(blinks);
    if (rest.length >= 5 && v[blinks - 1]! < mean(rest) - Math.max(0.018, 5 * sd(rest))) return sd(rest);
  }
  return sd(v);
}

/**
 * The neutral baseline from a stable window: medians, with EAR at the 70th
 * percentile of OPEN frames so a blink cannot drag the open-eye reference.
 */
export function neutralFrom(kept: readonly FaceMetrics[]): NeutralBaseline {
  const med = (pick: (m: FaceMetrics) => number) => {
    const v = kept.map(pick).sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)];
  };
  // EAR ignores frames caught mid-blink so the open-eye reference stays honest.
  const open = kept.map(m => m.ear).filter(e => e > 0.15).sort((a, b) => a - b);
  return {
    ear: open.length ? open[Math.floor(open.length * 0.7)] : med(m => m.ear),
    lift: med(m => m.lift), width: med(m => m.width), open: med(m => m.open),
    yaw: med(m => m.yaw), skew: med(m => m.skew), centreX: med(m => m.centreX),
    brow: med(m => m.brow), frac: med(m => m.frac), shape: med(m => m.shape),
    earSd: openEyeJitter(kept.map(m => m.ear)),
  };
}

/** What the driver does after a frame: show `cue` (if any), wait, poll again — or stop. */
export type CalibrationStep =
  | { kind: 'continue'; cue?: CaptureCue; /** 0 = re-poll immediately, no sleep. */ sleepMs: number }
  /** The baseline window is full and stable: call `finish()`. */
  | { kind: 'done' }
  | { kind: 'fail'; reason: CalibrationFailure; cue?: CaptureCue };

/**
 * Stages: frame → closer → back → closer → baseline (median of FRAMES).
 * Measures the neutral face ONCE: taken per action, baselines caught the
 * previous action's tail (width 0.70 / open 0.70 vs true 0.55 / 0.30), making
 * the next check unpassable or free.
 */
export class NeutralCalibrator {
  phase: 'frame' | 'sweep' | 'baseline' = 'frame';
  leg = 0;
  private startFrac = 0;
  private startShape = 0;
  /**
   * Pre-sweep snapshot. The baseline must come after (actions happen at the
   * settled distance), but distance-invariant ratios should survive the sweep,
   * so drift suggests the subject changed. Logged, not enforced, until measured.
   */
  private preNeutral: FaceMetrics | null = null;
  private readonly samples: FaceMetrics[] = [];
  /**
   * The caller's tag for each entry of `samples`, kept in lockstep, and the
   * tags of the sweep's reference frames — so a server judge can name WHICH
   * frames the legs and the baseline were judged on (D14 receipt). -1 = untagged.
   */
  private readonly sampleTags: number[] = [];
  private readonly legFrames: number[] = [];
  /** Size of the last single face, and analysed frames without one since: a lost close face reads "too close". */
  private lastFrac = -1;
  private lastRoom = Infinity;
  private missesSinceFace = 0;

  constructor(private readonly log: FaceLog = NO_LOG) {}

  fail(reason: CalibrationFailure): CalibrationResult {
    this.log.metrics(`calibration failed: ${reason}`);
    return { ok: false, reason };
  }

  /**
   * A frame with no usable face: the window restarts (the driver checks
   * continuity). Returns "Move back" when the last face was too close to be
   * found reliably — a cue only: no leg, sample or reference changes here.
   */
  noFace(): CaptureCue | null {
    this.clearWindow();
    this.missesSinceFace++;
    const tooClose = this.lastFrac >= TOO_CLOSE_FRAC || this.lastRoom < 0;
    if (tooClose && this.missesSinceFace <= TOO_CLOSE_MEMORY_FRAMES) {
      return { label: 'Move back', guide: this.phase === 'sweep' ? 'depth' : 'search', depth: 'out', left: 0, right: 0 };
    }
    return null;
  }

  private clearWindow(): void {
    this.samples.length = 0;
    this.sampleTags.length = 0;
  }

  private pushSample(m: FaceMetrics, tag: number): void {
    this.samples.push(m);
    this.sampleTags.push(tag);
    if (this.samples.length > FRAMES) { this.samples.shift(); this.sampleTags.shift(); }
  }

  /** Tags of the frame that framed the sweep's start, then of each leg's confirming frame. */
  get legTags(): readonly number[] { return this.legFrames; }

  /** Tags of the frames the baseline is the median of (valid after `done`). */
  get baselineTags(): readonly number[] { return this.sampleTags; }

  /** More than one face: a screen held next to a real head, a bystander, a poster on the wall. */
  multiFace(count: number): CalibrationStep {
    this.clearWindow();
    this.log.metrics(`calibration: ${count} faces in frame`);
    return { kind: 'continue', sleepMs: 150, cue: { label: ONE_FACE, guide: 'search', state: 'fail', left: 0, right: 0 } };
  }

  /** One single-face frame. `tag` names it for legTags / baselineTags. */
  frame(m: FaceMetrics, rollDeg: number, tag = -1): CalibrationStep {
    const samples = this.samples;
    this.lastFrac = m.frac;
    this.lastRoom = m.room ?? Infinity;
    this.missesSinceFace = 0;
    // ── framing + pose, enforced in every phase ──────────────────────────────
    const badFrame = this.phase === 'frame'
      ? framingIssue(m, rollDeg, START_MAX_FRAC, EDGE_ROOM_MIN)
      : framingIssue(m, rollDeg, MAX_FACE_FRAC);

    if (this.phase !== 'sweep' && badFrame) {
      this.clearWindow();
      return { kind: 'continue', sleepMs: 80, cue: { label: badFrame, guide: 'search', left: 0, right: 0 } };
    }

    if (this.phase === 'frame') {
      // Hold a good frame briefly, then record the reference for the sweep.
      this.pushSample(m, tag);
      if (samples.length === FRAMES && yawStable(samples)) {
        this.startFrac = m.frac;
        this.startShape = m.shape;
        this.legFrames.push(tag);
        const midOf = (pick: (x: FaceMetrics) => number) => {
          const v = samples.map(pick).sort((a, b) => a - b);
          return v[Math.floor(v.length / 2)];
        };
        this.preNeutral = { ...m, width: midOf(x => x.width), lift: midOf(x => x.lift), brow: midOf(x => x.brow) };
        this.clearWindow();
        this.phase = 'sweep';
        this.log.metrics(`calibration: framed at frac=${this.startFrac.toFixed(3)} shape=${this.startShape.toFixed(4)}`);
        return { kind: 'continue', sleepMs: 0 };
      }
      return {
        kind: 'continue', sleepMs: 40,
        cue: {
          label: 'Hold still', guide: 'hold',
          left: Math.round((samples.length / FRAMES) * 100),
          right: Math.round((samples.length / FRAMES) * 100),
        },
      };
    }

    if (this.phase === 'sweep') {
      const { in: goIn, label } = LEGS[this.leg];
      const s0 = sweepLeg(goIn, m, this.startFrac, this.startShape);
      // "Back" ends only within START_MAX_FRAC, so the next "closer" ends inside the measured range.
      // Stricter only: a leg still needs its full size AND shape change (a checker re-judges exactly that).
      const s = !goIn && m.frac > START_MAX_FRAC ? { ...s0, confirmed: false } : s0;
      this.log.frames(`depth leg${this.leg + 1}/${LEGS.length} ${goIn ? 'in' : 'out'} frac=${m.frac.toFixed(3)}/${this.startFrac.toFixed(3)} size=${s.sizeProgress.toFixed(2)} shapeRel=${s.shapeRel.toFixed(4)} shape=${s.shapeProgress.toFixed(2)}`);

      if (s.confirmed) {
        this.leg++;
        this.startFrac = m.frac;          // next leg is measured from here
        this.startShape = m.shape;
        this.legFrames.push(tag);
        if (this.leg >= LEGS.length) {
          this.phase = 'baseline';
          this.clearWindow();
          this.log.metrics('depth: all legs confirmed');
        }
        // state:'ok' fires the completion chime, as for a challenge.
        return {
          kind: 'continue', sleepMs: 150,
          cue: {
            label: 'Good', guide: 'depth', depth: goIn ? 'in' : 'out', state: 'ok',
            left: 100, right: 100, sub: { done: this.leg, total: LEGS.length },
          },
        };
      }
      if (s.flat) {
        return { kind: 'fail', reason: 'flat', cue: { label: FLAT_IMAGE, guide: 'depth', state: 'fail', left: 0, right: 0 } };
      }
      // Never "closer" from too close: past DETECT_MAX_FRAC the face drops out of detection. The leg and
      // its reference are unchanged; the user backs off and approaches again.
      if (goIn && (m.frac > DETECT_MAX_FRAC || (m.room !== undefined && m.room < 0))) {
        return { kind: 'continue', sleepMs: 50, cue: { label: 'Move back', guide: 'depth', depth: 'out', left: s.pct, right: s.pct, sub: { done: this.leg, total: LEGS.length } } };
      }
      return {
        kind: 'continue', sleepMs: 50,
        cue: { label, guide: 'depth', depth: goIn ? 'in' : 'out', left: s.pct, right: s.pct, sub: { done: this.leg, total: LEGS.length } },
      };
    }

    // ── baseline ─────────────────────────────────────────────────────────────
    this.pushSample(m, tag);
    if (samples.length === FRAMES) {
      if (yawStable(samples)) return { kind: 'done' };
      samples.shift();
      this.sampleTags.shift();
    }
    return {
      kind: 'continue', sleepMs: 30,
      cue: {
        label: 'Relax your face', guide: 'hold',
        left: Math.round((samples.length / FRAMES) * 100),
        right: Math.round((samples.length / FRAMES) * 100),
      },
    };
  }

  /**
   * After `done` OR the deadline. A neutral is only ever taken in the
   * 'baseline' phase, i.e. after all three depth legs confirmed: the deadline
   * used to judge only the sample count, and the 'frame' phase keeps a full
   * (if unstable) window, so a photo wobbled just past STABLE_YAW_RANGE for
   * 60 s came back ok:true having SKIPPED the sweep — the one check a flat
   * image cannot pass. A real user who cannot finish the sweep in time fails
   * too ('timeout': "get your face framed, level and lit"), which is the
   * right side to err on for the liveness gate.
   */
  finish(): CalibrationResult {
    if (this.phase !== 'baseline') return this.fail('timeout');
    if (this.samples.length < FRAMES) return this.fail('timeout');
    const neutral = neutralFrom(this.samples);
    const preNeutral = this.preNeutral;
    if (preNeutral) {
      this.log.metrics(`consistency pre→post: width ${(neutral.width - preNeutral.width).toFixed(4)} lift ${(neutral.lift - preNeutral.lift).toFixed(4)} brow ${(neutral.brow - preNeutral.brow).toFixed(4)}`);
    }
    this.log.metrics(`neutral(once): ear=${neutral.ear.toFixed(3)} lift=${neutral.lift.toFixed(4)} width=${neutral.width.toFixed(4)} open=${neutral.open.toFixed(3)} yaw=${neutral.yaw.toFixed(3)} skew=${neutral.skew.toFixed(3)} cx=${neutral.centreX.toFixed(3)} brow=${neutral.brow.toFixed(4)} earSd=${neutral.earSd.toFixed(4)} frac=${neutral.frac.toFixed(3)} shape=${neutral.shape.toFixed(4)}`);
    return { ok: true, neutral };
  }
}
