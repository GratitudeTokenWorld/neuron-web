/**
 * What a read is worth: one paid read of every file a provider holds, per
 * reader, per cache window, then a taper on repeats (DECISIONS.md #38, #69).
 * Per-FILE because honest reading is broad (many files once) and wash-reading
 * is deep (one file repeatedly) — breadth stays unlimited, depth is worthless.
 */

/** Paid reads of one file, by one reader, from one provider, per cache window. */
export const FREE_READS_PER_FILE_PER_WINDOW = 1;

/**
 * How long a paid read of a file lasts before another one earns.
 *
 * **A security parameter, derived:** self-dealing (publish, fake reads) mints
 * `storedBytes` per window and burns `storedBytes × STORE_SERVE_RATIO` per
 * period, so it profits iff `windowsPerPeriod > STORE_SERVE_RATIO`. Measured
 * in `sim/cache-gated-credit.ts` (−590 GB/period for a 100 GB attacker). **Do
 * not shorten it for re-readers** (ARCHITECTURE.md §9).
 */
export function readCreditWindowMs(settlementPeriodMs: number, costRatio: number): number {
  return settlementPeriodMs / costRatio;
}

export type TaperPolicy =
  /** Nothing after the free read. */
  | { kind: 'hard' }
  /** The nth read is worth `1/n`. Unbounded but logarithmic. */
  | { kind: 'harmonic' }
  /** The nth read is worth `ratio^(n-1)`. Bounded total. */
  | { kind: 'geometric'; ratio: number };

/**
 * Credit for the `nth` read of a file by the same reader in one window
 * (1-based). The first `FREE_READS_PER_FILE_PER_WINDOW` are worth full value.
 */
export function readCredit(nth: number, policy: TaperPolicy): number {
  if (nth <= 0) return 0;
  if (nth <= FREE_READS_PER_FILE_PER_WINDOW) return 1;
  const extra = nth - FREE_READS_PER_FILE_PER_WINDOW;
  switch (policy.kind) {
    case 'hard':
      return 0;
    case 'harmonic':
      return 1 / (extra + 1);
    case 'geometric':
      return Math.pow(policy.ratio, extra);
  }
}

/** Total credit for `reads` reads of ONE file by one reader in one window. */
export function cumulativeCredit(reads: number, policy: TaperPolicy): number {
  if (reads <= 0) return 0;
  let total = 0;
  // A loop rather than closed forms, so it cannot drift from `readCredit`.
  const cap = Math.min(reads, 10_000);
  for (let n = 1; n <= cap; n++) total += readCredit(n, policy);
  if (reads > cap && policy.kind === 'harmonic') {
    // Approximate harmonic tail beyond the loop cap.
    total += Math.log(reads / cap);
  }
  return total;
}

/**
 * The ceiling on what repeating ONE file can ever be worth — `Infinity` for
 * harmonic (logarithmic growth is not a bound), finite for geometric.
 */
export function maxCreditPerFile(policy: TaperPolicy): number {
  switch (policy.kind) {
    case 'hard':
      return FREE_READS_PER_FILE_PER_WINDOW;
    case 'harmonic':
      return Infinity;
    case 'geometric':
      return FREE_READS_PER_FILE_PER_WINDOW + policy.ratio / (1 - policy.ratio);
  }
}

/**
 * What a provider can earn from one reader in a window, across its catalogue.
 * Scales with DISTINCT content held, which an attacker must pay to fake.
 */
export function providerCeilingPerReader(args: {
  filesHeld: number;
  policy: TaperPolicy;
  avgFileBytes: number;
}): { creditedReads: number; creditedBytes: number } {
  const perFile = maxCreditPerFile(args.policy);
  const credited = Number.isFinite(perFile)
    ? args.filesHeld * perFile
    : Infinity;
  return { creditedReads: credited, creditedBytes: credited * args.avgFileBytes };
}

/**
 * The taper is applied by the READER as it reads, folded into the receipt's
 * cumulative credited total — per-file state in `ReceiptLedger` would make it
 * `O(files)` instead of `O(counterparties)`. ⚠ So it binds honest readers
 * only; a colluding reader can misreport (ARCHITECTURE.md §9).
 */
export const TAPER_IS_APPLIED_READER_SIDE = true;

/** The recommended policy. */
export const DEFAULT_TAPER: TaperPolicy = { kind: 'geometric', ratio: 0.5 };
