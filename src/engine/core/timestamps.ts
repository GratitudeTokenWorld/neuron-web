/**
 * Block-time rules (DECISIONS.md 2026-12-19 → D1; research C, PROPOSALS Q8).
 * A timestamp is whatever its author typed: these bound it, and nothing else may.
 *
 * T1 (consensus, deterministic — the parent is held): a block's timestamp is a
 * safe non-negative integer, never below its parent's. Honest authors write
 * `authorTimestamp`, so a clock that steps backwards never breaks it.
 *
 * T2 (admission, at FIRST SIGHT only — gossip ingest, relay archive; never in
 * `addBlock`, never on replay): a block dated past the receiver's clock + skew
 * is deferred — not stored, not invalid, never equivocation
 * (`net/future-deferrals.ts`). One-sided, so a block admitted once is
 * admissible at every reload. With T1, future-dating locks only the author's
 * own chain in the future; the gain is bounded by the skew.
 */

/** A timestamp a rule can compare: exact epoch milliseconds, never negative. */
export function isBlockTimestamp(ts: unknown): ts is number {
  return Number.isSafeInteger(ts) && (ts as number) >= 0;
}

/** T1 for authors: `max(now, parent)`. */
export function authorTimestamp(parentTimestamp: number, now: number): number {
  return Math.max(now, parentTimestamp);
}

/**
 * T2's bound. 5 min (D9): deferral, not rejection, is the failure mode, so
 * erring wide costs only attacker headroom; ~1% of honest devices are ASSUMED
 * to run further ahead (PROPOSALS Q8 — unmeasured).
 */
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** T2: may a record dated `ts` be admitted by a receiver whose clock reads `now`? */
export function admissibleAt(ts: number, now: number, skewMs = MAX_FUTURE_SKEW_MS): boolean {
  return ts <= now + skewMs;
}
