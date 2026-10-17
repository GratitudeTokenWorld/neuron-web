import { hashHex, utf8ToBytes, type Hex } from '../core/hash.js';
import type { ValidatorRegistry } from './validators.js';

/**
 * Beacon-seeded per-shard committee: lowest tickets H(seed ‖ epoch ‖ shard ‖ id)
 * drawn from the GLOBAL validator pool, so an attacker with fraction f of
 * validators holds ≈ f of every committee — taking one shard needs a global
 * majority (ARCHITECTURE.md §5.2). No production caller: VRF self-sortition
 * (`sortition.ts`) replaces it, removing the beacon as a single point of failure.
 */

export interface CommitteeOptions {
  committeeSize: number;
  /** Below this many eligible validators a shard cannot be safely operated. */
  minCommitteeSize: number;
  /** Optional floor on summed voting weight (aggregate seniority) of the committee. */
  minAggregateWeight?: number;
}

export interface Committee {
  shard: number;
  epoch: number;
  members: Hex[];
  totalWeight: number;
  /** Per-member voting weight, aligned with `members`. */
  weights: number[];
  /** False if the committee could not be safely formed (too few / too junior). */
  safe: boolean;
  reason?: string;
}

function ticket(seed: string, epoch: number, shard: number, id: Hex): Hex {
  return hashHex(utf8ToBytes(`${seed}:${epoch}:${shard}:${id}`));
}

export function selectCommittee(
  registry: ValidatorRegistry,
  shard: number,
  epoch: number,
  seed: string,
  opts: CommitteeOptions,
): Committee {
  const eligible = registry.validators();
  const base: Committee = { shard, epoch, members: [], totalWeight: 0, weights: [], safe: true };

  if (eligible.length < opts.minCommitteeSize) {
    return { ...base, safe: false, reason: `too few validators (${eligible.length} < ${opts.minCommitteeSize})` };
  }

  const ranked = eligible
    .map((id) => ({ id, t: ticket(seed, epoch, shard, id) }))
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));

  const members = ranked.slice(0, opts.committeeSize).map((x) => x.id);
  const weights = members.map((id) => registry.weightOf(id));
  const totalWeight = weights.reduce((s, w) => s + w, 0);

  let safe = true;
  let reason: string | undefined;
  if (members.length < opts.minCommitteeSize) {
    safe = false;
    reason = 'committee smaller than minimum';
  } else if (opts.minAggregateWeight !== undefined && totalWeight < opts.minAggregateWeight) {
    safe = false;
    reason = `insufficient aggregate seniority (${totalWeight.toFixed(1)} < ${opts.minAggregateWeight})`;
  }

  return { shard, epoch, members, totalWeight, weights, safe, reason };
}

export function isOnCommittee(committee: Committee, id: Hex): boolean {
  return committee.members.includes(id);
}
