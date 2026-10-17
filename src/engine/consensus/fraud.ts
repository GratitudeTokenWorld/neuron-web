import { type Block, verifyBlock } from '../core/block.js';
import type { Hex } from '../core/hash.js';

/**
 * Double-spend fraud proof: two blocks signed by one account at the same
 * (index, previousHash) are self-incriminating, so a recipient in ANOTHER shard
 * can reject the transfer and trigger slashing without any shard's cooperation —
 * a captured sender-shard committee cannot hide it (ARCHITECTURE.md §5.1).
 */

export interface DoubleSpendEvidence {
  accountId: Hex;
  index: number;
  previousHash: Hex;
  a: Block;
  b: Block;
}

/** Build evidence iff `a` and `b` are a genuine double-spend by one account. */
export function proveDoubleSpend(a: Block, b: Block): DoubleSpendEvidence | null {
  if (a.accountId !== b.accountId) return null;
  if (a.hash === b.hash) return null;
  if (a.index !== b.index || a.previousHash !== b.previousHash) return null;
  return { accountId: a.accountId, index: a.index, previousHash: a.previousHash, a, b };
}

/** Both blocks valid and genuinely conflicting. */
export function verifyDoubleSpend(ev: DoubleSpendEvidence): boolean {
  const { a, b } = ev;
  return (
    a.accountId === b.accountId &&
    a.hash !== b.hash &&
    a.index === b.index &&
    a.previousHash === b.previousHash &&
    verifyBlock(a) &&
    verifyBlock(b)
  );
}
