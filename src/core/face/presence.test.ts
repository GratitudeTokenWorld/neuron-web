import { describe, it, expect } from 'vitest';
import { FACE_ABSENCE_LIMIT_MS, newPresenceGuard, markSeen, absenceBroken, faceCountVerdict, presenceSummary } from './presence';
import { noFaceMessage, DARK_LUMA, actionPrompt, actionGuide, turnSideOf, CHALLENGE_EXPRESSIONS, EXPRESSIONS_PER_RUN } from './cues';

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
    expect(g.stats).toEqual({ startedAt: 0, faces: 4, firstFaceMs: 2500, maxGapMs: 700 });
    expect(presenceSummary(g, 5000)).toBe('faces=4 first=2500ms maxgap=700ms limit=1000ms elapsed=5000ms');
    expect(presenceSummary(newPresenceGuard(1000, 0, false), 60_000)).toContain('first=never');
  });

  it('no guard never breaks (callers outside an enrollment)', () => {
    expect(absenceBroken(undefined, 1e12)).toBe(false);
  });
});

describe('capture cue strings (e2e and docs grep these)', () => {
  it('words a dark miss only below DARK_LUMA, and never when luma is unmeasurable', () => {
    expect(DARK_LUMA).toBe(45);
    expect(noFaceMessage(44.9, 'Show your face')).toBe('Too dark, add more light.');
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
