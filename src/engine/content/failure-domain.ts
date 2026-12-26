/**
 * Failure domains inferred from observed CO-FAILURE, never from testimony:
 * `deviceId` is a self-asserted, public UUID (SCREENING.md §1b), so it merges
 * nobody — copied ids once collapsed 16 honest domains into one; only PROVEN
 * hints merge (holder-proof.ts). Co-availability carries no information (a healthy fleet
 * is perfectly correlated); only joint DOWN buckets do, scored by phi and
 * withheld below `MIN_JOINT_FAILURES`. Unknown means possibly independent
 * (Principle 1). Design: ARCHITECTURE.md §8.2; residual gaps: §13 R8.
 */

import { STORAGE_TICK_MS } from './provider-ledger.js';

/**
 * Joint failures a pair needs before any correlation is reported: with one or
 * two shared outages any pair looks perfectly correlated (SCREENING.md §5).
 */
export const MIN_JOINT_FAILURES = 3;

/**
 * Phi above which a pair is one domain. Deliberately high: a false positive
 * wastes capacity (over-placement), a false negative counts correlated copies.
 */
export const DOMAIN_PHI_THRESHOLD = 0.8;

/**
 * Ceiling on holders in the O(d²) pairwise sweep (measured: 240 holders all
 * with failure history cost 41 ms a call). Holders above it are treated as
 * singletons — the unsafe direction — so it sits far above `own files ×
 * replicas`, the only set a client compares.
 */
export const MAX_PAIRWISE_HOLDERS = 256;

/**
 * One storage tick. A function because `STORAGE_TICK_MS` is reassigned by
 * `applyStorageTiming`; capturing it at load breaks the fast profile.
 */
export function observationBucketMs(): number {
  return STORAGE_TICK_MS;
}

export interface PairEvidence {
  /** Buckets where both holders were observed. */
  joint: number;
  /** Buckets where both were DOWN — the only ones carrying information. */
  jointFailures: number;
  /** Phi coefficient, or `undefined` when the sample is too thin to report. */
  phi?: number;
}

/**
 * Co-failure retention as a DURATION, converted to buckets so it follows the
 * timing profile (a fixed bucket count was 28 days, not 7 — SCREENING.md §8).
 */
export const CORRELATION_RETAIN_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Per-holder up/down buckets, bounded by `retainBuckets` (pruned on record,
 * departed holders removed by `sweep`) — outsider-keyed state, SCREENING.md §1.
 */
export class FailureCorrelation {
  private readonly up = new Map<string, Set<number>>();
  private readonly down = new Map<string, Set<number>>();
  private readonly retainBuckets: number;

  constructor(retainBuckets?: number) {
    this.retainBuckets = retainBuckets
      ?? Math.max(1, Math.ceil(CORRELATION_RETAIN_MS / observationBucketMs()));
  }

  private bucketOf(now: number): number {
    return Math.floor(now / observationBucketMs());
  }

  /** Record one observation. `ok` is whether the holder served/answered. */
  record(holder: string, ok: boolean, now: number = Date.now()): void {
    const b = this.bucketOf(now);
    const target = ok ? this.up : this.down;
    const other = ok ? this.down : this.up;
    let set = target.get(holder);
    if (!set) { set = new Set<number>(); target.set(holder, set); }
    set.add(b);
    // A bucket is up or down, never both: the latest observation wins.
    other.get(holder)?.delete(b);
    this.prune(holder, b);
  }

  private prune(holder: string, current: number): void {
    const cutoff = current - this.retainBuckets;
    for (const m of [this.up, this.down]) {
      const set = m.get(holder);
      if (!set) continue;
      for (const b of set) if (b < cutoff) set.delete(b);
      if (set.size === 0) m.delete(holder);
    }
  }

  /** Forget a holder entirely. */
  forget(holder: string): void {
    this.up.delete(holder);
    this.down.delete(holder);
  }

  /**
   * Drop holders with no observation inside the window; returns how many.
   * `prune` only trims the holder being recorded, so without this departed
   * holders accumulate (found by sim/sustained-load.ts; SCREENING.md §1e).
   */
  sweep(now: number = Date.now(), retainBuckets = this.retainBuckets): number {
    const cutoff = this.bucketOf(now) - retainBuckets;
    let removed = 0;
    for (const holder of this.holders()) {
      const newest = Math.max(
        ...[...(this.up.get(holder) ?? []), ...(this.down.get(holder) ?? []), -Infinity],
      );
      if (newest < cutoff) { this.forget(holder); removed++; }
    }
    return removed;
  }

  /** Holders with any history. */
  holders(): string[] {
    return [...new Set([...this.up.keys(), ...this.down.keys()])];
  }

  /** Observed failures for one holder, within the retention window. */
  failureCount(holder: string): number {
    return this.down.get(holder)?.size ?? 0;
  }

  /**
   * Holders with ≥ `MIN_JOINT_FAILURES` failures — the only ones that can reach
   * the joint floor with anyone, turning the O(h²) sweep into O(d²).
   */
  groupable(): Set<string> {
    const out = new Set<string>();
    for (const [holder, downs] of this.down) {
      if (downs.size >= MIN_JOINT_FAILURES) out.add(holder);
    }
    return out;
  }

  /**
   * Co-failure evidence for one pair. `phi` is omitted — not zeroed — when the
   * pair has not failed together often enough to say anything.
   */
  evidence(a: string, b: string): PairEvidence {
    const aUp = this.up.get(a) ?? new Set<number>();
    const aDown = this.down.get(a) ?? new Set<number>();
    const bUp = this.up.get(b) ?? new Set<number>();
    const bDown = this.down.get(b) ?? new Set<number>();

    // n11 = both down, n10 = a down/b up, n01 = a up/b down, n00 = both up.
    let n11 = 0, n10 = 0, n01 = 0, n00 = 0;
    for (const bucket of aDown) {
      if (bDown.has(bucket)) n11++;
      else if (bUp.has(bucket)) n10++;
    }
    for (const bucket of aUp) {
      if (bDown.has(bucket)) n01++;
      else if (bUp.has(bucket)) n00++;
    }
    const joint = n11 + n10 + n01 + n00;

    if (n11 < MIN_JOINT_FAILURES) return { joint, jointFailures: n11 };

    const num = n11 * n00 - n10 * n01;
    const den = Math.sqrt((n11 + n10) * (n01 + n00) * (n11 + n01) * (n10 + n00));
    // A zero denominator means one variable never varied — no information,
    // which is a different statement from "no correlation".
    if (den === 0) return { joint, jointFailures: n11 };
    return { joint, jointFailures: n11, phi: num / den };
  }

  /** Is this pair, on the evidence, the same failure domain? */
  sameDomain(a: string, b: string): boolean {
    const e = this.evidence(a, b);
    return e.phi !== undefined && e.phi >= DOMAIN_PHI_THRESHOLD;
  }
}

/**
 * Group holders into inferred domains: union-find over `sameDomain` (the
 * transitive closure assumes less redundancy, the conservative reading).
 * `declared` can only MERGE — claiming separation is free — and is transitive,
 * so it must return only what the holder has proven (holder-proof.ts).
 */
export function inferDomains(args: {
  holders: readonly string[];
  correlation: FailureCorrelation;
  declared?: (holder: string) => string | readonly string[] | undefined;
}): Map<string, string> {
  const { holders, correlation, declared } = args;
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = parent.get(x) ?? x;
    if (r !== x) { r = find(r); parent.set(x, r); }
    return r;
  };
  const union = (x: string, y: string) => {
    const rx = find(x), ry = find(y);
    if (rx !== ry) parent.set(rx, ry);
  };
  for (const h of holders) parent.set(h, h);

  // Proven hints first — they can only merge.
  if (declared) {
    const byDeclared = new Map<string, string>();
    for (const h of holders) {
      const ds = declared(h);
      // Several hints merge on each: one human's devices, or one device's accounts.
      for (const d of typeof ds === 'string' ? [ds] : ds ?? []) {
        const seen = byDeclared.get(d);
        if (seen) union(h, seen); else byDeclared.set(d, h);
      }
    }
  }

  // Sweep only groupable holders: the naive sweep cost 10.7 ms for 120 healthy
  // holders, paid per CID per repair cycle (SCREENING.md §9).
  const groupable = correlation.groupable();
  let candidates = holders.filter(h => groupable.has(h));
  if (candidates.length > MAX_PAIRWISE_HOLDERS) {
    // Keep the most-failed holders: they carry the evidence.
    candidates = [...candidates]
      .sort((a, b) => correlation.failureCount(b) - correlation.failureCount(a))
      .slice(0, MAX_PAIRWISE_HOLDERS);
  }
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      if (correlation.sameDomain(candidates[i]!, candidates[j]!)) union(candidates[i]!, candidates[j]!);
    }
  }

  const out = new Map<string, string>();
  for (const h of holders) out.set(h, find(h));
  return out;
}

/** Independent holders among a set — the number that may satisfy a redundancy target. */
export function independentCount(args: {
  holders: readonly string[];
  correlation: FailureCorrelation;
  declared?: (holder: string) => string | readonly string[] | undefined;
}): number {
  return new Set(inferDomains(args).values()).size;
}
