/** What keeping a gigabyte costs and pays, and for how long. Every other figure of the storage fee is made from these (storage-charge.ts, escrow.ts). */

/** Bytes in a gigabyte (binary). */
export const GB_BYTES = 1024 * 1024 * 1024;

/** Milli-UNIT for one copy of a gigabyte kept for a period. A denomination: scaling it changes nothing real. ARCHITECTURE.md §9. */
export const MILLI_PER_GB_COPY = 1_000;

/** Copies the storer pays for: `REDUNDANCY_TARGET`, for a stored byte takes ten bytes of the network's disks (DECISIONS.md #35, 2026-12-27). */
export const COPIES_CHARGED = 10;

/**
 * Lifetime free storage per human: 1 GB, decided by fleet footprint (~1.1% of world storage at 10B humans, vs ~11.4% for 10 GB; DECISIONS.md #68).
 * Raising a floor later is safe; lowering one bills people for data they were told was free.
 */
export const FREE_TIER_BYTES = 1 * GB_BYTES;

/** The period the price is for: 30 epochs (30 days at production timing). */
export const pricePeriodMs = (epochMs: number): number => epochMs * 30;
