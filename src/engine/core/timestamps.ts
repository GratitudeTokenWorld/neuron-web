/**
 * Block-time rules (DECISIONS.md 2026-12-19 → D1; research C, PROPOSALS Q8).
 * A timestamp is whatever its author typed: these bound it, and nothing else may.
 *
 * T1 (consensus, deterministic — the parent is held): a block's timestamp is a
 * safe non-negative integer, never below its parent's. Honest authors write
 * `authorTimestamp`, so a clock that steps backwards never breaks it.
 */

/** A timestamp a rule can compare: exact epoch milliseconds, never negative. */
export function isBlockTimestamp(ts: unknown): ts is number {
  return Number.isSafeInteger(ts) && (ts as number) >= 0;
}

/** T1 for authors: `max(now, parent)`. */
export function authorTimestamp(parentTimestamp: number, now: number): number {
  return Math.max(now, parentTimestamp);
}
