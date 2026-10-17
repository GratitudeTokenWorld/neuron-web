/**
 * The node's two voting paths: committee finality (live) and the legacy
 * conflict vote (inert — EngineLedger.votes reads every block 'confirmed', so
 * the conflict path is never reached; kept until its caller is migrated).
 */
import type { KeyPair } from '../../core/crypto';
import type { Block as EngineBlock } from '../../engine/core/block';
import { engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { castCommitteeVote, type CommitteeVote } from '../../engine/consensus/finality';

export interface CommitteeContext {
  currentSeed(): string | null | undefined;
  currentEpoch: number;
  totalValidatorWeight(): number;
  committeeSize: number;
  isValidator(pub: string): boolean;
  validatorWeight(pub: string): number;
}

/**
 * For each local bonded validator, VRF self-sortition for `block`'s shard; the
 * votes it wins. Non-validators (the common case) produce nothing — zero
 * common-path cost. The caller counts and gossips each vote.
 */
export function localCommitteeVotes(
  block: EngineBlock, localKeys: Iterable<[string, KeyPair]>, ctx: CommitteeContext,
): CommitteeVote[] {
  if (block.shard === undefined) return [];
  const seed = ctx.currentSeed();
  if (!seed) return [];
  const epoch = ctx.currentEpoch;
  const total = ctx.totalValidatorWeight();
  const committeeSize = ctx.committeeSize;
  const out: CommitteeVote[] = [];
  for (const [pub, keys] of localKeys) {
    if (!ctx.isValidator(pub)) continue;
    let vote: CommitteeVote | null;
    try {
      const enginePriv = engineKeysFromAppPrivate(keys.priv).priv;
      vote = castCommitteeVote(
        enginePriv, pub, { hash: block.hash, shard: block.shard },
        seed, epoch, ctx.validatorWeight(pub), total, committeeSize,
      );
    } catch { continue; }
    if (!vote) continue; // not sorted onto this committee this epoch
    out.push(vote);
  }
  return out;
}

/**
 * Legacy conflict vote: locked accounts are always rejected; otherwise the
 * earliest timestamp wins, ties broken by the lower hash.
 */
export function legacyConflictApproval(
  block: { hash: string; timestamp: number },
  isLocked: boolean,
  siblings: Iterable<string>,
  getBlock: (hash: string) => { timestamp: number } | undefined,
): boolean {
  if (isLocked) return false;
  for (const sibHash of siblings) {
    const sib = getBlock(sibHash);
    if (!sib) continue;
    if (sib.timestamp < block.timestamp || (sib.timestamp === block.timestamp && sibHash < block.hash)) {
      return false;
    }
  }
  return true;
}
