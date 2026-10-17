/**
 * Fixed-window rate-limit bookkeeping and the sweep that bounds it. A per-IP map
 * is keyed by what an outsider chooses (an IPv6 /64 is 2^64 keys), so limiter
 * state must be swept like any cache (SCREENING.md §1, ARCHITECTURE.md §1.1).
 * Sweeping is decision-preserving — an expired entry is already treated as
 * absent — pinned by "gives identical verdicts with and without sweeping".
 */

/** One fixed window: how many requests, and when the window opened. */
export interface WindowEntry {
  count: number;
  windowStart: number;
}

/**
 * Has this entry's window fully elapsed? The relay's limiters
 * (`checkAndRecordIp`, `checkIpLimit`, `recordIpVerification`) call this, so the
 * sweep and the decision cannot drift apart.
 */
export function windowExpired(entry: WindowEntry | undefined, windowMs: number, now: number): boolean {
  if (!entry) return true;
  return now - entry.windowStart > windowMs;
}

/**
 * Drop expired entries; returns how many. Call on a timer, not per request —
 * it is `O(entries)` and would sit on the hot path.
 */
export function sweepExpiredWindows(
  log: Map<string, WindowEntry>,
  windowMs: number,
  now = Date.now(),
): number {
  let dropped = 0;
  for (const [key, entry] of log) {
    if (windowExpired(entry, windowMs, now)) {
      log.delete(key);
      dropped++;
    }
  }
  return dropped;
}
