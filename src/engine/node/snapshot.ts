import type { AccountStore } from './account-store.js';
import { getShard, DEFAULT_NUM_SHARDS } from '../core/partition.js';
import { verifyAccountHead, type AccountHeadProof } from '../core/light-verify.js';
import type { QuorumPolicy } from '../core/attestation.js';
import type { Block } from '../core/block.js';
import type { Hex } from '../core/hash.js';

/**
 * Per-shard snapshot = the shard's light-verifiable head proofs, so a joining node
 * establishes trusted heads by checking each proof independently, without replay.
 */

export interface ShardSnapshot {
  shard: number;
  numShards: number;
  accounts: AccountHeadProof[];
}

export function createShardSnapshot(
  source: AccountStore,
  shard: number,
  numShards: number = DEFAULT_NUM_SHARDS,
): ShardSnapshot {
  const accounts: AccountHeadProof[] = [];
  for (const id of source.accountIds()) {
    if (getShard(id, numShards) !== shard) continue;
    const proof = source.headProof(id);
    if (proof) accounts.push(proof);
  }
  return { shard, numShards, accounts };
}

export interface TrustedHead {
  accountId: Hex;
  head: Block;
  balance: bigint;
}

export interface ApplySnapshotResult {
  trusted: TrustedHead[];
  rejected: number;
}

/** Verifies each head independently; failures are counted, not trusted. */
export function applyShardSnapshot(snapshot: ShardSnapshot, identityPolicy: QuorumPolicy): ApplySnapshotResult {
  const trusted: TrustedHead[] = [];
  let rejected = 0;
  for (const proof of snapshot.accounts) {
    const r = verifyAccountHead(proof, identityPolicy);
    if (r.ok) trusted.push({ accountId: r.accountId!, head: proof.headBlock, balance: r.balance! });
    else rejected++;
  }
  return { trusted, rejected };
}
