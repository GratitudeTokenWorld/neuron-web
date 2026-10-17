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
 * Continuity across a whole enrollment, so the live face that passed the
 * challenges cannot be swapped for a photo at capture. Shared by reference
 * across stages so the gaps between them — where a swap happens — are measured too.
 */
export interface PresenceGuard {
  lastSeenAt: number;
  maxAbsenceMs: number;
  /** Latched: once continuity breaks the enrollment cannot be salvaged. */
  lost: boolean;
}

export function newPresenceGuard(maxAbsenceMs = FACE_ABSENCE_LIMIT_MS, now = Date.now()): PresenceGuard {
  return { lastSeenAt: now, maxAbsenceMs, lost: false };
}

export function markSeen(guard?: PresenceGuard, now = Date.now()): void {
  if (guard) guard.lastSeenAt = now;
}

/** True when the face has been gone too long (latches `lost`). */
export function absenceBroken(guard?: PresenceGuard, now = Date.now()): boolean {
  if (!guard) return false;
  if (guard.lost) return true;
  if (now - guard.lastSeenAt > guard.maxAbsenceMs) guard.lost = true;
  return guard.lost;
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
