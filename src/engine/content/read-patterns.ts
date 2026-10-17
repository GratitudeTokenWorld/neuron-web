/**
 * Pattern-based read credit — a measured NEGATIVE result, deliberately UNWIRED.
 *
 * Proposal (Lucian, 2026-09-22): taper credit faster when a (reader, provider)
 * pair's per-settlement-period activity looks unlike human reading (flat, or
 * climbing). Only per-period deltas are used because settlement is validated by
 * strangers from the block; sub-period and per-file timing are not in it.
 *
 * H-R1 is FALSIFIED (sim/read-patterns.ts, DECISIONS.md D5): it convicts the
 * honest power user (0.67) and growing reader (0.71), and a careful attacker
 * evades at 0.01 — every number a validator sees about a reader is one the
 * reader signed. Kept so the result stays reproducible; do not wire it into credit.
 */

/** One settlement period's worth of activity for a (reader, provider) pair. */
export interface ReadWindow {
  /** Reads credited in the window, after the reader-side per-file taper. */
  reads: number;
  /** Bytes credited in the window. */
  bytes: number;
}

export interface PatternStats {
  /** Mean bytes per window. */
  meanBytes: number;
  /** Coefficient of variation of per-window bytes; assumed high for humans, flat for a pump. */
  burstiness: number;
  /** Rank trend across windows: +1 strictly rising, -1 strictly falling, ~0 flat or noisy. */
  trend: number;
  windows: number;
}

/** Minimum windows before the shape means anything. */
export const MIN_WINDOWS_FOR_PATTERN = 4;

/** Summarise a pair's history; an empty one reports `windows: 0` (unknown, not suspicious). */
export function patternStats(windows: readonly ReadWindow[]): PatternStats {
  const n = windows.length;
  if (n === 0) return { meanBytes: 0, burstiness: 0, trend: 0, windows: 0 };

  const bytes = windows.map(w => Math.max(0, w.bytes));
  const mean = bytes.reduce((a, b) => a + b, 0) / n;
  if (mean === 0) return { meanBytes: 0, burstiness: 0, trend: 0, windows: n };

  const variance = bytes.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const burstiness = Math.sqrt(variance) / mean;

  return { meanBytes: mean, burstiness, trend: rankTrend(bytes), windows: n };
}

/** Spearman-style rank correlation of index vs size in [-1, 1]; rank, so one huge window is not a trend. */
function rankTrend(values: readonly number[]): number {
  const n = values.length;
  if (n < 2) return 0;
  const ranked = values
    .map((v, i) => ({ v, i }))
    .sort((a, b) => a.v - b.v)
    .map((x, rank) => ({ i: x.i, rank }));
  const mid = (n - 1) / 2;
  let cov = 0;
  for (const { i, rank } of ranked) cov += (i - mid) * (rank - mid);
  let max = 0;
  for (let k = 0; k < n; k++) max += (k - mid) ** 2;
  return max === 0 ? 0 : cov / max;
}

/**
 * Suspicion in [0, 1], 0 = reads like a person. Flatness and climb combine by MAX,
 * not average, so a ramp cannot hide behind ordinary burstiness.
 */
export function suspicion(stats: PatternStats, policy: PatternPolicy = DEFAULT_PATTERN_POLICY): number {
  if (stats.windows < MIN_WINDOWS_FOR_PATTERN) return 0;

  const flat = stats.burstiness >= policy.humanBurstinessFloor
    ? 0
    : 1 - stats.burstiness / policy.humanBurstinessFloor;

  const climb = stats.trend <= policy.humanTrendCeiling
    ? 0
    : Math.min(1, (stats.trend - policy.humanTrendCeiling) / (1 - policy.humanTrendCeiling));

  return Math.min(1, Math.max(flat, climb));
}

export interface PatternPolicy {
  /** Burstiness below which reading stops looking human. ASSUMED (no telemetry); sensitivity in sim/read-patterns.ts. */
  humanBurstinessFloor: number;
  /** Rank trend above which a pair is climbing rather than fluctuating. */
  humanTrendCeiling: number;
  /** Taper-ratio multiplier at full suspicion; never zero, so a wrong judgement costs value, not voice. */
  maxTaperTightening: number;
}

export const DEFAULT_PATTERN_POLICY: PatternPolicy = {
  humanBurstinessFloor: 0.5,
  humanTrendCeiling: 0.5,
  maxTaperTightening: 0.1,
};

/** Taper ratio for this pair: `baseRatio` when human, smaller (steeper decay) as suspicion rises. */
export function taperRatioFor(
  baseRatio: number,
  stats: PatternStats,
  policy: PatternPolicy = DEFAULT_PATTERN_POLICY,
): number {
  const s = suspicion(stats, policy);
  if (s <= 0) return baseRatio;
  const tightened = baseRatio * (1 - s * (1 - policy.maxTaperTightening));
  return Math.max(baseRatio * policy.maxTaperTightening, tightened);
}
