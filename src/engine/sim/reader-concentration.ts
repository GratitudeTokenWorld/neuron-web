/**
 * Where does a heavy reader's traffic actually land, and does a per-pair
 * ceiling clip it?
 *
 * Lucian's objection (2026-09-22): *"if a user decides to watch videos most of
 * the day, that could amount to even more than 10GB of reading from different
 * accounts."* The cap is per (reader, provider) **pair**, not per account, so
 * the first question — is a heavy reader limited overall? — has the answer no.
 * But that answer is only reassuring if the traffic actually spreads.
 *
 * **This is the case the earlier measurements missed.** `cap-vs-breadth`
 * measured one reader against one provider's catalogue, and `read-patterns`
 * measured the shape of one pair. Neither asked the question that decides
 * whether a flat per-pair number is safe: **how concentrated is one reader's
 * month across the providers that serve it?**
 *
 * ## Why concentration is the whole question
 *
 * A per-pair ceiling of C is invisible if a reader's traffic spreads across
 * many providers and binding if it piles onto a few. And there is a structural
 * reason to expect piling: **providers are not equal.** A provider holding a
 * large catalogue is selected more often, because it holds more of what anyone
 * wants. So reader→provider traffic is Zipf-ish for the same reason content
 * popularity is, and the biggest, most useful providers are exactly the ones a
 * flat ceiling punishes.
 *
 * Inputs: the monthly volume is ASSUMED (Lucian's 10 GB/day figure); the
 * provider-selection skew is ASSUMED and swept, because we have no telemetry;
 * the clipping that results is DERIVED and is what this module reports.
 */

const GB = 1024 * 1024 * 1024;

export interface ConcentrationResult {
  /** Bytes the reader actually read. */
  readBytes: number;
  /** Bytes providers are credited for, after the per-pair ceiling. */
  creditedBytes: number;
  /** Fraction of honest service that goes unpaid. */
  lostFraction: number;
  /** How many pairs hit the ceiling. */
  clippedProviders: number;
  /** The largest single pair, before clipping. */
  biggestPairBytes: number;
  providers: number;
}

/**
 * Split one reader's monthly traffic across `providers` by a Zipf weight and
 * apply the per-pair ceiling.
 *
 * `skew` 0 is perfectly even; 1 is a classic Zipf where the top provider takes
 * a large share. Swept rather than picked, because the honest answer to "how
 * skewed is it really?" is that we do not know yet.
 */
export function concentration(args: {
  monthlyBytes: number;
  providers: number;
  skew: number;
  ceilingBytes: number;
}): ConcentrationResult {
  const { monthlyBytes, providers, skew, ceilingBytes } = args;

  // Zipf weights: rank r gets 1/r^skew.
  const weights: number[] = [];
  let total = 0;
  for (let r = 1; r <= providers; r++) {
    const w = 1 / Math.pow(r, skew);
    weights.push(w);
    total += w;
  }

  let credited = 0;
  let clipped = 0;
  let biggest = 0;
  for (const w of weights) {
    const pairBytes = (w / total) * monthlyBytes;
    if (pairBytes > biggest) biggest = pairBytes;
    if (pairBytes > ceilingBytes) clipped++;
    credited += Math.min(pairBytes, ceilingBytes);
  }

  return {
    readBytes: monthlyBytes,
    creditedBytes: credited,
    lostFraction: 1 - credited / monthlyBytes,
    clippedProviders: clipped,
    biggestPairBytes: biggest,
    providers,
  };
}

/** Lucian's reader: 10 GB a day for thirty days. */
export const HEAVY_READER_MONTHLY_BYTES = 10 * GB * 30;

/**
 * The number of distinct providers at which a flat ceiling stops binding, for
 * evenly spread traffic.
 *
 * Reported because it is the cleanest way to see what the ceiling assumes: a
 * flat ceiling of C silently asserts that every reader's month is spread over
 * at least `monthlyBytes / C` providers. That is an assumption about network
 * topology hiding inside a constant, which is precisely the kind of thing that
 * should be visible.
 */
export function providersNeededForNoClipping(monthlyBytes: number, ceilingBytes: number): number {
  return Math.ceil(monthlyBytes / ceilingBytes);
}

/**
 * The ceiling a provider would get if it were derived from the catalogue it
 * demonstrably holds, rather than fixed.
 *
 * The alternative this module exists to price. An attacker cannot inflate it
 * without actually holding the content and surviving sampled custody
 * challenges (`custody-sampling.ts`), so it bounds a liar by the one input that
 * costs real storage — while a big honest provider is never clipped, because
 * its ceiling grows with exactly the thing that makes it useful.
 */
export function derivedCeiling(args: {
  filesHeld: number;
  avgFileBytes: number;
  /** Paid reads per file per reader per window — 1 since #69 was enforced exactly. */
  maxCreditPerFile: number;
}): number {
  return args.filesHeld * args.avgFileBytes * args.maxCreditPerFile;
}
