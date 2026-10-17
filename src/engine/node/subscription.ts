import { getShard, DEFAULT_NUM_SHARDS } from '../core/partition.js';
import type { Hex } from '../core/hash.js';

/**
 * A node's interest set. Light clients want own + followed accounts only — never
 * their whole shard, which would pull in every co-resident account (O(N)).
 * Super-nodes add whole shards: O(N / numShards) each, spread across many.
 */
export class Subscription {
  readonly ownAccounts = new Set<Hex>();
  readonly followed = new Set<Hex>();
  readonly shards = new Set<number>();

  constructor(readonly numShards: number = DEFAULT_NUM_SHARDS) {}

  own(accountId: Hex): this {
    this.ownAccounts.add(accountId);
    return this;
  }

  follow(accountId: Hex): this {
    this.followed.add(accountId);
    return this;
  }

  unfollow(accountId: Hex): this {
    this.followed.delete(accountId);
    return this;
  }

  /** Super-node only: subscribe to an entire shard. */
  subscribeShard(shard: number): this {
    this.shards.add(shard);
    return this;
  }

  wants(accountId: Hex): boolean {
    if (this.ownAccounts.has(accountId) || this.followed.has(accountId)) return true;
    if (this.shards.size > 0 && this.shards.has(getShard(accountId, this.numShards))) return true;
    return false;
  }

  /** Distinct own + followed accounts. */
  interestSize(): number {
    const ids = new Set<Hex>([...this.ownAccounts, ...this.followed]);
    return ids.size;
  }
}
