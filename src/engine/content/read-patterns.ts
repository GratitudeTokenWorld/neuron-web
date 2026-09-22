/**
 * Judging a reader by the SHAPE of its reading, not by a byte quota.
 *
 * Lucian's proposal (2026-09-22): rather than capping bytes per (reader,
 * provider) pair, measure the pattern — reads per hour, per day, per month —
 * and if a reader reads more and more, or re-reads before its cache could have
 * expired, **apply the diminishing returns faster**.
 *
 * The instinct is right and the reason is worth naming. A flat cap is a cliff:
 * it treats the ten-thousandth honest byte exactly like the first dishonest
 * one, so it can only be set by guessing where humans stop — and that guess is
 * wrong for somebody. A pattern measure is graduated: the taper steepens as the
 * behaviour stops looking like consumption, so an honest heavy reader is never
 * clipped and a pump is throttled continuously rather than at a wall.
 *
 * ## What is actually observable, and by whom
 *
 * This is the constraint that shapes everything here, and it is easy to get
 * wrong. **Settlement is validated by strangers from the block**, so any input
 * to credit must be recomputable by a node that saw none of the traffic.
 *
 * - **Per-window deltas ARE recomputable.** Receipts carry cumulative
 *   `bytesTotal`/`readsTotal` plus a timestamp, and each settlement block
 *   carries the previous baseline, so the sequence of (bytes, reads, elapsed)
 *   per period is derivable from the provider's own chain. Nothing new is
 *   stored: the numbers are already there.
 * - **Sub-period detail is NOT.** "Reads per hour" inside a 30-day period is
 *   not in the block, and a reader that reported it would be reporting on
 *   itself.
 * - **Per-file re-read timing is NOT, at the validator.** It is known to the
 *   READER, which is exactly why the per-file taper lives reader-side
 *   (`read-credit.ts`). The cache-expiry half of Lucian's idea is already
 *   implemented there; this module is the half a stranger can check.
 *
 * ## The honest limit of this, stated up front
 *
 * Every number a validator sees about a reader is a number the reader signed.
 * A careful attacker can therefore **shape its fabricated deltas to look
 * human** — bursty, saturating, diurnal — and this module will score it as
 * honest. That is measured in `sim/read-patterns.ts`, not assumed, and it is
 * why pattern analysis **cannot be the only bound**.
 *
 * So the design is two-layer, and each layer does what the other cannot:
 *
 * 1. **Pattern taper (here)** — graduated, no cliff, catches the lazy attacker
 *    who simply pumps, and never inconveniences a real reader.
 * 2. **An absolute ceiling per pair** — the backstop against the careful one.
 *    It can be generous precisely because layer 1 handles the common case: at
 *    the fixed store/serve rate, a ceiling of C bytes is worth C/10 bytes of
 *    storage, so a ceiling of 1 GB makes one fabricated pair worth a tenth of
 *    what signing up hands out for free (Lucian's own arithmetic, msg 68).
 *
 * The cliff objection to caps is answered by making the cap generous, not by
 * removing it. A bound that only a fabricator reaches is not a quota.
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
  /**
   * Coefficient of variation of per-window bytes — the burstiness.
   *
   * **High is human.** People read in bursts: a heavy evening, a dead week, a
   * holiday. A pump wants throughput, so it runs flat, and flat is the cheapest
   * thing to detect because it is what maximising looks like.
   */
  burstiness: number;
  /**
   * Normalised trend across windows: +1 is strictly rising, -1 strictly
   * falling, ~0 flat or noisy.
   *
   * Lucian's "reads more and more". Human consumption **saturates** — there are
   * only so many hours — so a pair whose rate climbs period after period is
   * either a growing social graph or a ramp, and the ceiling is what separates
   * those two. Measured by rank correlation rather than a fitted slope, so one
   * outlier window cannot manufacture a trend.
   */
  trend: number;
  windows: number;
}

/** Minimum windows before the shape means anything. */
export const MIN_WINDOWS_FOR_PATTERN = 4;

/**
 * Summarise a pair's history.
 *
 * Returns `windows: 0` for an empty history rather than zeros that look like a
 * measurement — a new pair has no shape, and treating "unknown" as "suspicious"
 * would stop anyone from ever starting (Principle 1).
 */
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

/**
 * Spearman-style rank correlation between window index and window size,
 * scaled to [-1, 1].
 *
 * Rank rather than magnitude because the question is "is it climbing?", not
 * "how steeply?" — a single enormous window should not read as a trend, and
 * with a least-squares slope it would.
 */
function rankTrend(values: readonly number[]): number {
  const n = values.length;
  if (n < 2) return 0;
  const ranked = values
    .map((v, i) => ({ v, i }))
    .sort((a, b) => a.v - b.v)
    .map((x, rank) => ({ i: x.i, rank }));
  // Sum of (index - meanIndex) * (rank - meanRank), normalised.
  const mid = (n - 1) / 2;
  let cov = 0;
  for (const { i, rank } of ranked) cov += (i - mid) * (rank - mid);
  // Maximum possible covariance is achieved by a perfectly ordered sequence.
  let max = 0;
  for (let k = 0; k < n; k++) max += (k - mid) ** 2;
  return max === 0 ? 0 : cov / max;
}

/**
 * How suspicious the shape is, in [0, 1]. Zero means "reads like a person".
 *
 * Two signals, combined by taking the WORSE of them rather than averaging:
 * averaging lets a pump hide a perfect ramp behind ordinary burstiness, and the
 * question is whether *anything* about the shape is wrong.
 */
export function suspicion(stats: PatternStats, policy: PatternPolicy = DEFAULT_PATTERN_POLICY): number {
  // Not enough history to judge. Unknown is not suspicious.
  if (stats.windows < MIN_WINDOWS_FOR_PATTERN) return 0;

  // Flatness: burstiness at or above the human floor is fine; below it, scale
  // up to fully suspicious at perfectly flat.
  const flat = stats.burstiness >= policy.humanBurstinessFloor
    ? 0
    : 1 - stats.burstiness / policy.humanBurstinessFloor;

  // Climbing: only a persistent rise counts, and it saturates at the ceiling so
  // a genuinely growing reader is dampened rather than cut off.
  const climb = stats.trend <= policy.humanTrendCeiling
    ? 0
    : Math.min(1, (stats.trend - policy.humanTrendCeiling) / (1 - policy.humanTrendCeiling));

  return Math.min(1, Math.max(flat, climb));
}

export interface PatternPolicy {
  /**
   * Burstiness below which reading stops looking like a person.
   *
   * ASSUMED, with the sensitivity measured in `sim/read-patterns.ts`. There is
   * no telemetry to derive it from yet — "we do not know yet" is the finding,
   * and the sim reports how the separation moves as this is varied so the
   * number can be replaced by a measurement when real traffic exists.
   */
  humanBurstinessFloor: number;
  /** Rank trend above which a pair is climbing rather than fluctuating. */
  humanTrendCeiling: number;
  /**
   * How much steeper the per-file taper gets at full suspicion.
   *
   * Applied as a multiplier on the taper ratio: at suspicion 1 the ratio is
   * multiplied by this, so repeats decay far faster. It never reaches zero —
   * a wrong judgement should cost a suspected reader value, never its voice.
   */
  maxTaperTightening: number;
}

export const DEFAULT_PATTERN_POLICY: PatternPolicy = {
  humanBurstinessFloor: 0.5,
  humanTrendCeiling: 0.5,
  maxTaperTightening: 0.1,
};

/**
 * Lucian's rule, made concrete: a suspicious shape makes the diminishing
 * returns bite sooner.
 *
 * Returns the taper ratio to use for this pair — the base ratio when the shape
 * is human, progressively smaller (steeper decay) as suspicion rises.
 */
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

// ── The backstop ─────────────────────────────────────────────────────────────

/**
 * The ceiling lives with the code that enforces it (`read-receipts.ts`);
 * re-exported here so the sim reads as one story. One constant, one home — two
 * copies of a number that must agree is a drift waiting to happen.
 */
export { PER_READER_EPOCH_CAP_BYTES as PER_PAIR_PERIOD_CEILING_BYTES } from './read-receipts.js';
