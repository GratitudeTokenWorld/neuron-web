import type { Hex } from '../core/hash.js';
import type { ValidatorRegistry } from './validators.js';
import type { Equivocation } from './vote.js';

/** Equivocation (two votes in one conflict) is self-signed evidence: burn the whole bond and bar the validator. */

export interface SlashRecord {
  voterId: Hex;
  burned: bigint;
  reason: string;
}

export function slashForEquivocation(registry: ValidatorRegistry, eq: Equivocation): SlashRecord {
  const burned = registry.slash(eq.voterId);
  return { voterId: eq.voterId, burned, reason: `equivocation in conflict ${eq.groupKey}` };
}

/** Once per distinct validator. */
export function applyEquivocationSlashes(
  registry: ValidatorRegistry,
  equivocations: readonly Equivocation[],
): SlashRecord[] {
  const seen = new Set<Hex>();
  const records: SlashRecord[] = [];
  for (const eq of equivocations) {
    if (seen.has(eq.voterId)) continue;
    seen.add(eq.voterId);
    records.push(slashForEquivocation(registry, eq));
  }
  return records;
}
