/**
 * Can the flat per-pair cap be removed entirely, if a read only pays when the
 * network's cache could not have served it?
 *
 * Lucian's improved rule (2026-09-22): one paid read per file per cache window,
 * **network-wide** — not per reader, not per pair. While any reader still holds
 * that file in cache, further reads pay nothing. Only once it has aged out of
 * the network's caches does a read earn again.
 *
 * ## Two things the shipping code already does
 *
 * The rule is much closer to built than it looks, because credit is already
 * gated on *who served the bytes* rather than on a counter:
 *
 * 1. **A local cache hit pays nothing.** `SmokeStore.retrieveWithSource` checks
 *    smoke FS and OPFS first and returns no `servedBy` on a hit, so
 *    `creditServingPeer` returns before any receipt exists.
 * 2. **Another reader's cache pays nothing.** If the serving peer is not a
 *    registered provider, `providerBySmokeAddr` returns nothing and again no
 *    receipt is produced.
 *
 * So only a read served *by a registered provider* is ever paid — which is to
 * say, only a read the cache mesh failed to absorb. That is Lucian's rule,
 * enforced structurally rather than by bookkeeping, and **it needs no global
 * cache index**: whether the file is cached in the network determines whether
 * the request reaches a provider at all.
 *
 * The one gap is in the fetch, not the accounting: `retrieve` races cached
 * peers and registered providers together under `Promise.any`, so a provider
 * can win a race the cache would have satisfied. Making that a genuine
 * two-stage fallback — mesh first, providers on failure — is what turns "close
 * to the rule" into "the rule".
 *
 * ## What this module measures
 *
 * Whether the flat ceiling is still needed once the rule holds. The hypothesis
 * is that it is not, because the rule replaces an imposed bound with an
 * emergent one: you can be paid at most once per file per window, so your
 * earnings are bounded by the content you demonstrably hold — the same quantity
 * sampled custody already challenges you on.
 */

const GB = 1024 * 1024 * 1024;

/**
 * Self-dealing: an attacker publishes content and fakes reads of it.
 *
 * The case that decides whether "no cap" is safe for the easiest attack. Both
 * sides are in the same units (bytes-equivalent per period) because the fixed
 * exchange rate makes them comparable by construction.
 */
export function selfDealingOutcome(args: {
  /** Bytes the attacker publishes and stores on the network. */
  storedBytes: number;
  /** Cache windows per settlement period — how often a paid read regenerates. */
  windowsPerPeriod: number;
  /** Bytes burned per byte stored, per period. */
  costRatio: number;
  /** Free allowance, not charged. */
  freeBytes: number;
}): { mintedBytes: number; burnedBytes: number; net: number } {
  // Paid at most once per file per window, and the files total `storedBytes`,
  // so the whole catalogue is worth one pass per window however it is sliced.
  const mintedBytes = args.storedBytes * args.windowsPerPeriod;
  const chargeable = Math.max(0, args.storedBytes - args.freeBytes);
  const burnedBytes = chargeable * args.costRatio;
  return { mintedBytes, burnedBytes, net: mintedBytes - burnedBytes };
}

/**
 * The windows-per-period at which self-dealing stops losing money.
 *
 * The single number that decides whether the cache window is short enough to
 * matter. Below it the attack is strictly negative; above it, it pays.
 */
export function selfDealingBreakEvenWindows(costRatio: number): number {
  return costRatio;
}

/**
 * A provider that holds other people's replicas and fakes reads on them.
 *
 * The harder case: holding a replica burns nothing (the publisher pays to
 * store), so there is no cost side. The bound has to come from the rule itself.
 */
export function replicaFarmingCeiling(args: {
  /** Bytes of replicas the provider demonstrably holds. */
  heldBytes: number;
  windowsPerPeriod: number;
  periodsPerYear: number;
  costRatio: number;
}): { mintedBytesPerYear: number; storageBoughtPerYear: number } {
  const minted = args.heldBytes * args.windowsPerPeriod * args.periodsPerYear;
  return { mintedBytesPerYear: minted, storageBoughtPerYear: minted / args.costRatio };
}

/**
 * Fraction of reads that reach a provider at all, under Zipf popularity with a
 * cache that absorbs repeats.
 *
 * The performance half of the rule, and the reason it is not merely an
 * anti-abuse measure: a file read `n` times in a window is fetched from a
 * provider roughly once and from the mesh the other `n-1` times. Popularity
 * stops costing custody bandwidth, which is the fan-IN doctrine expressed in
 * the payment layer.
 */
export function providerHitFraction(args: {
  files: number;
  readsPerWindow: number;
  /** Zipf exponent for content popularity. */
  skew: number;
}): { totalReads: number; providerReads: number; fraction: number } {
  let weightTotal = 0;
  const weights: number[] = [];
  for (let r = 1; r <= args.files; r++) {
    const w = 1 / Math.pow(r, args.skew);
    weights.push(w);
    weightTotal += w;
  }
  let total = 0;
  let providerReads = 0;
  for (const w of weights) {
    const reads = (w / weightTotal) * args.readsPerWindow;
    total += reads;
    // At least one read must come from custody to seed the mesh; the rest are
    // cache hits. A file read less than once still costs its fractional read.
    providerReads += Math.min(reads, 1);
  }
  return { totalReads: total, providerReads, fraction: providerReads / total };
}

/** An honest heavy reader, for the comparison that started this. */
export const HEAVY_READER_MONTHLY_BYTES = 10 * GB * 30;
