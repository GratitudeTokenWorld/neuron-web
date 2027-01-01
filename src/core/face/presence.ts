// ──── Presence continuity (anti-swap) and the one-face rule ────
//
// Pure: the clock is a parameter (defaulting to Date.now()) so continuity can
// be tested without waiting, and the detection-count verdict is a function of
// a number, not of face-api.

/**
 * Longest gap with NO detected face before an enrollment is void. 1000 ms at
 * ~80–100 ms per sample tolerates ~10 misses (blur, dropped frames) but is too
 * short to swap a phone/print in front of the lens; 2000 ms was enough to swap.
 */
export const FACE_ABSENCE_LIMIT_MS = 1000;

/**
 * The same limit in analysed frames: what 1000 ms tolerated at the browser's
 * ~80–100 ms a sample (DERIVED: 1000 / ~90 ≈ 10–12 misses). A clock-only limit
 * silently needs a frame rate (CLAUDE.md): on the relay a frame costs 230–237 ms
 * to detect and arrives every 365–572 ms (MEASURED, T1 2026-12-20), so 1000 ms
 * was 2–3 misses and every real-camera session failed. Where a guard counts
 * frames, BOTH must be exceeded; the clock alone still binds a fast detector.
 */
export const FACE_ABSENCE_LIMIT_FRAMES = 10;
/**
 * Hard ceiling on a gap whatever the frame count, so a stream that slows to a
 * trickle cannot stretch the frame rule without bound: 10 frames at the slowest
 * relay interval seen (572 ms, MEASURED) ≈ 5.7 s, rounded up. Not what binds
 * identity — the sweep-frame identity gate does (session.ts) — a backstop.
 */
export const FACE_ABSENCE_CEILING_MS = 6000;

/**
 * Continuity across a whole enrollment, so the live face that passed the
 * challenges cannot be swapped for a photo at capture. Shared by reference
 * across stages so the gaps between them — where a swap happens — are measured too.
 */
export interface PresenceGuard {
  lastSeenAt: number;
  maxAbsenceMs: number;
  /**
   * 0 = clock only (the browser, which samples fast). >0: also require this many
   * consecutive analysed frames without a face (`markMissed`), up to `ceilingMs`.
   */
  maxMissFrames: number;
  ceilingMs: number;
  /** Consecutive analysed frames without a face since the last one seen. */
  missRun: number;
  /** Latched: once continuity breaks the enrollment cannot be salvaged. */
  lost: boolean;
  /**
   * The clock runs only once a face has been seen: a swap needs a face to swap
   * out, and a slow first detection (model warm-up on a phone) is not an absence.
   * Before it, setup's own deadline applies.
   */
  armed: boolean;
  /** Tuning data for FACE_ABSENCE_LIMIT_MS, logged with every outcome (presenceSummary). */
  stats: { startedAt: number; faces: number; firstFaceMs: number; maxGapMs: number; maxMissRun: number };
}

export function newPresenceGuard(
  maxAbsenceMs = FACE_ABSENCE_LIMIT_MS, now = Date.now(), armed = true, maxMissFrames = 0, ceilingMs = FACE_ABSENCE_CEILING_MS,
): PresenceGuard {
  return {
    lastSeenAt: now, maxAbsenceMs, maxMissFrames, ceilingMs, missRun: 0, lost: false, armed,
    stats: { startedAt: now, faces: 0, firstFaceMs: -1, maxGapMs: 0, maxMissRun: 0 },
  };
}

/** A guard for a detector that runs at a few frames a second (the relay judge): the frame AND the clock limit. */
export function newFramePresenceGuard(now = Date.now(), armed = false): PresenceGuard {
  return newPresenceGuard(FACE_ABSENCE_LIMIT_MS, now, armed, FACE_ABSENCE_LIMIT_FRAMES, FACE_ABSENCE_CEILING_MS);
}

export function markSeen(guard?: PresenceGuard, now = Date.now()): void {
  if (!guard) return;
  const st = guard.stats;
  if (st.faces === 0) st.firstFaceMs = now - st.startedAt;
  else st.maxGapMs = Math.max(st.maxGapMs, now - guard.lastSeenAt);
  st.faces++;
  guard.lastSeenAt = now;
  guard.missRun = 0;
  guard.armed = true;
}

/** An analysed frame (or a wait in which none came) without exactly one face. Counts only once armed. */
export function markMissed(guard?: PresenceGuard): void {
  if (!guard || !guard.armed) return;
  guard.missRun++;
  guard.stats.maxMissRun = Math.max(guard.stats.maxMissRun, guard.missRun);
}

/**
 * How long a face may be missing before setup's cue changes to "Show your face". A single missed frame (motion
 * blur) used to flip the cue for one frame and back — a flicker. Above the longest interval between two analysed
 * frames on the relay (572 ms, MEASURED T1 2026-12-20) so one miss never shows it.
 */
export const NO_FACE_CUE_HOLD_MS = 700;
/**
 * With a frame-counting guard (the relay), also this many consecutive misses: at 365–572 ms a frame one miss is
 * already a 0.7–1.1 s gap, so time alone would still flicker. 3 frames ≈ 1.1–1.7 s, well inside the
 * FACE_ABSENCE_LIMIT_FRAMES (10) that ends the session, so the warning always comes first.
 */
export const NO_FACE_CUE_FRAMES = 3;

/**
 * Whether a no-face frame should replace the current cue with "Show your face". Cue text only: continuity is
 * judged by `absenceBroken`, unchanged. Before the first face there is no instruction to keep, so: yes.
 */
export function noFaceCueDue(guard?: PresenceGuard, now = Date.now()): boolean {
  if (!guard || !guard.armed) return true;
  if (now - guard.lastSeenAt <= NO_FACE_CUE_HOLD_MS) return false;
  return guard.maxMissFrames <= 0 || guard.missRun >= NO_FACE_CUE_FRAMES;
}

/**
 * How long the face has been gone, against the limits, WITHOUT latching: 'limit' = continuity is broken, 'ceiling' =
 * past the hard end as well (frame-counting guards only). Setup on the relay starts over on the first and ends on the second.
 */
export function absence(guard?: PresenceGuard, now = Date.now()): 'none' | 'limit' | 'ceiling' {
  if (!guard || !guard.armed) return 'none';
  const gap = now - guard.lastSeenAt;
  if (guard.maxMissFrames <= 0) return gap > guard.maxAbsenceMs ? 'limit' : 'none';
  if (gap > guard.ceilingMs) return 'ceiling';
  return gap > guard.maxAbsenceMs && guard.missRun >= guard.maxMissFrames ? 'limit' : 'none';
}

/** True when the face has been gone too long (latches `lost`). Never before the first face. */
export function absenceBroken(guard?: PresenceGuard, now = Date.now()): boolean {
  if (!guard || !guard.armed) return false;
  if (absence(guard, now) !== 'none') guard.lost = true;
  return guard.lost;
}

/** One log line of counts and times — no identity, no image. */
export function presenceSummary(guard: PresenceGuard, now = Date.now()): string {
  const st = guard.stats;
  // While lost (or still missing), the open gap is the longest one: it never got a closing markSeen.
  const open = guard.armed && st.faces > 0 ? now - guard.lastSeenAt : 0;
  const frames = guard.maxMissFrames > 0
    ? ` missrun=${Math.max(st.maxMissRun, guard.missRun)}f nowmiss=${guard.missRun}f openGap=${open}ms limit=${guard.maxAbsenceMs}ms+${guard.maxMissFrames}f ceiling=${guard.ceilingMs}ms`
    : ` limit=${guard.maxAbsenceMs}ms`;
  return `faces=${st.faces} first=${st.firstFaceMs < 0 ? 'never' : `${st.firstFaceMs}ms`} maxgap=${st.maxGapMs}ms${frames} elapsed=${now - st.startedAt}ms${guard.lost ? ' lost' : ''}`;
}

/**
 * Exactly one face, or nothing. `detectSingleFace` returns the highest-scoring
 * face, which let a photo held beside a live head supply the enrolled descriptor
 * (reported). Callers branch on this: `multi` ABORTS, never picks a winner.
 */
export function faceCountVerdict(count: number): 'multi' | 'one' | 'none' {
  if (count > 1) return 'multi';
  return count === 1 ? 'one' : 'none';
}
