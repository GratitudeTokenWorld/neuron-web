/**
 * How long a live provider's presence beacons are apart when they reach a
 * relay — the measurement behind `DISCOVERY_LISTED_MS` (relay/presence.ts).
 *
 * A relay lists a provider for discovery while `now − min(beacon.ts, heardAt)`
 * of its newest beacon is ≤ the window. So the quantity that unlists a LIVE
 * provider is the GAP: from the previous beacon's reference time to the next
 * beacon's arrival, in units of the re-post period (`presenceRepostMs`). A
 * lost post shows as a gap of ~2, two lost as ~3; a late timer as 1 + its delay.
 *
 * **Hypothesis H-G1.** A foreground provider's gaps are ≈ 1 period: p99 ≤ 1.1.
 * **Falsifier:** p99 > 1.1 on the local stack (loopback, nothing lost in
 * transit), i.e. the client's own timer chain is late by > 10 % of a period.
 *
 * **Hypothesis H-G2.** The window can be set from data: the smallest whole
 * number of periods k ≥ 2 whose exceedance rate P(gap > k) is ≤ the target,
 * where "≤ target" must be RESOLVABLE — n ≥ 3 / target (the rule of three:
 * zero events in n bounds the rate at 3/n with 95 % confidence). Below that,
 * the data cannot set the window and the assumed value stands.
 *
 * Gaps measured on a relay mix lost posts with providers that really left and
 * came back inside a lease (a closed tab): an exceedance there is an UPPER
 * bound on loss, never a measurement of it (D7: no remote party can tell them
 * apart; beacons carry no sequence number).
 *
 * Producers: the relay logs `summarizeGaps` of what it heard every sweep
 * (relay/presence.ts, counts only); `scripts/presence-gaps.mts` records the
 * local stack's posts per provider.
 */

export interface GapSummary {
  n: number;
  p50: number; p90: number; p99: number; max: number;
  /** How many gaps exceed each threshold (in periods). */
  over: Record<string, number>;
}

/** Nearest-rank quantile of an ascending array; NaN when empty. */
export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length)));
  return sorted[rank - 1]!;
}

export const GAP_THRESHOLDS: readonly number[] = [1.5, 2, 3];

export function summarizeGaps(gapsInPeriods: readonly number[], thresholds: readonly number[] = GAP_THRESHOLDS): GapSummary {
  const s = [...gapsInPeriods].filter(Number.isFinite).sort((a, b) => a - b);
  const over: Record<string, number> = {};
  for (const t of thresholds) over[String(t)] = s.filter(g => g > t).length;
  return { n: s.length, p50: quantile(s, 0.5), p90: quantile(s, 0.9), p99: quantile(s, 0.99), max: s.length ? s[s.length - 1]! : NaN, over };
}

export interface WindowChoice {
  /** Window in re-post periods: measured when `resolvable`, else `fallback`. */
  periods: number;
  resolvable: boolean;
  /** Smallest n at which `target` can be resolved (rule of three). */
  needN: number;
  n: number;
}

/** H-G2's rule. `target`: the tolerated share of live re-posts that would unlist. */
export function chooseListingWindow(
  gapsInPeriods: readonly number[], target: number, fallback = 3, minPeriods = 2, maxPeriods = 12,
): WindowChoice {
  const gaps = gapsInPeriods.filter(Number.isFinite);
  const needN = Math.ceil(3 / target);
  if (gaps.length < needN) return { periods: fallback, resolvable: false, needN, n: gaps.length };
  for (let k = minPeriods; k <= maxPeriods; k++) {
    if (gaps.filter(g => g > k).length / gaps.length <= target) return { periods: k, resolvable: true, needN, n: gaps.length };
  }
  return { periods: maxPeriods, resolvable: true, needN, n: gaps.length };
}

/** One line for a log: counts and quantiles only, never an identifier. */
export function formatGapSummary(s: GapSummary): string {
  const f = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : '—');
  const over = Object.entries(s.over).map(([t, c]) => `>${t}: ${c}`).join(' ');
  return `n=${s.n} p50=${f(s.p50)} p90=${f(s.p90)} p99=${f(s.p99)} max=${f(s.max)} ${over}`;
}
