/**
 * Archive backfill limiter: a relay asks peers only for what it was asked for and
 * lacked — demand-driven, `O(actual queries)`, never an `O(archive)` sync-on-rejoin
 * (ARCHITECTURE.md §6.3). It is a LIMITER because most misses are for things that
 * do not exist (typos, scans); unlimited, any URL becomes a federation-wide
 * amplifier. Pure on purpose, so the policy is tested apart from the relay's I/O
 * (`relay/backfill.ts`).
 */

/** Why a backfill request was or was not made. Never silent. */
export type BackfillDecision =
  | { ask: true; reason: 'first miss' | 'cooldown elapsed' }
  | { ask: false; reason: 'already in flight' | 'cooling down' | 'too many in flight' | 'rate ceiling' | 'giving up on this key' };

export interface BackfillPolicy {
  /** Minimum gap between requests for the SAME key, before backoff. */
  cooldownMs: number;
  /** Outstanding requests allowed at once. */
  maxInFlight: number;
  /** How long a request counts as outstanding before the slot is reclaimed. */
  inFlightTtlMs: number;
  /** Ceiling across all keys, per rolling minute. */
  maxPerMinute: number;
  /** Consecutive unanswered attempts before a key is abandoned. */
  maxAttempts: number;
  /**
   * How long a key is remembered after its last ask. Without it abandoned keys
   * accumulate forever (~86k/day for a scanner at 60/min) — remotely-triggered
   * growth (SCREENING.md §1). Also correct behaviour: an absent account may exist later.
   */
  forgetAfterMs: number;
}

/**
 * Deliberately conservative: clients already ask several relays, so slow healing
 * costs a query while eager healing spends federation bandwidth for a scanner.
 */
export const DEFAULT_BACKFILL_POLICY: BackfillPolicy = {
  cooldownMs: 60_000,
  maxInFlight: 8,
  inFlightTtlMs: 15_000,
  maxPerMinute: 60,
  maxAttempts: 3,
  forgetAfterMs: 3_600_000,
};

interface KeyState {
  /** When the last request went out. */
  lastAskedAt: number;
  /** Consecutive requests that produced nothing. */
  attempts: number;
  /** Set while a request is outstanding; cleared by `settle`. */
  inFlightSince?: number;
}

/** Decides whether to ask peers for a key (`${network}:${accountId}` in the relay). */
export class BackfillLimiter {
  private readonly policy: BackfillPolicy;
  private readonly keys = new Map<string, KeyState>();
  /** Timestamps of recent asks, for the rolling per-minute ceiling. */
  private recent: number[] = [];

  constructor(policy: Partial<BackfillPolicy> = {}) {
    this.policy = { ...DEFAULT_BACKFILL_POLICY, ...policy };
  }

  /**
   * May we ask peers for `key` now? Records the ask on yes. Per-key checks run
   * first so an abandoned key never consumes global budget.
   */
  request(key: string, now = Date.now()): BackfillDecision {
    this.expire(now);
    const st = this.keys.get(key);

    if (st?.inFlightSince !== undefined) {
      return { ask: false, reason: 'already in flight' };
    }
    if (st && st.attempts >= this.policy.maxAttempts) {
      return { ask: false, reason: 'giving up on this key' };
    }
    if (st && now - st.lastAskedAt < this.backoffFor(st.attempts)) {
      return { ask: false, reason: 'cooling down' };
    }
    if (this.inFlightCount() >= this.policy.maxInFlight) {
      return { ask: false, reason: 'too many in flight' };
    }
    if (this.recent.length >= this.policy.maxPerMinute) {
      return { ask: false, reason: 'rate ceiling' };
    }

    this.keys.set(key, {
      lastAskedAt: now,
      attempts: (st?.attempts ?? 0) + 1,
      inFlightSince: now,
    });
    this.recent.push(now);
    return { ask: true, reason: st ? 'cooldown elapsed' : 'first miss' };
  }

  /**
   * Data for `key` was INGESTED (not merely acknowledged — an empty reply heals
   * nothing). Deletes the entry rather than zeroing it, so the map stays bounded.
   */
  settle(key: string): void {
    const st = this.keys.get(key);
    if (!st) return;
    this.keys.delete(key);
  }

  /** Reclaim slots whose requests were never answered, and age out the window. */
  private expire(now: number): void {
    for (const [key, st] of this.keys) {
      if (st.inFlightSince !== undefined && now - st.inFlightSince >= this.policy.inFlightTtlMs) {
        st.inFlightSince = undefined;   // slot freed; attempts deliberately kept
      }
      // Never drop an in-flight key, or its slot leaks instead of its entry.
      if (st.inFlightSince === undefined && now - st.lastAskedAt >= this.policy.forgetAfterMs) {
        this.keys.delete(key);
      }
    }
    const cutoff = now - 60_000;
    if (this.recent.length > 0 && this.recent[0]! <= cutoff) {
      this.recent = this.recent.filter((t) => t > cutoff);
    }
  }

  /** Exponential per-key backoff: 1×, 2×, 4× the cooldown. */
  private backoffFor(attempts: number): number {
    return this.policy.cooldownMs * Math.pow(2, Math.max(0, attempts - 1));
  }

  private inFlightCount(): number {
    let n = 0;
    for (const st of this.keys.values()) if (st.inFlightSince !== undefined) n++;
    return n;
  }

  /** For logging and tests. */
  stats(now = Date.now()): { tracked: number; inFlight: number; lastMinute: number } {
    this.expire(now);
    return { tracked: this.keys.size, inFlight: this.inFlightCount(), lastMinute: this.recent.length };
  }

  /** Drop every key — on a network wipe (generation change). */
  clear(): void {
    this.keys.clear();
    this.recent = [];
  }
}
