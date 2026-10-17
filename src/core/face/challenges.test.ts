import { describe, it, expect } from 'vitest';
import {
  ChallengeDetector, CALIBRATION_FRAMES, SUSTAIN_MS, CLOSE_HOLD_MS, OPEN_REF_MS,
  YAW_DELTA, SKEW_DELTA, HOLD_FRACTION, BROW_DELTA, SMILE_LIFT_DELTA, SMILE_WIDTH_DELTA,
  MOUTH_OPEN_DELTA, CENTRE_DRIFT_MAX, TRANSLATION_YAW_GAIN, ROTATION_MARGIN, BLINK_DROP,
} from './challenges';
import { MIN_HOLD_SAMPLES } from '../eye-hold';
import type { ChallengeAction } from './cues';
import type { FaceMetrics } from './landmarks';
import { metricsOf } from './landmarks';
import { NEUTRAL, at, drive, mulberry32, syntheticLandmarks, type Run } from './fixtures.test-util';

/**
 * The liveness decisions, driven by synthetic per-frame measurements AT A FRAME
 * RATE. What each block pins:
 *  - every action passes on a sequence a live person produces, at 16 fps AND at
 *    the 3–5 fps a phone delivers (the variable that broke close-eyes);
 *  - a still photo (zero motion, constant ratios) passes nothing;
 *  - the bar never reads full while the pass condition is false (property test);
 *  - rolling references are not dragged by action frames;
 *  - SUSTAIN is time, not frame count.
 */

const ALL: ChallengeAction[] = ['smile', 'mouth-open', 'raise-brows', 'close-eyes', 'look-left', 'look-right', 'blink'];

/** Ramp 0→1 over [start, start+rise] ms, then hold. */
const ramp = (e: number, start = 800, rise = 300) => Math.max(0, Math.min(1, (e - start) / rise));

/** What a live person does for each action (relative to NEUTRAL). */
const LIVE: Record<Exclude<ChallengeAction, 'blink'>, (e: number) => FaceMetrics> = {
  'smile': e => at({ lift: NEUTRAL.lift + 0.025 * ramp(e), width: NEUTRAL.width + 0.07 * ramp(e) }),
  'mouth-open': e => at({ open: NEUTRAL.open + 0.30 * ramp(e) }),
  'raise-brows': e => at({ brow: NEUTRAL.brow + 0.05 * ramp(e) }),
  'close-eyes': e => at({ ear: NEUTRAL.ear - 0.04 * ramp(e, 1000) }),
  // Neck pivot: yaw and skew move together, the face drifts ~3% (≤ CENTRE_DRIFT_MAX).
  'look-left': e => at({ yaw: NEUTRAL.yaw + 0.27 * ramp(e), skew: 0.20 * ramp(e), centreX: 0.5 + 0.03 * ramp(e) }),
  'look-right': e => at({ yaw: NEUTRAL.yaw - 0.27 * ramp(e), skew: -0.20 * ramp(e), centreX: 0.5 - 0.03 * ramp(e) }),
};

const detector = (type: ChallengeAction, withNeutral = true) => new ChallengeDetector(type, withNeutral ? NEUTRAL : undefined);

const maxPct = (r: Run) => Math.max(0, ...r.steps.map(x => Math.max(x.s.cue.left ?? 0, x.s.cue.right ?? 0)));

describe('a live person passes every action — at laptop AND phone frame rates', () => {
  for (const type of Object.keys(LIVE) as (keyof typeof LIVE)[]) {
    for (const fps of [3, 4, 5, 16, 30]) {
      it(`${type} @ ${fps} fps`, () => {
        const r = drive(detector(type), fps, LIVE[type]);
        expect(r.passed).toBe(true);
        // The relay's trajectory check floors peak ratios at 1 (recovery-challenge.ts).
        expect(r.peakRatio).toBeGreaterThanOrEqual(1);
        expect(r.steps.at(-1)!.s.cue.state).toBe('ok');
        expect(r.steps.at(-1)!.s.cue.left).toBe(100);
      });
    }
  }

  it('blink @ 16 fps (one sub-threshold frame after an open one)', () => {
    const r = drive(detector('blink'), 16, e => at({ ear: e >= 1000 && e < 1070 ? 0.20 : NEUTRAL.ear }));
    expect(r.passed).toBe(true);
    expect(r.peakRatio).toBeGreaterThanOrEqual(1);
  });
});

describe('a still photo passes nothing', () => {
  for (const type of ALL) {
    for (const fps of [3, 5, 16]) {
      it(`${type} @ ${fps} fps — 12 s of identical frames`, () => {
        expect(drive(detector(type), fps, () => at()).passed).toBe(false);
      });
    }
  }

  it('the still-photo case end-to-end through metricsOf (constant landmarks)', () => {
    const still = metricsOf(syntheticLandmarks(), { videoWidth: 640, videoHeight: 480 });
    for (const type of ALL) {
      // Neutral measured from the same photo, as calibration would have.
      const det = new ChallengeDetector(type, { ...still, earSd: 0.009 });
      expect(drive(det, 16, () => still).passed, type).toBe(false);
    }
  });

  it('a photo with eyes CLOSED fails close-eyes and blink: an open→closed transition is required', () => {
    const closed = () => at({ ear: NEUTRAL.ear - 0.06 });
    expect(drive(detector('close-eyes'), 16, closed).passed).toBe(false);
    expect(drive(detector('blink'), 16, () => at({ ear: NEUTRAL.ear * BLINK_DROP - 0.05 })).passed).toBe(false);
  });
});

describe('near misses and the wrong action do not pass', () => {
  const held = (over: Partial<FaceMetrics>) => (e: number) => (e > 500 ? at(over) : at());

  it('smile needs BOTH lift and width (a tilt lifts, a jaw drop neither)', () => {
    expect(drive(detector('smile'), 16, held({ lift: SMILE_LIFT_DELTA * 2 })).passed).toBe(false);
    expect(drive(detector('smile'), 16, held({ width: NEUTRAL.width + SMILE_WIDTH_DELTA * 2 })).passed).toBe(false);
    expect(drive(detector('smile'), 16, held({ open: 0.6 })).passed).toBe(false);
  });

  it('mouth-open just under its delta, and brows just under theirs', () => {
    expect(drive(detector('mouth-open'), 16, held({ open: NEUTRAL.open + MOUTH_OPEN_DELTA * 0.95 })).passed).toBe(false);
    expect(drive(detector('raise-brows'), 16, held({ brow: NEUTRAL.brow + BROW_DELTA * 0.95 })).passed).toBe(false);
  });

  it('a body SLIDE that fakes yaw is refused, and its bar is empty', () => {
    // Real apparent yaw from translation, but the face crosses the frame.
    const slide = held({ yaw: NEUTRAL.yaw + 0.27, skew: 0.2, centreX: 0.5 + CENTRE_DRIFT_MAX + 0.05 });
    const r = drive(detector('look-left'), 16, slide);
    expect(r.passed).toBe(false);
    expect(r.steps.at(-1)!.s.cue.label).toBe('Keep your head in place — turn, don\'t move');
    expect(maxPct(r)).toBe(0);
  });

  it('yaw signals that disagree in sign (perspective drift) never pass and never fill the bar', () => {
    const r = drive(detector('look-left'), 16, held({ yaw: NEUTRAL.yaw + 0.27, skew: -0.2 }));
    expect(r.passed).toBe(false);
    expect(maxPct(r)).toBe(0);
  });

  it('turn magnitude below the threshold on either signal does not pass', () => {
    expect(drive(detector('look-left'), 16, held({ yaw: NEUTRAL.yaw + YAW_DELTA * 0.95, skew: 0.3 })).passed).toBe(false);
    expect(drive(detector('look-left'), 16, held({ yaw: NEUTRAL.yaw + 0.3, skew: SKEW_DELTA * 0.95 })).passed).toBe(false);
  });

  it('acceptance is direction-agnostic: either turn passes either prompt (bar uses the sign)', () => {
    expect(drive(detector('look-right'), 16, LIVE['look-left']).passed).toBe(true);
  });
});

describe('SUSTAIN is wall-clock time, not frames', () => {
  it('a smile flickered for less than SUSTAIN_MS, repeatedly, never passes', () => {
    // 250 ms on, 250 ms off: every "on" run is shorter than 320 ms.
    const flicker = (e: number) => (Math.floor(e / 250) % 2 ? LIVE.smile(5000) : at());
    expect(drive(detector('smile'), 30, flicker).passed).toBe(false);
  });

  it('passes no earlier than SUSTAIN_MS after the condition first held', () => {
    for (const fps of [3, 5, 16, 30]) {
      const r = drive(detector('mouth-open'), fps, e => (e >= 1000 ? at({ open: 0.5 }) : at()));
      const firstMet = r.steps.find(x => x.s.kind === 'progress' && x.s.met)!.t;
      expect(r.passAt - firstMet, `${fps} fps`).toBeGreaterThanOrEqual(SUSTAIN_MS);
    }
  });

  it('turn hysteresis: a dip to HOLD_FRACTION keeps the hold; below it restarts', () => {
    const turnAt = (f: number) => at({ yaw: NEUTRAL.yaw + YAW_DELTA * f, skew: SKEW_DELTA * f });
    // Arm at 1.1×, then sag to 0.8× (inside the hold band) — still passes.
    const sag = drive(detector('look-left'), 16, e => (e < 500 ? at() : e < 600 ? turnAt(1.1) : turnAt(0.8)));
    expect(sag.passed).toBe(true);
    // Arm, then sag to 0.7× — below HOLD_FRACTION (0.75), the hold resets and never re-arms.
    expect(HOLD_FRACTION).toBe(0.75);
    const drop = drive(detector('look-left'), 16, e => (e < 500 ? at() : e < 600 ? turnAt(1.1) : turnAt(0.7)));
    expect(drop.passed).toBe(false);
  });
});

describe('rolling references are fed only by NON-action frames', () => {
  it('close-eyes: a slow 2 s descent does not drag the open-eye reference down after the eyes', () => {
    const det = detector('close-eyes');
    const margin = Math.max(3 * NEUTRAL.earSd, 0.018);
    let lowestRef = Infinity;
    const r = drive(det, 16, e => {
      lowestRef = Math.min(lowestRef, det.openEyeReference());
      const f = Math.max(0, Math.min(1, (e - 1000) / 2000));
      return at({ ear: NEUTRAL.ear - 0.04 * f });
    });
    expect(r.passed).toBe(true);
    // Only frames within 0.4 margin of the reference may feed it.
    expect(lowestRef).toBeGreaterThanOrEqual(NEUTRAL.ear - margin * 0.4 - 1e-9);
  });

  it('close-eyes at 3 fps with the same descent still passes (reference + fallback window)', () => {
    const r = drive(detector('close-eyes'), 3, e => at({ ear: NEUTRAL.ear - 0.04 * Math.max(0, Math.min(1, (e - 1000) / 2000)) }));
    expect(r.passed).toBe(true);
  });

  it('raise-brows: holding the raise cannot erase it (reference stays at rest)', () => {
    const det = detector('raise-brows');
    let highestRef = -Infinity;
    // Warm the reference with ~1.5 s of rest, then a slowly building raise.
    const r = drive(det, 16, e => {
      highestRef = Math.max(highestRef, det.browReference());
      return at({ brow: NEUTRAL.brow + 0.05 * ramp(e, 1500, 1500) });
    });
    expect(r.passed).toBe(true);
    // Fed only while within half a BROW_DELTA of the reference.
    expect(highestRef).toBeLessThan(NEUTRAL.brow + BROW_DELTA * 0.5);
  });

  it('raise-brows: a slow pitch drift at rest is followed, not mistaken for a raise', () => {
    // +0.03 over 6 s: close to a raise in total, but every frame stays near the
    // trailing reference, so the reference follows it.
    const r = drive(detector('raise-brows'), 16, e => at({ brow: NEUTRAL.brow + 0.03 * Math.min(1, e / 6000) }));
    expect(r.passed).toBe(false);
  });

  it('the open-eye reference window is OPEN_REF_MS long', () => {
    expect(OPEN_REF_MS).toBe(3000);
    expect(CLOSE_HOLD_MS).toBe(500);
    expect(MIN_HOLD_SAMPLES).toBe(4);
  });
});

describe('fallback calibration (no caller neutral)', () => {
  it('spends CALIBRATION_FRAMES frames calibrating by COUNT, then detects against its own neutral', () => {
    const det = detector('mouth-open', false);
    const r = drive(det, 5, e => (e >= 4000 ? at({ open: NEUTRAL.open + 0.3 }) : at()));
    const cal = r.steps.filter(x => x.s.kind === 'calibrating');
    expect(cal.length).toBe(CALIBRATION_FRAMES);
    expect(cal.every(x => x.s.cue.label === 'Relax your face')).toBe(true);
    expect(cal.at(-1)!.s.cue.left).toBe(100);
    expect(r.passed).toBe(true);
  });

  it('the first frames (the previous action\'s tail) do not become the neutral', () => {
    // 5 of the 10 calibration frames still mouth-open from the last action, then
    // rest. Undropped, the median of the 10 would be the tail (0.5) and a real
    // open from rest would read as a CLOSING; dropping the first 4 leaves 1 of 6.
    const det = detector('mouth-open', false);
    const r = drive(det, 10, e => (e < 500 ? at({ open: 0.5 }) : e < 2000 ? at() : at({ open: NEUTRAL.open + 0.3 })));
    expect(r.passed).toBe(true);
  });

  it('a still face after fallback calibration passes nothing (except raise-brows — see it.fails below)', () => {
    for (const type of ALL.filter(t => t !== 'raise-brows')) {
      expect(drive(detector(type, false), 16, () => at()).passed, type).toBe(false);
    }
  });

  // KNOWN (reported, not fixed in this move): the fallback calibration never
  // samples the brow, so `browNeutral` stays 0, the rolling reference starts at
  // 0, and no rest frame is ever within BROW_DELTA/2 of it to feed it — every
  // frame then reads as a full raise. Latent: both callers in ui/capture.ts pass
  // the setup `neutral`, so this path is unreached in the app today.
  it.fails('KNOWN: raise-brows with NO caller neutral is passed by a still face', () => {
    expect(drive(detector('raise-brows', false), 16, () => at()).passed).toBe(false);
  });
});

describe('bar vs test: the bar never reads full while the pass condition is false', () => {
  /** Random walk around neutral, deltas spanning ±1.5× each threshold, random fps. */
  function randomRun(type: ChallengeAction, seed: number): Run {
    const rnd = mulberry32(seed);
    const fps = 3 + rnd() * 27;
    const det = detector(type);
    let lift = 0, width = 0, open = 0, brow = 0, ear = 0, yaw = 0, skew = 0, cx = 0;
    const jitter = (v: number, scale: number) => Math.max(-1.5 * scale, Math.min(1.5 * scale, v + (rnd() - 0.5) * scale * 0.6));
    return drive(det, fps, () => {
      lift = jitter(lift, SMILE_LIFT_DELTA); width = jitter(width, SMILE_WIDTH_DELTA);
      open = jitter(open, MOUTH_OPEN_DELTA); brow = jitter(brow, BROW_DELTA);
      ear = jitter(ear, 0.03); yaw = jitter(yaw, YAW_DELTA); skew = jitter(skew, SKEW_DELTA);
      cx = jitter(cx, CENTRE_DRIFT_MAX);
      return at({
        lift: NEUTRAL.lift + lift, width: NEUTRAL.width + width, open: NEUTRAL.open + open,
        brow: NEUTRAL.brow + brow, ear: NEUTRAL.ear + ear, yaw: NEUTRAL.yaw + yaw,
        skew: NEUTRAL.skew + skew, centreX: NEUTRAL.centreX + cx,
      });
    }, 6000);
  }

  for (const type of ['smile', 'mouth-open', 'raise-brows', 'look-left', 'look-right'] as ChallengeAction[]) {
    it(`${type}: 300 random sequences — bar ≤ 99 unless passed, and a full bar implies the pass terms held`, () => {
      let sawFull = 0;
      for (let seed = 1; seed <= 300; seed++) {
        for (const { s } of randomRun(type, seed * 7919).steps) {
          if (s.kind !== 'progress') continue;
          expect(s.cue.left!).toBeLessThanOrEqual(99);
          expect(s.cue.right!).toBeLessThanOrEqual(99);
          expect(s.cue.left!).toBeGreaterThanOrEqual(0);
          if (s.progress >= 1) { sawFull++; expect(s.met, `seed ${seed}`).toBe(true); }
        }
      }
      // The property must actually have been exercised, or it proved nothing.
      expect(sawFull).toBeGreaterThan(0);
    });
  }

  it('close-eyes: 300 random sequences — bar ≤ 99 unless passed; once eyes were seen open, a full bar IS a pass', () => {
    // Here `met` is the pass itself (no separate sustain), so a full bar on a
    // non-pass frame would be the trap. The eyes-never-open case is the it.fails below.
    let passes = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = randomRun('close-eyes', seed * 104729);
      if (r.passed) passes++;
      r.steps.forEach(({ t, s }, i) => {
        if (s.kind !== 'progress') return;
        expect(s.cue.left!).toBeLessThanOrEqual(99);
        if (s.cue.label === 'Look at the camera') return;
        // Warm-up, before `held` can be true: see the it.fails on uncapped depth below.
        if (t < CLOSE_HOLD_MS || i < MIN_HOLD_SAMPLES) return;
        expect(s.progress, `seed ${seed} t=${t}`).toBeLessThan(1);
      });
    }
    // Exercised: enough random walks did reach the closure to pass.
    expect(passes).toBeGreaterThan(0);
  });

  it('every pass is preceded by SUSTAIN_MS of the condition holding (random sequences)', () => {
    for (const type of ['smile', 'mouth-open', 'raise-brows'] as ChallengeAction[]) {
      for (let seed = 1; seed <= 200; seed++) {
        const r = randomRun(type, seed * 31);
        if (!r.passed) continue;
        const prior = r.steps.filter(x => x.s.kind === 'progress' && x.s.met && x.t <= r.passAt - SUSTAIN_MS);
        expect(prior.length, `${type} seed ${seed}`).toBeGreaterThan(0);
      }
    }
  });

  // ── Known defects, REPORTED not fixed (this is a move refactor). `it.fails`
  // passes while the defect exists and starts failing once it is fixed — flip
  // it to `it` then.

  it.fails('KNOWN: close-eyes bar reads 99% for a closed-eyes PHOTO that can never pass (sawEyesOpen is not a bar term)', () => {
    const r = drive(detector('close-eyes'), 16, () => at({ ear: NEUTRAL.ear - 0.06 }));
    expect(r.passed).toBe(false);
    expect(maxPct(r)).toBeLessThan(99);
  });

  it.fails('KNOWN: blink bar reads 99% for a closed-eyes photo that can never pass (same gap)', () => {
    const r = drive(detector('blink'), 16, () => at({ ear: 0.15 }));
    expect(r.passed).toBe(false);
    expect(maxPct(r)).toBeLessThan(99);
  });

  it.fails('KNOWN: close-eyes bar can read full before the hold window exists — depth is uncapped, so it outweighs coverage < 1', () => {
    // Eyes open for 200 ms, then a deep closure: by ~440 ms depth ≈ 2 and
    // coverage ≈ 0.9, so the bar shows 99% while `held` is still false.
    const r = drive(detector('close-eyes'), 16, e => at({ ear: e < 200 ? NEUTRAL.ear : 0.20 }), 480);
    expect(r.passed).toBe(false);
    expect(maxPct(r)).toBeLessThan(99);
  });

  it.fails('KNOWN: close-eyes is passed by a 3-frame (~125 ms at 16 fps) deep closure — a blink — "held" is judged on the buffer span, which pre-closure open frames already satisfy', () => {
    // Frames at 2000, 2063, 2125 ms read 0.20 inside 2 s of open eyes; it passes at 2125.
    const r = drive(detector('close-eyes'), 16, e => at({ ear: e >= 2000 && e < 2190 ? 0.20 : NEUTRAL.ear }));
    expect(r.passed).toBe(false);
  });
});

describe('turn slide defence: which term binds (DERIVED from the constants)', () => {
  it('rotationDominates cannot bind once the face has stayed put: a drift ≤ CENTRE_DRIFT_MAX explains < YAW_DELTA·HOLD_FRACTION', () => {
    // The yaw a maximal allowed drift could explain, times the margin.
    const needed = ROTATION_MARGIN * TRANSLATION_YAW_GAIN * CENTRE_DRIFT_MAX;
    expect(needed).toBeLessThan(YAW_DELTA * HOLD_FRACTION);
  });
});
