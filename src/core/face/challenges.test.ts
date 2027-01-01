import { describe, it, expect } from 'vitest';
import {
  ChallengeDetector, CALIBRATION_FRAMES, SUSTAIN_MS, CLOSE_HOLD_MS, OPEN_REF_MS,
  YAW_DELTA, SKEW_DELTA, HOLD_FRACTION, BROW_DELTA, SMILE_LIFT_DELTA, SMILE_WIDTH_DELTA,
  MOUTH_OPEN_DELTA, CENTRE_DRIFT_MAX, TRANSLATION_YAW_GAIN, ROTATION_MARGIN, BLINK_DROP,
} from './challenges';
import { MIN_HOLD_SAMPLES } from '../eye-hold';
import { TURN_BACK, TURN_IN_PLACE, type ChallengeAction } from './cues';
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
        // A pass means every signal reached its threshold.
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
    const slide = held({ yaw: NEUTRAL.yaw + TRANSLATION_YAW_GAIN * (CENTRE_DRIFT_MAX + 0.12), skew: 0.2, centreX: 0.5 + CENTRE_DRIFT_MAX + 0.12 });
    const r = drive(detector('look-left'), 16, slide);
    expect(r.passed).toBe(false);
    expect(r.steps.at(-1)!.s.cue.label).toBe(TURN_IN_PLACE);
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

  it('a slight turn (measured 0.045-0.084) stays far from passing, however easy the turn is made', () => {
    expect(drive(detector('look-left'), 16, held({ yaw: NEUTRAL.yaw + 0.084, skew: 0.084 * 1.4 })).passed).toBe(false);
    expect(YAW_DELTA * HOLD_FRACTION).toBeGreaterThan(0.084 * 1.5);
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

  it('raise-brows hysteresis: a raise that wavers just under the line passes; one that never reaches it does not', () => {
    for (const fps of [4, 16]) {
      const waver = (top: number) => drive(detector('raise-brows'), fps, e =>
        at({ brow: NEUTRAL.brow + (e < 1500 ? 0 : BROW_DELTA * (Math.floor(e / 300) % 2 ? top : 0.85)) }));
      expect(waver(1.35).passed, `${fps}`).toBe(true);
      expect(waver(0.95).passed, `${fps}`).toBe(false);
    }
  });
});

describe('a face lost by turning too far (2026-12-26)', () => {
  const turnedBy = (f: number, over = {}) => at({ yaw: NEUTRAL.yaw + YAW_DELTA * f, skew: SKEW_DELTA * f, ...over });
  const lostAfter = (f: number, over = {}, type: ChallengeAction = 'look-left') => {
    const det = detector(type);
    det.step(at(), 0);
    det.step(turnedBy(f, over), 300);
    return Array.from({ length: 5 }, () => det.missed()).findIndex(c => c?.label === TURN_BACK) + 1;
  };

  it('is told to turn back on the second missed frame, or the fourth when no turn was seen', () => {
    expect(lostAfter(1.2)).toBe(2);
    expect(lostAfter(0.7)).toBe(2);
    expect(lostAfter(0.3)).toBe(4);
    // A wide turn also carries the eyes sideways: still told, though such a frame cannot pass.
    expect(lostAfter(1.2, { centreX: 0.5 + CENTRE_DRIFT_MAX + 0.05 })).toBe(2);
  });

  it('a camera that drops every other frame never sends someone back out of a good turn', () => {
    const det = detector('look-left');
    det.step(at(), 0);
    for (let t = 200; t < 1000; t += 200) {
      expect(det.missed()).toBeNull();
      if (det.step(turnedBy(1.1), t).kind === 'pass') return;
    }
    throw new Error('the turn did not pass');
  });

  it('only turns say it, and the arrow points back', () => {
    for (const type of ['smile', 'close-eyes', 'raise-brows', 'mouth-open'] as const) expect(lostAfter(1.2, {}, type)).toBe(0);
    const det = detector('look-left');
    det.step(turnedBy(1.2), 0);
    det.missed();
    expect(det.missed()!.dir).toBe('right');
  });

  it('frames without a face never pass the turn: it takes a face seen turned at both ends of the hold', () => {
    const det = detector('look-left');
    det.step(at(), 0);
    expect(det.step(turnedBy(1.1), 300).kind).toBe('progress');
    for (let i = 0; i < 4; i++) det.missed();
    expect(det.step(at(), 1800).kind).toBe('progress');
    expect(det.step(turnedBy(1.1), 2100).kind).toBe('progress');
    expect(det.step(turnedBy(0.9), 2500).kind).toBe('pass');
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

  it('a still face after fallback calibration passes nothing', () => {
    for (const type of ALL) {
      for (const fps of [3, 16]) {
        expect(drive(detector(type, false), fps, () => at()).passed, `${type} @ ${fps}`).toBe(false);
      }
    }
  });

  // Was a KNOWN defect (it.fails until fixed): the fallback calibration never
  // sampled the brow, so `browNeutral` stayed 0, the rolling reference started
  // at 0, no rest frame was ever within BROW_DELTA/2 of it to feed it, and
  // every frame read as a full raise. Latent in the app (both callers in
  // ui/capture.ts pass the setup `neutral`).
  it('raise-brows with NO caller neutral: a still face fails, a real raise passes', () => {
    expect(drive(detector('raise-brows', false), 16, () => at()).passed).toBe(false);
    for (const fps of [3, 16]) {
      expect(drive(detector('raise-brows', false), fps, e => at({ brow: NEUTRAL.brow + 0.05 * ramp(e, 4000) })).passed, `${fps}`).toBe(true);
    }
  });
});

describe('bar vs test: the bar never reads full while the pass condition is false', () => {
  /** Random walk around neutral, deltas spanning ±1.5× each threshold, random fps. */
  function randomRun(type: ChallengeAction, seed: number, ear0 = 0, earScale = 0.03): Run {
    const rnd = mulberry32(seed);
    const fps = 3 + rnd() * 27;
    const det = detector(type);
    let lift = 0, width = 0, open = 0, brow = 0, ear = ear0, yaw = 0, skew = 0, cx = 0;
    const jitter = (v: number, scale: number) => Math.max(-1.5 * scale, Math.min(1.5 * scale, v + (rnd() - 0.5) * scale * 0.6));
    return drive(det, fps, () => {
      lift = jitter(lift, SMILE_LIFT_DELTA); width = jitter(width, SMILE_WIDTH_DELTA);
      open = jitter(open, MOUTH_OPEN_DELTA); brow = jitter(brow, BROW_DELTA);
      ear = jitter(ear, earScale); yaw = jitter(yaw, YAW_DELTA); skew = jitter(skew, SKEW_DELTA);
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

  for (const type of ['close-eyes', 'blink'] as ChallengeAction[]) {
    it(`${type}: 300 random sequences — on EVERY non-pass frame the bar is < 1, warm-up and eyes-never-open included`, () => {
      // Here `met` is the pass itself (no separate sustain), so a full bar on a
      // non-pass frame would be the trap. No frames are excused: not the
      // warm-up before `held` can be true, not "Look at the camera".
      let passes = 0, nearFull = 0;
      for (let seed = 1; seed <= 300; seed++) {
        // Half the walks start with the eyes CLOSED (a closed-eyes photo's
        // reading), so the eyes-never-open case is exercised too.
        // Blink needs a 20% EAR drop, so its walk spans wider.
        const scale = type === 'blink' ? 0.06 : 0.03;
        const r = randomRun(type, seed * 104729, seed % 2 ? 0 : -1.5 * scale, scale);
        if (r.passed) passes++;
        r.steps.forEach(({ t, s }) => {
          if (s.kind !== 'progress') return;
          expect(s.cue.left!).toBeLessThanOrEqual(99);
          expect(s.cue.left!).toBeGreaterThanOrEqual(0);
          expect(s.progress, `seed ${seed} t=${t}`).toBeLessThan(1);
          if (s.progress >= 0.9) nearFull++;
        });
      }
      // Exercised: walks did reach the closure, and the bar did get near full.
      expect(passes).toBeGreaterThan(0);
      expect(nearFull).toBeGreaterThan(0);
    });
  }

  it('close-eyes: the bar cannot exceed its time term — at most closure-span / CLOSE_HOLD_MS', () => {
    for (const fps of [3, 5, 16, 30]) {
      const det = detector('close-eyes');
      const r = drive(det, fps, e => at({ ear: e < 1000 ? NEUTRAL.ear : NEUTRAL.ear - 0.06 }), 3000);
      for (const { t, s } of r.steps) {
        if (s.kind !== 'progress' || t < 1000) continue;
        // The first frame at/after 1000 ms opens the closure, so its span is ≤ t − 1000.
        expect(s.progress, `${fps} fps t=${t}`).toBeLessThanOrEqual((t - 1000) / CLOSE_HOLD_MS + 1e-9);
      }
      expect(r.passed, `${fps} fps`).toBe(true);
    }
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

  // ── Formerly KNOWN defects, pinned with `it.fails` until fixed. Each was
  // checked to fail again with its fix reverted.

  it('close-eyes bar stays empty for a closed-eyes PHOTO that can never pass (eyes-seen-open is a bar term)', () => {
    const r = drive(detector('close-eyes'), 16, () => at({ ear: NEUTRAL.ear - 0.06 }));
    expect(r.passed).toBe(false);
    expect(maxPct(r)).toBeLessThan(99);
    expect(maxPct(r)).toBe(0);
  });

  it('blink bar stays empty for a closed-eyes photo that can never pass (same gap)', () => {
    const r = drive(detector('blink'), 16, () => at({ ear: 0.15 }));
    expect(r.passed).toBe(false);
    expect(maxPct(r)).toBeLessThan(99);
    expect(maxPct(r)).toBe(0);
  });

  it('close-eyes bar cannot read full before the hold exists — depth is capped, so it cannot outweigh coverage < 1', () => {
    // Eyes open for 200 ms, then a deep closure: depth ≈ 2 used to beat
    // coverage ≈ 0.9 and show 99% by ~440 ms while `held` was still false.
    const r = drive(detector('close-eyes'), 16, e => at({ ear: e < 200 ? NEUTRAL.ear : 0.20 }), 480);
    expect(r.passed).toBe(false);
    expect(maxPct(r)).toBeLessThan(99);
  });

  it('close-eyes is NOT passed by a deep blink at any frame rate — "held" is the closure span itself', () => {
    // The original case: 16 fps frames at 2000, 2063, 2125 ms read 0.20 inside
    // 2 s of open eyes, and it passed at 2125.
    expect(drive(detector('close-eyes'), 16, e => at({ ear: e >= 2000 && e < 2190 ? 0.20 : NEUTRAL.ear })).passed).toBe(false);
    for (const fps of [3, 4, 5, 16, 30]) {
      for (const ms of [125, 300, 450]) {
        for (const start of [2000, 2111, 2250]) {
          const blink = (e: number) => at({ ear: e >= start && e < start + ms ? 0.20 : NEUTRAL.ear });
          expect(drive(detector('close-eyes'), fps, blink).passed, `${fps} fps, ${ms} ms at ${start}`).toBe(false);
        }
      }
      // Repeated blinks at a brisk natural rate (~150 ms every 1.5 s) for 12 s: never a hold.
      // (Not covered: eyes alternating closed/open on ALTERNATE frames — at 3 fps a
      // 700 ms blink cadence aliases into that. The one-open-frame debounce
      // (OPEN_FRAMES_TO_END_CLOSURE) tolerates it, and so did the code before
      // this fix; it needs live eyes, not a photo.)
      const blinking = (e: number) => at({ ear: e > 1000 && e % 1500 < 150 ? 0.20 : NEUTRAL.ear });
      expect(drive(detector('close-eyes'), fps, blinking).passed, `${fps} fps repeated`).toBe(false);
    }
  });

  it('close-eyes: one noisy open frame mid-hold does not restart the closure', () => {
    // 16 fps, eyes closed from 1000 ms, a single clearly-open frame at ~1250 ms.
    const r = drive(detector('close-eyes'), 16, e => at({ ear: e >= 1000 && !(e >= 1240 && e < 1300) ? NEUTRAL.ear - 0.04 : NEUTRAL.ear }));
    expect(r.passed).toBe(true);
    expect(r.passAt).toBeLessThan(1700);
  });
});

describe('blink peak ratio', () => {
  it('reports the ratio of the deepest closure frame, ≥ 1', () => {
    const closedBelow = NEUTRAL.ear * BLINK_DROP;
    const r = drive(detector('blink'), 16, e => at({ ear: e >= 1000 && e < 1070 ? 0.20 : NEUTRAL.ear }));
    expect(r.passed).toBe(true);
    expect(r.peakRatio).toBeCloseTo((NEUTRAL.ear - 0.20) / (NEUTRAL.ear - closedBelow), 9);
    expect(r.peakRatio).toBeGreaterThanOrEqual(1);
  });
});

describe('turn slide defence: which term binds (DERIVED from the constants)', () => {
  it('within CENTRE_DRIFT_MAX alone rotationDominates cannot bind: a drift ≤ CENTRE_DRIFT_MAX explains < YAW_DELTA·HOLD_FRACTION', () => {
    // The yaw a maximal allowed drift could explain, times the margin.
    const needed = ROTATION_MARGIN * TRANSLATION_YAW_GAIN * CENTRE_DRIFT_MAX;
    expect(needed).toBeLessThan(YAW_DELTA * HOLD_FRACTION);
  });

  it('the drift at which rotationDominates would first refuse a passing turn is ~0.20 (0.15 held), far past CENTRE_DRIFT_MAX', () => {
    const bindsAt = YAW_DELTA / (ROTATION_MARGIN * TRANSLATION_YAW_GAIN);
    expect(bindsAt).toBeCloseTo(0.199, 3);
    expect(bindsAt * HOLD_FRACTION).toBeCloseTo(0.149, 3);
    expect(bindsAt * HOLD_FRACTION).toBeGreaterThan(CENTRE_DRIFT_MAX);
  });
});

describe('the head turn in the judge\'s log: had they moved before it, or did the turn carry the face?', () => {
  const turned = (k: number, centreX: number) => at({ yaw: NEUTRAL.yaw + YAW_DELTA * k, skew: SKEW_DELTA * k, centreX });

  it('someone who moved between setup and the turn starts past the limit', () => {
    const det = detector('look-left');
    expect(drive(det, 4, e => (e < 500 ? at({ centreX: 0.74 }) : turned(1.5, 0.76))).passed).toBe(false);
    expect(det.turnText()).toBe('face0.300 start0.240 far1.50@0.260 inplace0.00');
  });

  it('someone whose turn carried the face starts in place and drifts at the furthest point', () => {
    const det = detector('look-left');
    expect(drive(det, 4, e => (e < 500 ? at() : e < 750 ? turned(0.8, 0.55) : turned(2, 0.75))).passed).toBe(false);
    expect(det.turnText()).toBe('face0.300 start0.000 far2.00@0.250 inplace0.80');
  });

  it('is there for a turn that passed, and empty for every other action', () => {
    const det = detector('look-left');
    expect(drive(det, 8, LIVE['look-left']).passed).toBe(true);
    expect(det.turnText()).toMatch(/^face0\.300 start0\.000 far1\.\d\d@0\.0\d\d inplace1\.\d\d$/);
    const smile = detector('smile');
    drive(smile, 8, LIVE.smile);
    expect(smile.turnText()).toBe('');
  });
});
