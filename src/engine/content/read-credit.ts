/**
 * What a read is worth: one paid read of every file a provider holds, per
 * reader, per cache window, and nothing for a repeat inside the window
 * (DECISIONS.md #38, #69; enforced exactly since 2026-12-20 — the geometric ½
 * taper it replaced paid a re-fetch up to 2× the file).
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

/**
 * Credit for the `nth` read of a file by the same reader in one window
 * (1-based), as a fraction of the file: the first
 * `FREE_READS_PER_FILE_PER_WINDOW` are worth full value, every repeat nothing.
 */
export function readCredit(nth: number): number {
  return nth >= 1 && nth <= FREE_READS_PER_FILE_PER_WINDOW ? 1 : 0;
}

/** The most repeating ONE file can earn per reader per window, in files. */
export const MAX_CREDIT_PER_FILE = FREE_READS_PER_FILE_PER_WINDOW;

/**
 * What a provider can earn from one reader in a window, across its catalogue.
 * Scales with DISTINCT content held, which an attacker must pay to fake.
 */
export function providerCeilingPerReader(args: {
  filesHeld: number;
  avgFileBytes: number;
}): { creditedReads: number; creditedBytes: number } {
  const credited = args.filesHeld * MAX_CREDIT_PER_FILE;
  return { creditedReads: credited, creditedBytes: credited * args.avgFileBytes };
}

/**
 * The repeat rule is applied by the READER as it reads, folded into the
 * receipt's cumulative credited total — per-file state in `ReceiptLedger` would
 * make it `O(files)` instead of `O(counterparties)`. ⚠ So it binds honest
 * readers only; a colluding reader can misreport (ARCHITECTURE.md §9, §13 S4).
 */
export const READ_CREDIT_IS_APPLIED_READER_SIDE = true;
