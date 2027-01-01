import { describe, it, expect } from 'vitest';
import {
  FACE_ABSENCE_LIMIT_MS, FACE_ABSENCE_LIMIT_FRAMES, FACE_ABSENCE_CEILING_MS,
  newPresenceGuard, newFramePresenceGuard, markSeen, markMissed, absence, absenceBroken, noFaceCueDue, NO_FACE_CUE_HOLD_MS, NO_FACE_CUE_FRAMES, faceCountVerdict, presenceSummary, type PresenceGuard,
} from './presence';
import { mulberry32 } from './fixtures.test-util';
import { noFaceMessage, DARK_LUMA, TOO_DARK, actionPrompt, actionGuide, turnSideOf, CHALLENGE_EXPRESSIONS, EXPRESSIONS_PER_RUN } from './cues';

describe('one face, or abort', () => {
  it('more than one detection is ALWAYS multi — never "pick the best"', () => {
    for (const n of [2, 3, 10]) expect(faceCountVerdict(n)).toBe('multi');
    expect(faceCountVerdict(1)).toBe('one');
    expect(faceCountVerdict(0)).toBe('none');
  });
});

describe('presence continuity', () => {
  it('1000 ms: too short to swap a phone/print in front of the lens', () => {
    expect(FACE_ABSENCE_LIMIT_MS).toBe(1000);
  });

  it('breaks only past the limit, and then latches for good', () => {
    const g = newPresenceGuard(FACE_ABSENCE_LIMIT_MS, 0);
    expect(absenceBroken(g, 1000)).toBe(false);   // exactly the limit is still allowed
    expect(absenceBroken(g, 1001)).toBe(true);
    markSeen(g, 1002);                            // a face reappearing cannot salvage it
    expect(absenceBroken(g, 1003)).toBe(true);
    expect(g.lost).toBe(true);
  });

  it('being seen resets the gap', () => {
    const g = newPresenceGuard(1000, 0);
    for (let t = 0; t <= 10_000; t += 900) { expect(absenceBroken(g, t)).toBe(false); markSeen(g, t); }
  });

  it('an unarmed guard ignores a slow first detection, then counts exactly as before', () => {
    // First inference on a phone costs 1-3 s (model warm-up): no absence before a face.
    const g = newPresenceGuard(1000, 0, false);
    expect(absenceBroken(g, 3000)).toBe(false);
    markSeen(g, 3000);                            // the first face arms it
    expect(absenceBroken(g, 4000)).toBe(false);
    expect(absenceBroken(g, 4001)).toBe(true);    // a swap after that is caught as ever
  });

  it('records the time to the first face and the longest gap between two', () => {
    const g = newPresenceGuard(1000, 0, false);
    markSeen(g, 2500); markSeen(g, 2600); markSeen(g, 3300); markSeen(g, 3400);
    expect(g.stats).toEqual({ startedAt: 0, faces: 4, firstFaceMs: 2500, maxGapMs: 700, maxMissRun: 0 });
    expect(presenceSummary(g, 5000)).toBe('faces=4 first=2500ms maxgap=700ms limit=1000ms elapsed=5000ms');
    expect(presenceSummary(newPresenceGuard(1000, 0, false), 60_000)).toContain('first=never');
  });

  it('no guard never breaks (callers outside an enrollment)', () => {
    expect(absenceBroken(undefined, 1e12)).toBe(false);
  });
});

/**
 * Drives a guard as a detector loop does: a frame every `intervalMs` (jittered), each one a face or a miss.
 * Returns the frame at which continuity broke, or -1.
 */
function drive(g: PresenceGuard, frames: number, intervalMs: () => number, isFace: (i: number) => boolean, t0 = 0): number {
  let t = t0;
  for (let i = 0; i < frames; i++) {
    t += intervalMs();
    if (isFace(i)) markSeen(g, t); else markMissed(g);
    if (absenceBroken(g, t)) return i;
  }
  return -1;
}

describe('presence at the relay frame rate (T1 2026-12-20: every real-camera session failed "presence")', () => {
  // MEASURED on both relays: 365–572 ms between analysed frames, 55–83% of frames with a face.
  const relayInterval = (rnd: () => number) => () => 300 + Math.round(rnd() * 270);
  const sporadic = (rnd: () => number, hit: number) => (i: number) => i === 0 || rnd() < hit;

  it('the clock-only guard fails an honest session at ~3 frames/s with sporadic misses (the defect)', () => {
    const rnd = mulberry32(7);
    const g = newPresenceGuard(FACE_ABSENCE_LIMIT_MS, 0, false);
    const broke = drive(g, 150, relayInterval(rnd), sporadic(rnd, 0.7));
    expect(broke).toBeGreaterThan(0);
    expect(broke).toBeLessThan(150);
  });

  it('the frame guard keeps the same honest session, at every hit rate T1 measured', () => {
    for (const [seed, hit] of [[7, 0.7], [8, 0.55], [9, 0.66], [10, 0.83]] as const) {
      const rnd = mulberry32(seed);
      const g = newFramePresenceGuard(0);
      expect(drive(g, 150, relayInterval(rnd), sporadic(rnd, hit)), `seed ${seed} hit ${hit}`).toBe(-1);
      expect(g.stats.maxMissRun).toBeLessThan(FACE_ABSENCE_LIMIT_FRAMES);
    }
  });

  it('a face really gone still breaks it: FACE_ABSENCE_LIMIT_FRAMES misses past the clock limit', () => {
    const g = newFramePresenceGuard(0);
    markSeen(g, 0);
    let t = 0;
    for (let i = 1; i < FACE_ABSENCE_LIMIT_FRAMES; i++) { t += 400; markMissed(g); expect(absenceBroken(g, t)).toBe(false); }
    t += 400; markMissed(g);
    expect(absenceBroken(g, t)).toBe(true);             // the 10th miss, 4 s gone
    markSeen(g, t + 1);
    expect(absenceBroken(g, t + 2)).toBe(true);         // latched
  });

  it('absence() says the same without latching, and names the hard end', () => {
    const g = newFramePresenceGuard(0);
    expect(absence(g, 1e9)).toBe('none');               // before any face
    markSeen(g, 0);
    for (let i = 0; i < FACE_ABSENCE_LIMIT_FRAMES; i++) markMissed(g);
    expect(absence(g, FACE_ABSENCE_LIMIT_MS)).toBe('none');
    expect(absence(g, FACE_ABSENCE_LIMIT_MS + 1)).toBe('limit');
    expect(absence(g, FACE_ABSENCE_CEILING_MS + 1)).toBe('ceiling');
    expect(g.lost).toBe(false);
    markSeen(g, 7000);
    expect(absence(g, 7001)).toBe('none');
    expect(absence(undefined)).toBe('none');
  });

  it('at the browser rate the clock still binds: no longer than the old 1000 ms', () => {
    const g = newFramePresenceGuard(0);
    markSeen(g, 0);
    let t = 0, broke = -1;
    for (let i = 1; i <= 30 && broke < 0; i++) { t += 90; markMissed(g); if (absenceBroken(g, t)) broke = t; }
    expect(broke).toBeGreaterThan(FACE_ABSENCE_LIMIT_MS);
    expect(broke).toBeLessThanOrEqual(FACE_ABSENCE_LIMIT_MS + 90);
  });

  it('a stream slowed to a trickle cannot stretch the gap past the ceiling', () => {
    const g = newFramePresenceGuard(0);
    markSeen(g, 0);
    markMissed(g); markMissed(g);
    expect(absenceBroken(g, FACE_ABSENCE_CEILING_MS)).toBe(false);
    expect(absenceBroken(g, FACE_ABSENCE_CEILING_MS + 1)).toBe(true);
  });

  it('misses before the first face count for nothing (setup has its own deadline)', () => {
    const g = newFramePresenceGuard(0);
    for (let i = 0; i < 50; i++) markMissed(g);
    expect(absenceBroken(g, 30_000)).toBe(false);
    markSeen(g, 30_000);
    expect(g.missRun).toBe(0);
    expect(g.stats.maxMissRun).toBe(0);
  });

  it('the summary names the no-face run in ms AND frames, and the open gap of a lost guard', () => {
    const g = newFramePresenceGuard(0);
    markSeen(g, 1000);
    for (let i = 0; i < 10; i++) markMissed(g);
    absenceBroken(g, 5000);
    expect(presenceSummary(g, 5000)).toBe(
      'faces=1 first=1000ms maxgap=0ms missrun=10f nowmiss=10f openGap=4000ms limit=1000ms+10f ceiling=6000ms elapsed=5000ms lost');
  });
});

describe('setup keeps its instruction through a blurred frame (no "Show your face" flicker)', () => {
  it('at the relay rate: one or two misses keep the cue, the third (and > hold) shows it — long before the session ends', () => {
    const g = newFramePresenceGuard(0);
    markSeen(g, 0);
    let t = 0;
    for (let i = 1; i < NO_FACE_CUE_FRAMES; i++) { t += 572; markMissed(g); expect(noFaceCueDue(g, t)).toBe(false); }
    t += 365; markMissed(g);
    expect(noFaceCueDue(g, t)).toBe(true);
    expect(absenceBroken(g, t)).toBe(false);
    expect(NO_FACE_CUE_FRAMES).toBeLessThan(FACE_ABSENCE_LIMIT_FRAMES);
    expect(NO_FACE_CUE_HOLD_MS).toBeGreaterThan(572);   // the longest relay frame interval measured
  });

  it('at the browser rate: time alone, as before the hold existed past 700 ms', () => {
    const g = newPresenceGuard(FACE_ABSENCE_LIMIT_MS, 0);
    markSeen(g, 0);
    expect(noFaceCueDue(g, NO_FACE_CUE_HOLD_MS)).toBe(false);
    expect(noFaceCueDue(g, NO_FACE_CUE_HOLD_MS + 1)).toBe(true);
    expect(NO_FACE_CUE_HOLD_MS).toBeLessThan(FACE_ABSENCE_LIMIT_MS);   // the warning comes before the end
  });

  it('before any face there is nothing to keep: the cue shows', () => {
    expect(noFaceCueDue(newFramePresenceGuard(0, false), 0)).toBe(true);
    expect(noFaceCueDue(undefined)).toBe(true);
  });
});

describe('capture cue strings (e2e and docs grep these)', () => {
  it('words a dark miss only below DARK_LUMA, and never when luma is unmeasurable', () => {
    expect(DARK_LUMA).toBe(45);
    expect(noFaceMessage(44.9, 'Show your face')).toBe(TOO_DARK);
    expect(noFaceMessage(45, 'Show your face')).toBe('Show your face');
    expect(noFaceMessage(-1, 'Show your face')).toBe('Show your face');
  });

  it('prompts, guides and turn sides are unchanged', () => {
    expect(actionPrompt('blink')).toBe('Blink');
    expect(actionPrompt('smile')).toBe('Smile');
    expect(actionPrompt('mouth-open')).toBe('Open your mouth');
    expect(actionPrompt('raise-brows')).toBe('Raise your eyebrows');
    expect(actionPrompt('close-eyes')).toBe('Close your eyes');
    expect(actionPrompt('look-left')).toBe('Turn head left');
    expect(actionPrompt('look-right')).toBe('Turn head right');
    expect(actionGuide('close-eyes')).toBe('eyes');
    expect(actionGuide('mouth-open')).toBe('mouth');
    expect(actionGuide('raise-brows')).toBe('brow');
    expect(actionGuide('look-right')).toBe('turn');
    expect(turnSideOf('look-right')).toBe('right');
    expect(turnSideOf('look-left')).toBe('left');
  });

  it('enrollment demands all four expressions (with the turn: 120 orderings)', () => {
    expect([...CHALLENGE_EXPRESSIONS]).toEqual(['smile', 'mouth-open', 'raise-brows', 'close-eyes']);
    expect(EXPRESSIONS_PER_RUN).toBe(4);
  });
});
