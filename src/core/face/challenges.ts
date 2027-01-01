/**
 * Per-challenge liveness DECISIONS, pure: each frame's measurements (plain
 * numbers, see `FaceMetrics`) and a timestamp go in; pass / progress / the cue
 * to show come out. No DOM, no detector, no clock — so every rule here is
 * testable at any frame rate, including the 3–5 fps a phone delivers.
 *
 * The three bug classes this file must not regress (ARCHITECTURE.md §10.6):
 *  - a bar scaled by EXACTLY the terms of its pass condition, or it lies;
 *  - rolling references fed only by frames that are clearly NOT the action;
 *  - no time-boxed window carrying a hidden minimum frame count (eye-hold.ts).
 *
 * Every threshold is measured from `neuron_debug` traces; the numbers and the
 * reasoning sit beside each one. Do not retune from intuition.
 */
import { closureHold, MIN_HOLD_SAMPLES } from '../eye-hold';
import { type CaptureCue, type CaptureGuide, type ChallengeAction, actionGuide, actionPrompt, turnSideOf, TURN_BACK, TURN_IN_PLACE } from './cues';
import { type FaceLog, NO_LOG } from './debug';
import type { FaceMetrics, NeutralBaseline } from './landmarks';

// Fallback calibration when no `neutral` is given: by SAMPLE COUNT, not
// wall-clock (first inference costs 1-3 s of kernel compilation, which emptied
// an 800 ms window). Collect 10, drop the first 4 (the previous action's tail:
// yaw 0.198 / open 0.495 vs neutral ~0.59 / ~0.33), take the median.
export const CALIBRATION_FRAMES = 10;
/**
 * Per action. 12 s timed real users out on slow phones (another deployment of
 * this code, 2026-12); a spoof gains nothing from the extra time, a real user
 * timed out is locked out. Falsifier: `[face]` pass times under neuron_debug.
 */
export const ACTION_TIMEOUT_MS = 15_000;
export const CALIBRATION_DROP = 4;
// Blink: EAR must fall to this fraction of the user's open-eye value. A real
// closure only reaches ~0.70-0.80 of open on this model (0.62 rejected every
// blink); 0.80 is deeper than jitter, shallower than a blink.
export const BLINK_DROP = 0.80;
// One sub-threshold frame counts: the closed phase (~100 ms) is about one
// frame (60-150 ms). The open→closed transition defeats a photo; the 20% drop
// rejects noise.
export const BLINK_FRAMES = 1;
// Smile: corners rise AND mouth widens (rejects mouth-open and jaw drop).
// Fractions of inter-eye distance; tightened 15% / 10% after real runs passed too easily.
export const SMILE_LIFT_DELTA = 0.0175;
export const SMILE_WIDTH_DELTA = 0.0550;
// Jaw drop over neutral: neutral ~0.1, a deliberate open mouth clears 0.4.
export const MOUTH_OPEN_DELTA = 0.22;
// Head turn, jaw-ratio delta. Measured: rest jitter ≤ 0.028, slight turn
// 0.045-0.084, deliberate 0.105-0.33. Raised 0.13 → 0.22 on request, then both
// signals eased 5% on request (2026-12-26, real users timed out turning); a slight
// turn still falls well short. The judge logs `near=` on a timeout: tune from that.
export const YAW_DELTA = 0.209;
export const SKEW_DELTA = 0.1425;
// Max face drift across the frame while turning. A neck pivot moves it ~5-7%,
// a yaw-faking slide 15-20% (0.035 rejected honest turns). Without
// ROTATION_MARGIN, a pure slide would need ~0.60 of the frame
// (0.209 / TRANSLATION_YAW_GAIN) to fake YAW_DELTA.
export const CENTRE_DRIFT_MAX = 0.08;
// Added to it: what the turn itself moves the face. The eyes sit ~8-10 cm in front of the neck's axis, so a turn
// carries them sideways, further the more the head turns and the larger the face is. The flat 0.08 came from faces
// farther away; with a face as large as setup leaves it, an honest turn passes it by itself (seen on a real
// camera; the geometry is in turn-head.test.ts). TURN_DRIFT_GAIN x face size x yaw, in the turn's
// own direction only. A slide gains almost nothing: it explains only 0.35 of yaw per unit of drift.
export const TURN_DRIFT_GAIN = 1.0;
/** Frames this near to facing forward (of YAW_DELTA) say where the turn starts: people shift a little between actions. */
export const FACING_FRACTION = 0.25;
// Yaw a pure slide explains: ~0.35 jaw-ratio per unit of frame-width drift
// (60° lens, arm's length); observed yaw must be ROTATION_MARGIN times that.
// Within CENTRE_DRIFT_MAX alone it never binds on a pass; with TURN_DRIFT_GAIN's
// allowance it can: a turn that also carries the face past yaw / 1.05 is refused.
export const TRANSLATION_YAW_GAIN = 0.35;
export const ROTATION_MARGIN = 3.0;
// Brow raise as a ~400 ms WINDOWED MEAN over a rolling relaxed reference: per
// frame, rest swings ±0.013 vs a 0.028 raise; windowed, rest sd 0.003 (8 sigma).
// Measured: rest max +0.0081 (sd 0.0046), sustained raise 0.032-0.066. 0.038
// until real users found it too hard, then 10% easier, still well above rest.
export const BROW_DELTA = 0.0342;
export const BROW_WINDOW_MS = 400;
// Eyes CLOSED AND HELD: a state, sampled many times at any frame rate (eye-hold.ts).
export const CLOSE_HOLD_MS = 500;
/**
 * Consecutive clearly-open frames that END a closure (restart its span). A
 * debounce, not a pass requirement, so it cannot make a hold harder to pass on
 * a slow device: one noisy frame above the open line mid-hold must not restart
 * the 500 ms, while a blink (open frames either side) still restarts it.
 */
export const OPEN_FRAMES_TO_END_CLOSURE = 2;
/** How far back the rolling open-eye reference looks. */
export const OPEN_REF_MS = 3000;
// Every action must be HELD: jitter crosses a threshold for a frame, a
// deliberate expression stays.
export const SUSTAIN_MS = 320;
/**
 * Hysteresis: `met` ARMS the hold, `holding` KEEPS it, so one noisy dip does
 * not restart the 320 ms. Arming still costs the full threshold.
 */
export const HOLD_FRACTION = 0.75;

/** What one frame decided. The driver shows `cue`, then acts on `kind`. */
export type ChallengeStep =
  /** Fallback calibration frame (no caller neutral): show cue, poll again soon. */
  | { kind: 'calibrating'; cue: CaptureCue }
  /** Passed: show cue, stop. `peakRatio`: the weakest signal's peak over its threshold (≥ 1 on a pass) — for the debug trace and tests. */
  | { kind: 'pass'; cue: CaptureCue; peakRatio: number }
  /**
   * Not yet. `progress` is the unclamped fraction the bar is drawn from (the
   * cue's fill is it ×100, clamped to 0–99); `met` is whether this frame's
   * instantaneous pass terms (everything but the sustain hold) held.
   */
  | { kind: 'progress'; cue: CaptureCue; progress: number; met: boolean };

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};
const settled = (a: number[]) => median(a.slice(CALIBRATION_DROP));
const barPct = (progress: number) => Math.max(0, Math.min(99, Math.round(progress * 100)));

/**
 * One action's detector, measured against the user's OWN neutral face (the
 * caller's `neutral`, else a per-action calibration of CALIBRATION_FRAMES) —
 * absolute thresholds cannot hold across faces, glasses, angle and distance.
 * Every action must be SUSTAINED.
 */
export class ChallengeDetector {
  readonly guide: CaptureGuide;
  readonly turnSide: 'left' | 'right';
  readonly prompt: string;
  /** Blink needs maximum frame rate for a ~100 ms closure; eye landmarks survive
   * the smaller input, the rest keep 320 for stability. */
  readonly inputSize: number;
  /** Blink polls as tight as detection allows, or a ~100 ms closure falls between frames. */
  readonly pollMs: number;

  private earBelowCount = 0;
  private sawEyesOpen = false;
  /** Close-eyes: the current closure's first and latest not-open frames (start 0 = none), and the run of clearly-open frames that ends one. */
  private closureStart = 0;
  private closureLast = 0;
  private openRun = 0;
  private readonly earWindow: { t: number; ear: number }[] = [];
  /** Open-eye reference history, fed only by frames that are NOT a closure. */
  private readonly openRefHist: { t: number; ear: number }[] = [];
  /** Relaxed-brow reference history, fed only by frames that are NOT a raise. */
  private readonly browRefHist: { t: number; v: number }[] = [];
  private readonly browWindow: { t: number; v: number }[] = [];
  /** Turns: where the face was while it still faced forward. */
  private readonly facing: { t: number; v: number }[] = [];
  private metSince = 0;
  /** Turns: how far the last seen face was turned (1 = the limit), whatever its drift, and the frames without a face since. */
  private turned = 0;
  private missedRun = 0;
  /** Turns, for the judge's log (turnText): the first frame's drift, the furthest turn whatever its drift, the furthest in place. */
  private turnStart = -1;
  private turnFar = 0; private turnFarDrift = 0; private turnInPlace = 0;
  private browNeutral = 0;
  private earSdNeutral = 0;
  /** Peak weakest-signal ratio seen so far — what onPass reports. */
  private peakRatio = 0;
  // Calibrated neutrals (filled during the calibration frames).
  private readonly earOpenSamples: number[] = [];
  private readonly liftSamples: number[] = [];
  private readonly widthSamples: number[] = [];
  private readonly openSamples: number[] = [];
  private readonly yawSamples: number[] = [];
  private readonly skewSamples: number[] = [];
  private readonly centreSamples: number[] = [];
  private readonly browSamples: number[] = [];
  private openNeutral = 0; private yawNeutral = 0.5; private skewNeutral = 0; private centreNeutral = 0.5;
  private earOpen = 0; private liftNeutral = 0; private widthNeutral = 0;
  /** Deepest closure seen — reported on timeout so a near-miss is tunable. */
  private earMin = Infinity;
  /** Close-eyes: the lowest window mean seen, and the open reference and drop it was asked for then. */
  private eyesBest: { mean: number; open: number; need: number } | null = null;

  constructor(
    readonly type: ChallengeAction,
    private readonly neutral?: NeutralBaseline,
    private readonly log: FaceLog = NO_LOG,
  ) {
    this.guide = actionGuide(type);
    this.turnSide = turnSideOf(type);
    this.prompt = actionPrompt(type);
    this.inputSize = type === 'blink' ? 224 : 320;
    this.pollMs = type === 'blink' ? 20 : 60;
  }

  /** The cue shown before the first frame. */
  initialCue(): CaptureCue {
    return { label: this.prompt, guide: this.guide, dir: this.guide === 'turn' ? this.turnSide : undefined, left: 0, right: 0 };
  }

  /** The cue (and near-miss trace) when the deadline passes without a pass. */
  timeoutCue(): CaptureCue {
    // Log the near-miss: tells "did nothing" from "threshold too tight".
    if (this.type === 'blink') {
      this.log.metrics(`blink TIMEOUT deepest=${this.earMin === Infinity ? 'n/a' : this.earMin.toFixed(3)} needed<${((this.earOpen || 0.30) * BLINK_DROP).toFixed(3)} open=${this.earOpen.toFixed(3)}`);
    }
    return { label: 'Timed out — try again', guide: this.guide, state: 'fail', left: 0, right: 0 };
  }

  private sustained(t: number, met: boolean, holding?: boolean): boolean {
    const keep = this.metSince ? (holding ?? met) : met;
    if (!keep) { this.metSince = 0; return false; }
    if (!this.metSince) this.metSince = t;
    return t - this.metSince >= SUSTAIN_MS;
  }

  /**
   * A frame with no face. The cue to show, or null to keep the current one. In a turn the usual reason is turning too
   * far: "Turn head left" stayed up, people turned further, and the check ended as "out of view" (2026-12-26). Never on
   * a single miss: a camera that drops every other frame would send someone back out of a good turn. Later when no turn
   * was seen, for a face gone within one frame interval. Advice only: presence.ts still decides what is gone too long.
   */
  missed(): CaptureCue | null {
    if (this.guide !== 'turn') return null;
    this.missedRun++;
    if (this.missedRun < (this.turned >= 0.5 ? 2 : 4)) return null;
    return { label: TURN_BACK, guide: 'turn', dir: this.turnSide === 'left' ? 'right' : 'left', left: 0, right: 0 };
  }

  /** One detected single-face frame at time `t` (ms). */
  step(m: FaceMetrics, t: number): ChallengeStep {
    this.missedRun = 0;
    // ── Calibration: learn this user's neutral face ───────────────────────────
    const neutral = this.neutral;
    if (neutral && !this.widthNeutral) {
      // Caller's baseline, measured before ANY action.
      this.earOpen = neutral.ear; this.liftNeutral = neutral.lift; this.widthNeutral = neutral.width;
      this.openNeutral = neutral.open; this.yawNeutral = neutral.yaw; this.skewNeutral = neutral.skew;
      this.centreNeutral = neutral.centreX;
      this.browNeutral = neutral.brow;
      this.earSdNeutral = neutral.earSd;
    }
    if (!neutral && this.widthSamples.length < CALIBRATION_FRAMES) {
      if (m.ear > 0.15) this.earOpenSamples.push(m.ear);   // ignore frames caught mid-blink
      this.liftSamples.push(m.lift);
      this.widthSamples.push(m.width);
      this.openSamples.push(m.open);
      this.yawSamples.push(m.yaw);
      this.skewSamples.push(m.skew);
      this.centreSamples.push(m.centreX);
      // The brow too: unsampled, browNeutral stayed 0, the rolling reference
      // started at 0, no rest frame was ever near enough to feed it, and a
      // still face read as a full raise.
      this.browSamples.push(m.brow);
      const pct = Math.round((this.widthSamples.length / CALIBRATION_FRAMES) * 100);
      return { kind: 'calibrating', cue: { label: 'Relax your face', guide: this.guide, left: pct, right: pct } };
    }
    // 70th percentile, not the mean: a blink during calibration would drag a mean
    // down and make the real blink undetectable.
    if (!this.earOpen && this.earOpenSamples.length) {
      const sorted = [...this.earOpenSamples].sort((a, b) => a - b);
      this.earOpen = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.7))];
    }
    if (!this.widthNeutral && this.widthSamples.length) {
      this.liftNeutral = settled(this.liftSamples);
      this.widthNeutral = settled(this.widthSamples);
      this.openNeutral = settled(this.openSamples);
      this.yawNeutral = settled(this.yawSamples);
      this.skewNeutral = settled(this.skewSamples);
      this.centreNeutral = settled(this.centreSamples);
      this.browNeutral = settled(this.browSamples);
      this.log.metrics(`neutral: earOpen=${this.earOpen.toFixed(3)} lift=${this.liftNeutral.toFixed(4)} width=${this.widthNeutral.toFixed(4)} open=${this.openNeutral.toFixed(3)} yaw=${this.yawNeutral.toFixed(3)} skew=${this.skewNeutral.toFixed(3)} brow=${this.browNeutral.toFixed(4)}`);
    }

    switch (this.type) {
      case 'blink': return this.blink(m);
      case 'look-left': case 'look-right': return this.turn(m, t);
      case 'smile': return this.smile(m, t);
      case 'mouth-open': return this.mouthOpen(m, t);
      case 'raise-brows': return this.brows(m, t);
      case 'close-eyes': return this.closeEyes(m, t);
    }
  }

  private blink(m: FaceMetrics): ChallengeStep {
    const ear = m.ear;
    const earOpen = this.earOpen;
    const closedBelow = (earOpen || 0.30) * BLINK_DROP;
    this.earMin = Math.min(this.earMin, ear);
    this.log.frames(`blink ear=${ear.toFixed(3)} min=${this.earMin.toFixed(3)} threshold=${closedBelow.toFixed(3)} open=${earOpen.toFixed(3)}`);
    if (ear < closedBelow) {
      // Requires a real open→closed transition, defeating a static photo.
      if (this.sawEyesOpen) {
        this.earBelowCount++;
        // The TRUE peak across the closure's frames, not only the passing
        // frame's (they differ whenever BLINK_FRAMES > 1); frames after the
        // eyes were seen open only.
        this.peakRatio = Math.max(this.peakRatio, (earOpen - ear) / Math.max(1e-6, earOpen - closedBelow));
        if (this.earBelowCount >= BLINK_FRAMES) {
          return {
            kind: 'pass',
            cue: { label: 'Blink detected', guide: 'blink', left: 100, right: 100, state: 'ok' },
            peakRatio: this.peakRatio,
          };
        }
      }
    } else {
      this.sawEyesOpen = true;
      this.earBelowCount = 0;
    }
    // Scaled by EVERY pass term, and eyes-seen-open is one: a closed-eyes photo
    // (which can never pass) read 99% here.
    const progress = earOpen > 0 && this.sawEyesOpen ? (earOpen - ear) / (earOpen - closedBelow) : 0;
    return {
      kind: 'progress', progress, met: ear < closedBelow && this.sawEyesOpen,
      cue: { label: this.sawEyesOpen ? 'Blink now' : 'Open your eyes', guide: 'blink', left: barPct(progress), right: barPct(progress) },
    };
  }

  private turn(m: FaceMetrics, t: number): ChallengeStep {
    const turnSide = this.turnSide;
    // Acceptance is direction-agnostic (a sign rule would hard-block enrollment
    // under an inverted mirror convention); the BAR uses the signed value.
    const signed = m.yaw - this.yawNeutral;
    const skewΔ = m.skew - this.skewNeutral;
    const delta = Math.abs(signed);
    // Yaw must arrive WITHOUT the face moving more than the turn moves it (CENTRE_DRIFT_MAX, TURN_DRIFT_GAIN),
    // measured from where it was while facing forward.
    if (delta < YAW_DELTA * FACING_FRACTION) {
      this.facing.push({ t, v: m.centreX });
      while (t - this.facing[0]!.t > OPEN_REF_MS) this.facing.shift();
    }
    const moved = m.centreX - (this.facing.length >= 3 ? median(this.facing.map(e => e.v)) : this.centreNeutral);
    const turnMoves = Math.sign(moved) === Math.sign(signed) ? TURN_DRIFT_GAIN * (this.neutral?.frac ?? m.frac) * delta : 0;
    const stayedPut = Math.abs(moved) <= CENTRE_DRIFT_MAX + turnMoves;
    // ...and the yaw must be far more than the drift by itself could produce, measured from setup's place, so
    // moving slowly to the side first gains nothing.
    const driftΔ = Math.abs(m.centreX - this.centreNeutral);
    const explained = TRANSLATION_YAW_GAIN * driftΔ;
    const rotationDominates = delta >= ROTATION_MARGIN * explained;
    const agree = Math.sign(signed) === Math.sign(skewΔ);
    this.turned = agree ? Math.min(delta / YAW_DELTA, Math.abs(skewΔ) / SKEW_DELTA) : 0;
    this.log.frames(`turn jawΔ=${signed.toFixed(4)}/±${YAW_DELTA} skewΔ=${skewΔ.toFixed(4)}/±${SKEW_DELTA} moved=${moved.toFixed(4)}/${(CENTRE_DRIFT_MAX + turnMoves).toFixed(4)} explains=${explained.toFixed(4)} agree=${agree}`);
    if (this.turnStart < 0) this.turnStart = driftΔ;
    if (this.turned > this.turnFar) { this.turnFar = this.turned; this.turnFarDrift = driftΔ; }
    if (stayedPut) this.turnInPlace = Math.max(this.turnInPlace, this.turned);
    // Safety terms hold throughout; only the magnitudes get hysteresis, so a
    // slide never sneaks through the hold.
    const safe = agree && stayedPut && rotationDominates;
    if (safe) this.peakRatio = Math.max(this.peakRatio, Math.min(delta / YAW_DELTA, Math.abs(skewΔ) / SKEW_DELTA));
    const armTurn = delta >= YAW_DELTA && Math.abs(skewΔ) >= SKEW_DELTA && safe;
    const holdTurn = delta >= YAW_DELTA * HOLD_FRACTION
      && Math.abs(skewΔ) >= SKEW_DELTA * HOLD_FRACTION && safe;
    if (this.sustained(t, armTurn, holdTurn)) {
      return {
        kind: 'pass', peakRatio: this.peakRatio,
        cue: { label: 'Turn detected', guide: 'turn', dir: turnSide, left: 100, right: 100, state: 'ok' },
      };
    }
    if (!stayedPut) {
      return {
        kind: 'progress', progress: 0, met: armTurn,
        cue: { label: TURN_IN_PLACE, guide: 'turn', left: 0, right: 0 },
      };
    }
    // Bar = the WEAKER signal, and empty while the safety terms fail: on
    // magnitudes alone a slide filled it to 99% that could never pass.
    const progress = (agree && rotationDominates)
      ? Math.min(delta / YAW_DELTA, Math.abs(skewΔ) / SKEW_DELTA)
      : 0;
    // Upper clamp only, as shipped: both terms are non-negative here.
    const pct = (agree && rotationDominates) ? Math.min(99, Math.round(progress * 100)) : 0;
    const movingLeft = signed > 0;   // nose drifts toward higher x when turning to their left
    return {
      kind: 'progress', progress, met: armTurn,
      cue: {
        label: `Turn head ${turnSide}`,
        guide: 'turn', dir: turnSide,
        left: movingLeft ? pct : 0,
        right: movingLeft ? 0 : pct,
      },
    };
  }

  private smile(m: FaceMetrics, t: number): ChallengeStep {
    const liftΔ = m.lift - this.liftNeutral;
    const widthΔ = m.width - this.widthNeutral;
    this.log.frames(`smile liftΔ=${liftΔ.toFixed(4)}/${SMILE_LIFT_DELTA} widthΔ=${widthΔ.toFixed(4)}/${SMILE_WIDTH_DELTA}`);
    // BOTH must move: a jaw drop widens nothing; lift without widening is a head tilt.
    this.peakRatio = Math.max(this.peakRatio, Math.min(liftΔ / SMILE_LIFT_DELTA, widthΔ / SMILE_WIDTH_DELTA));
    const met = liftΔ >= SMILE_LIFT_DELTA && widthΔ >= SMILE_WIDTH_DELTA;
    if (this.sustained(t, met)) {
      return { kind: 'pass', peakRatio: this.peakRatio, cue: { label: 'Smile detected', guide: 'smile', left: 100, right: 100, state: 'ok' } };
    }
    const progress = Math.min((liftΔ / SMILE_LIFT_DELTA), (widthΔ / SMILE_WIDTH_DELTA));
    return { kind: 'progress', progress, met, cue: { label: 'Smile', guide: 'smile', left: barPct(progress), right: barPct(progress) } };
  }

  private mouthOpen(m: FaceMetrics, t: number): ChallengeStep {
    const openΔ = m.open - this.openNeutral;
    this.log.frames(`mouth openΔ=${openΔ.toFixed(3)}/${MOUTH_OPEN_DELTA}`);
    this.peakRatio = Math.max(this.peakRatio, openΔ / MOUTH_OPEN_DELTA);
    const met = openΔ >= MOUTH_OPEN_DELTA;
    if (this.sustained(t, met)) {
      return { kind: 'pass', peakRatio: this.peakRatio, cue: { label: 'Mouth open detected', guide: 'mouth', left: 100, right: 100, state: 'ok' } };
    }
    const progress = openΔ / MOUTH_OPEN_DELTA;
    return { kind: 'progress', progress, met, cue: { label: 'Open your mouth', guide: 'mouth', left: barPct(progress), right: barPct(progress) } };
  }

  private brows(m: FaceMetrics, t: number): ChallengeStep {
    // Rolling RELAXED reference, not the baseline: brow-to-lid shifts with
    // pitch and distance (rest sat 0.030 above neutral while a raise added
    // 0.015). Fed only by non-raise frames, so holding cannot erase it.
    const browNow = m.brow;
    const sortedBrow = this.browRefHist.map(e => e.v).sort((a, b) => a - b);
    const browRef = sortedBrow.length >= 6
      ? sortedBrow[Math.floor(sortedBrow.length * 0.3)]
      : this.browNeutral;
    const browWindow = this.browWindow;
    browWindow.push({ t, v: browNow });
    while (browWindow.length && t - browWindow[0].t > BROW_WINDOW_MS) browWindow.shift();
    const browMean = browWindow.reduce((a, b) => a + b.v, 0) / (browWindow.length || 1);
    const browΔ = browMean - browRef;
    if (browNow - browRef < BROW_DELTA * 0.5) {
      this.browRefHist.push({ t, v: browNow });
      while (this.browRefHist.length && t - this.browRefHist[0].t > OPEN_REF_MS) this.browRefHist.shift();
    }
    this.log.frames(`brow browΔ=${browΔ.toFixed(4)}/${BROW_DELTA} ref=${browRef.toFixed(4)} raw=${browNow.toFixed(4)} n=${browWindow.length}`);
    this.peakRatio = Math.max(this.peakRatio, browΔ / BROW_DELTA);
    const met = browΔ >= BROW_DELTA;
    // Held like a turn: a raise went 27 % past the line and still timed out on dips (2026-12-26). 0.75 of the line is
    // over three times the highest value seen at rest.
    if (this.sustained(t, met, browΔ >= BROW_DELTA * HOLD_FRACTION)) {
      return { kind: 'pass', peakRatio: this.peakRatio, cue: { label: 'Eyebrows detected', guide: 'brow', left: 100, right: 100, state: 'ok' } };
    }
    const progress = browΔ / BROW_DELTA;
    return { kind: 'progress', progress, met, cue: { label: 'Raise your eyebrows', guide: 'brow', left: barPct(progress), right: barPct(progress) } };
  }

  private closeEyes(m: FaceMetrics, now: number): ChallengeStep {
    const ear = m.ear;
    const earWindow = this.earWindow;
    earWindow.push({ t: now, ear });
    // Keep MORE than the hold: pruning at CLOSE_HOLD_MS kept the span just under
    // it by construction (observed stuck at ~330 ms), so it never passed.
    while (earWindow.length && now - earWindow[0].t > OPEN_REF_MS) earWindow.shift();

    // WINDOW MEAN against the RECENT open eye: EAR drifts ~0.05 per session vs
    // a ~0.017 closure, so a fixed baseline false-passed open eyes (mean 0.311
    // vs 0.314). MEDIAN, not 80th percentile: mean-vs-high-percentile builds in
    // a gap that false-passed open eyes (mean 0.321 vs 0.321, openRef 0.336).
    const sortedOpen = this.openRefHist.map(e => e.ear).sort((a, b) => a - b);
    const openRef = sortedOpen.length >= 6
      ? sortedOpen[Math.floor(sortedOpen.length * 0.5)]
      : (this.earOpen || 0.30);
    // Floor 0.018: a real closure drops 0.018-0.027, drift alone 0.015; 3-sigma
    // of frame noise does not bound drift, so the floor governs.
    const margin = Math.max(3.0 * (this.earSdNeutral || 0.008), 0.018);
    const closedBelow = openRef - margin;
    // The closure's OWN span. "Held" used to be the whole buffer's span, which
    // the open-eye frames BEFORE the closure already satisfied, so a ~125 ms
    // deep blink passed as a 500 ms hold. A closure begins at the first frame
    // that is not clearly open (once the eyes have been seen open) and ends on
    // OPEN_FRAMES_TO_END_CLOSURE consecutive clearly-open frames. Its span runs
    // first → LAST not-open frame: an open frame never lengthens it, or at 3 fps
    // the frame showing the eyes re-opened would complete a 450 ms closure.
    const clearlyOpen = ear >= closedBelow + margin * 0.5;
    if (clearlyOpen) {
      if (!this.sawEyesOpen || ++this.openRun >= OPEN_FRAMES_TO_END_CLOSURE) this.closureStart = 0;
      this.sawEyesOpen = true;   // clearly open first
    } else {
      this.openRun = 0;
      if (this.sawEyesOpen) {
        if (!this.closureStart) this.closureStart = now;
        this.closureLast = now;
      }
    }
    const closureSpan = this.closureStart ? this.closureLast - this.closureStart : 0;

    // Sustained-for and measured-enough resolved separately (eye-hold.ts). Its
    // `held` keeps the frame-rate-aware sample rule — on a slow device the mean
    // reaches back past the closure, which only raises it — and the closure's
    // own span is the sustained-for test on top. `fps` is logged so a slow
    // device is visible in the trace.
    const hold = closureHold(earWindow, now, CLOSE_HOLD_MS);
    const windowMean = hold.mean;
    const held = hold.held && closureSpan >= CLOSE_HOLD_MS;
    const span = hold.bufferSpan;
    this.log.frames(`eyes ear=${ear.toFixed(3)} mean=${windowMean.toFixed(3)} openRef=${openRef.toFixed(3)} threshold=${closedBelow.toFixed(3)} span=${span}ms closure=${closureSpan}ms sampleSpan=${hold.sampleSpan}ms n=${hold.samples.length} fps=${hold.fps.toFixed(1)} held=${held}`);

    if (this.sawEyesOpen && hold.samples.length >= MIN_HOLD_SAMPLES && windowMean < (this.eyesBest?.mean ?? Infinity)) this.eyesBest = { mean: windowMean, open: openRef, need: margin };

    const met = this.sawEyesOpen && held && windowMean <= closedBelow;
    if (met) {
      return {
        kind: 'pass',
        cue: { label: 'Eyes closed detected', guide: 'eyes', left: 100, right: 100, state: 'ok' },
        peakRatio: Math.max(this.peakRatio, margin > 0 ? (openRef - windowMean) / margin : 1),
      };
    }
    // Bar (for the approach; the pass is announced by tone) reads openRef, the
    // SAME reference as the test: against the setup snapshot, drift (0.333 →
    // 0.312, eyes open) showed 99% while the test could not fire.
    const depth = openRef > 0 ? (openRef - windowMean) / margin : 0;
    // Scaled by EVERY term the pass depends on — eyes seen open, depth, the
    // closure's own time and the sample count — each capped at 1, so no term
    // can make up for another: an uncapped depth (≈2 on a deep closure)
    // outweighed coverage < 1 and read 99% before `held` could be true. With
    // every factor ≤ 1, a full bar needs every factor full, which IS the pass.
    const coverage = Math.min(1, closureSpan / CLOSE_HOLD_MS)
      * Math.min(1, hold.samples.length / MIN_HOLD_SAMPLES);
    const progress = this.sawEyesOpen ? Math.max(0, Math.min(1, depth)) * coverage : 0;
    // Feed the reference only CLEARLY open frames (within 0.4 margin of it).
    // "Not passing yet" includes the whole descent, which dragged the reference
    // after the eyes (0.318 → 0.292) until a good closure could never pass.
    if (ear >= openRef - margin * 0.4) {
      this.openRefHist.push({ t: now, ear });
      while (this.openRefHist.length && now - this.openRefHist[0].t > OPEN_REF_MS) this.openRefHist.shift();
    }
    return {
      kind: 'progress', progress, met,
      cue: {
        label: this.sawEyesOpen ? (windowMean <= closedBelow ? 'Keep them closed' : 'Close your eyes') : 'Look at the camera',
        guide: 'eyes', left: barPct(progress), right: barPct(progress),
      },
    };
  }

  /** Close-eyes, for the judge's log on a timeout: how far the eyes were asked to close, and how far they did. '' = no reading. */
  eyesText(): string {
    const b = this.eyesBest;
    return b ? `open${b.open.toFixed(3)}/need${b.need.toFixed(3)}/got${(b.open - b.mean).toFixed(3)}` : '';
  }

  /**
   * A head turn, for the judge's log: face size at rest, drift from the setup position on the action's first frame, the
   * furthest turn (1 = the limit) with the drift it had, and the furthest within the drift limit. Tells someone who had
   * already moved from someone whose turn itself carried the face past the limit. '' = no reading.
   */
  turnText(): string {
    if (this.turnStart < 0) return '';
    return `face${this.neutral ? this.neutral.frac.toFixed(3) : '-'} start${this.turnStart.toFixed(3)} far${this.turnFar.toFixed(2)}@${this.turnFarDrift.toFixed(3)} inplace${this.turnInPlace.toFixed(2)}`;
  }

  /** The close-eyes rolling open-eye reference right now (for tests/traces). */
  openEyeReference(): number {
    const sortedOpen = this.openRefHist.map(e => e.ear).sort((a, b) => a - b);
    return sortedOpen.length >= 6 ? sortedOpen[Math.floor(sortedOpen.length * 0.5)] : (this.earOpen || 0.30);
  }

  /** The raise-brows rolling relaxed reference right now (for tests/traces). */
  browReference(): number {
    const sortedBrow = this.browRefHist.map(e => e.v).sort((a, b) => a - b);
    return sortedBrow.length >= 6 ? sortedBrow[Math.floor(sortedBrow.length * 0.3)] : this.browNeutral;
  }
}
