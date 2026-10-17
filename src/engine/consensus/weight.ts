import { MINT_AMOUNT } from '../core/block.js';

/**
 * Voting weight = ageMultiplier(activity) × √(bonded, capped) — age-weighted
 * personhood (ARCHITECTURE.md §5.3). The cap makes stake ≈ flat, so age decides;
 * √ is Sybil-safe only under one-human-one-account; age saturates so early
 * cohorts do not become permanent oligarchs.
 */

/**
 * Max bonded stake counted toward weight. ⚠ 10⁶ milli, while the ledger's bond
 * cap is 10⁹ milli — open, PROPOSALS.md D5 (ARCHITECTURE.md §5.3).
 */
export const STAKE_CAP = MINT_AMOUNT;

/** Active epochs needed for the age multiplier to fully mature. */
export const AGE_SATURATION_EPOCHS = 52;

/** A fully-aged validator counts this many times a brand-new one (same stake). */
export const MAX_AGE_MULTIPLIER = 4;

/** Saturating, activity-based age multiplier in [1, MAX_AGE_MULTIPLIER]. */
export function ageMultiplier(activityEpochs: number): number {
  const a = Math.max(0, Math.min(activityEpochs, AGE_SATURATION_EPOCHS));
  return 1 + (MAX_AGE_MULTIPLIER - 1) * (a / AGE_SATURATION_EPOCHS);
}

/** Concave (√) stake weight of a bonded amount, capped at STAKE_CAP. */
export function stakeWeight(bonded: bigint, cap: bigint = STAKE_CAP): number {
  const capped = bonded < cap ? bonded : cap;
  return Math.sqrt(Number(capped));
}

export function votingWeight(bonded: bigint, activityEpochs: number): number {
  return ageMultiplier(activityEpochs) * stakeWeight(bonded);
}

/**
 * Why √ needs one-human-one-account: splitting a stake across n accounts
 * multiplies total √-weight by √n. Test-only invariant, not production weighting.
 */
export function splittingIsProfitableWithoutOneHumanOneAccount(stake: bigint, splits: number): {
  single: number;
  split: number;
} {
  const single = stakeWeight(stake, stake + 1n); // no cap, to isolate the concavity effect
  const per = stake / BigInt(splits);
  const split = splits * stakeWeight(per, stake + 1n);
  return { single, split };
}
