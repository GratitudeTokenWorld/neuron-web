import { hash, utf8ToBytes, type Hex } from './hash.js';

/**
 * Account → shard placement. Deliberately DETERMINISTIC (anyone computes it
 * without coordination) and so grindable — safe only because validator→committee
 * assignment is separate and VRF-random (`consensus/sortition.ts`); keep the two
 * mappings separate (ARCHITECTURE.md §4.1, §5.2).
 */

/** 2^12: spreads 1B accounts while keeping each shard's committee populated. Tunable per network. */
export const DEFAULT_NUM_SHARDS = 4096;

/** Full 32-byte digest reduced mod numShards, avoiding low-byte modulo bias. */
export function getShard(accountId: Hex | string, numShards: number = DEFAULT_NUM_SHARDS): number {
  if (!Number.isInteger(numShards) || numShards <= 0) {
    throw new RangeError(`numShards must be a positive integer, got ${numShards}`);
  }
  if (numShards === 1) return 0;
  const digest = hash(utf8ToBytes(accountId));
  let rem = 0;
  for (const byte of digest) {
    rem = (rem * 256 + byte) % numShards;
  }
  return rem;
}

export function isInSubscribedShards(
  accountId: Hex | string,
  subscribed: ReadonlySet<number>,
  numShards: number = DEFAULT_NUM_SHARDS,
): boolean {
  return subscribed.has(getShard(accountId, numShards));
}
