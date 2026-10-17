import type { Block } from '../core/block.js';
import type { AccountStore } from './account-store.js';
import type { Hex } from '../core/hash.js';

/** Account-scoped delta sync: catch up one account by fetching only its tail, never the network's history. */

export interface DeltaRequest {
  accountId: Hex;
  /** Highest block index already held (-1 if the account is unknown). */
  haveIndex: number;
}

export function deltaRequestFor(dest: AccountStore, accountId: Hex): DeltaRequest {
  const head = dest.head(accountId);
  return { accountId, haveIndex: head ? head.index : -1 };
}

/** Blocks with index > haveIndex for one account — O(tail), not O(store). */
export function serveDelta(source: AccountStore, req: DeltaRequest): Block[] {
  const chain = source.chain(req.accountId);
  const from = Math.max(0, req.haveIndex + 1);
  return chain.slice(from) as Block[];
}

export interface ApplyDeltaResult {
  applied: number;
  reason?: string;
}

/** Stops at the first invalid block. */
export function applyDelta(dest: AccountStore, blocks: readonly Block[]): ApplyDeltaResult {
  let applied = 0;
  for (const b of blocks) {
    const r = dest.apply(b);
    if (!r.ok) return { applied, reason: r.reason };
    applied++;
  }
  return { applied };
}

export function syncAccount(dest: AccountStore, source: AccountStore, accountId: Hex): ApplyDeltaResult {
  return applyDelta(dest, serveDelta(source, deltaRequestFor(dest, accountId)));
}
