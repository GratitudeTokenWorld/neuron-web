import { utf8ToBytes, hexToBytes, type Hex } from '../core/hash.js';
import { vrfProve, vrfVerify } from './vrf.js';

/**
 * Weighted VRF self-sortition (Algorand-style): each validator runs a VRF over
 * (seed ‖ epoch ‖ shard) and proves its own seat count — no beacon, no coordinator.
 * Seats ~ B(units, p), p = committeeSize / totalWeight, so expected total seats is
 * committeeSize and weight fraction f wins ≈ f of the committee. Deterministic, so
 * every node derives the same count from a proof.
 */

/** Domain-separated VRF input for a sortition draw. */
export function sortitionAlpha(seed: string, epoch: number, shard: number): Uint8Array {
  return utf8ToBytes(`neuron-sortition:${seed}:${epoch}:${shard}`);
}

/** VRF output → [0, 1) from beta's top 48 bits: exact in float64, so bit-identical everywhere. */
function betaToRatio(betaHex: Hex): number {
  const b = hexToBytes(betaHex);
  let v = 0;
  for (let i = 0; i < 6; i++) v = v * 256 + (b[i] ?? 0);
  return v / 2 ** 48;
}

/** Inverse binomial CDF (Algorand's rule), pmf built incrementally to avoid overflow. */
function selectedSeats(ratio: number, units: number, p: number): number {
  if (p <= 0 || units <= 0) return 0;
  if (p >= 1) return units;

  let pmf = Math.pow(1 - p, units); // B(0; units, p)
  let cum = pmf;
  let k = 0;
  const odds = p / (1 - p);
  while (ratio >= cum && k < units) {
    k += 1;
    pmf *= ((units - k + 1) / k) * odds;
    cum += pmf;
  }
  return k;
}

/**
 * Float weight → integer lottery tickets: any positive weight holds at least one,
 * zero holds none. Until 2026-10-17 zero was floored to one too, so every
 * unbonded or slashed key — free to mint — held a ticket (SCREENING.md §15).
 */
function weightToUnits(weight: number): number {
  return weight > 0 ? Math.max(1, Math.round(weight)) : 0;
}

/** Committee seats `beta` wins at `weight` of `totalWeight`. */
export function seatsFromBeta(
  betaHex: Hex,
  weight: number,
  totalWeight: number,
  committeeSize: number,
): number {
  if (totalWeight <= 0 || committeeSize <= 0) return 0;
  const p = Math.min(1, committeeSize / totalWeight);
  return selectedSeats(betaToRatio(betaHex), weightToUnits(weight), p);
}

export interface SortitionProof {
  /** Number of committee seats won (0 ⇒ not selected). */
  seats: number;
  /** VRF proof of the draw, hex. */
  pi: Hex;
  /** VRF output the seat count derives from, hex. */
  beta: Hex;
}

/** Prove this key's seats for (seed, epoch, shard); `seats === 0` = not selected. */
export function proveSortition(
  privHex: Hex,
  seed: string,
  epoch: number,
  shard: number,
  weight: number,
  totalWeight: number,
  committeeSize: number,
): SortitionProof {
  const { pi, beta } = vrfProve(privHex, sortitionAlpha(seed, epoch, shard));
  const seats = seatsFromBeta(beta, weight, totalWeight, committeeSize);
  return { seats, pi, beta };
}

/**
 * Seat count iff `pi` is a valid VRF proof by `pubHex`, else null. The caller must
 * source `weight`/`totalWeight` from validator state — they are not proven here.
 */
export function verifySortition(
  pubHex: Hex,
  seed: string,
  epoch: number,
  shard: number,
  weight: number,
  totalWeight: number,
  committeeSize: number,
  piHex: Hex,
): number | null {
  const beta = vrfVerify(pubHex, sortitionAlpha(seed, epoch, shard), piHex);
  if (beta === null) return null;
  return seatsFromBeta(beta, weight, totalWeight, committeeSize);
}
