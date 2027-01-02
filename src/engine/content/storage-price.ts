/** What keeping a gigabyte costs and pays, and for how long. Every other figure of the storage fee is made from these (storage-charge.ts, escrow.ts). */

/** Bytes in a gigabyte (binary). */
export const GB_BYTES = 1024 * 1024 * 1024;

/**
 * Milli-UNIT for a gigabyte somebody keeps for a period: what the storer pays and the keeper gets. Of the storer's files that counts every copy and every slice
 * (network/storage/kept.ts), for that is what they take of other people's disks. A denomination: scaling it changes nothing real. ARCHITECTURE.md §9.
 */
export const MILLI_PER_GB_KEPT = 1_000;

/**
 * Free per human, in bytes others keep: 10 GB, which is 1 GB of files in ten copies or nearly 2 GB in slices. Decided by fleet footprint (~1.1% of world storage at 10B humans, vs ~11.4% for 10 GB; DECISIONS.md #68).
 * Raising a floor later is safe; lowering one bills people for data they were told was free.
 */
export const FREE_TIER_BYTES = 10 * GB_BYTES;

/** The period the price is for: 30 epochs (30 days at production timing). */
export const pricePeriodMs = (epochMs: number): number => epochMs * 30;
