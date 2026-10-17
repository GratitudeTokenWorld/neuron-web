import { hash, hashHex, hexToBytes, utf8ToBytes, type Hex } from '../core/hash.js';

/**
 * Accumulated-VRF epoch seed, with no beacon node:
 *   seed[e+1] = H( seed[e] ‖ sorted, de-duplicated committee betas of epoch e )
 * Betas are VRF outputs nobody can choose; sorting makes the result independent
 * of gossip order. ⚠ KNOWN RESIDUAL: a last revealer can withhold its beta (1 bit
 * of bias per member); mitigations (commit-reveal etc.) are deferred, and the
 * fraud-proof layer is the backstop regardless.
 */

/** Fixed genesis seed for epoch 0. Domain-separated and versioned. */
export const GENESIS_SEED: Hex = hashHex(utf8ToBytes('neuron-epoch-seed/genesis/v1'));

/** Next epoch's seed; order- and duplicate-independent. */
export function deriveNextSeed(prevSeed: Hex, betas: readonly Hex[]): Hex {
  const unique = [...new Set(betas)].sort();
  // Fixed-length 32-byte parts, so concatenation needs no delimiters.
  const parts = [hexToBytes(prevSeed), ...unique.map((b) => hexToBytes(b))];
  return hashHex(...parts);
}

/** The chain of epoch seeds, produced strictly in order. */
export class EpochSeeds {
  private readonly seeds = new Map<number, Hex>();

  constructor(genesis: Hex = GENESIS_SEED) {
    this.seeds.set(0, genesis);
  }

  /** Seed for `epoch`, or undefined if not yet derived. */
  seedFor(epoch: number): Hex | undefined {
    return this.seeds.get(epoch);
  }

  /** Highest epoch whose seed is known. */
  get currentEpoch(): number {
    let max = 0;
    for (const e of this.seeds.keys()) if (e > max) max = e;
    return max;
  }

  /**
   * Commit `epoch`'s betas and store/return the seed for `epoch + 1`. Idempotent
   * for the same betas; throws if `epoch`'s seed is unknown.
   */
  commit(epoch: number, betas: readonly Hex[]): Hex {
    const prev = this.seeds.get(epoch);
    if (prev === undefined) throw new Error(`cannot commit epoch ${epoch}: its seed is unknown`);
    const next = deriveNextSeed(prev, betas);
    this.seeds.set(epoch + 1, next);
    return next;
  }
}

/** Default epoch length in blocks (height-based epochs). Tunable. */
export const EPOCH_BLOCKS = 1024;

/** Which epoch a given chain height falls in. */
export function epochOfHeight(height: number, epochBlocks: number = EPOCH_BLOCKS): number {
  return Math.floor(Math.max(0, height) / epochBlocks);
}
