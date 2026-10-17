import type { Hex } from '../core/hash.js';

/**
 * SUPERSEDED: capped per-epoch reward inflation (emission ≤ `inflationPpm` of
 * supply, floored by `baseEmission`, split by contribution weight). No production
 * caller — kept only as a comparison model for sims. Storage is paid by
 * receipt-priced settlement instead (`content/storage-settlement.ts`, ARCHITECTURE.md §9).
 */

export interface RewardConfig {
  /** Parts-per-million of current supply, per epoch. */
  inflationPpm: bigint;
  /** Bootstrap floor per epoch. */
  baseEmission: bigint;
}

export interface Distribution {
  minted: bigint;
  perRecipient: Map<Hex, bigint>;
}

export class RewardLedger {
  private supply: bigint;
  private readonly earned = new Map<Hex, bigint>();

  constructor(initialSupply: bigint, private readonly cfg: RewardConfig) {
    this.supply = initialSupply;
  }

  totalSupply(): bigint {
    return this.supply;
  }

  earnedBy(id: Hex): bigint {
    return this.earned.get(id) ?? 0n;
  }

  epochEmission(): bigint {
    const byRate = (this.supply * this.cfg.inflationPpm) / 1_000_000n;
    return byRate > this.cfg.baseEmission ? byRate : this.cfg.baseEmission;
  }

  /** Split the epoch's emission by weight ratio; integer-division dust stays unminted. */
  distribute(contributions: Map<Hex, number>): Distribution {
    const perRecipient = new Map<Hex, bigint>();
    const emission = this.epochEmission();
    if (emission <= 0n || contributions.size === 0) return { minted: 0n, perRecipient };

    // Integer weights keep the split deterministic across nodes.
    const scaled = new Map<Hex, bigint>();
    let totalScaled = 0n;
    for (const [id, w] of contributions) {
      if (w <= 0) continue;
      const s = BigInt(Math.max(1, Math.floor(w * 1_000_000)));
      scaled.set(id, s);
      totalScaled += s;
    }
    if (totalScaled === 0n) return { minted: 0n, perRecipient };

    let minted = 0n;
    for (const [id, s] of scaled) {
      const share = (emission * s) / totalScaled;
      if (share > 0n) {
        perRecipient.set(id, share);
        this.earned.set(id, this.earnedBy(id) + share);
        minted += share;
      }
    }
    this.supply += minted;
    return { minted, perRecipient };
  }
}
