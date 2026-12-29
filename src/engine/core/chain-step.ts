import type { BlockContent } from './block.js';
import { isBlockTimestamp } from './timestamps.js';
import { storedBytesOf } from '../content/storage-charge.js';
import { raiseFee } from '../content/escrow.js';

/**
 * The rules a block must satisfy against its own parent that need nothing but
 * the two blocks: T1, the storage state and a commit's fee, and a transfer's
 * arithmetic. One definition, run by `checkLinkedBlock` on a held chain and by
 * `verifyPacket` on a light (G2) claim, so a claim never accepts a step a
 * holder refuses (ARCHITECTURE §13 S29, PROPOSALS D15).
 */
export function chainStepError(block: BlockContent, parent: BlockContent): string | undefined {
  // T1 (D1): time never runs backwards within one chain.
  if (!isBlockTimestamp(block.timestamp)) return 'timestamp must be a safe non-negative integer';
  if (block.timestamp < parent.timestamp) return 'timestamp before parent';
  const storageErr = storageStepError(block, parent);
  if (storageErr) return storageErr;
  if (block.type === 'send') {
    if (typeof block.amount !== 'bigint' || block.amount <= 0n) return 'send amount must be positive';
    if (typeof block.balance !== 'bigint' || block.balance < 0n
      || block.balance !== balanceBase(block, parent) - block.amount) {
      return 'send balance inconsistent';
    }
  } else if (block.type === 'nft-send') {
    if (block.balance !== balanceBase(block, parent)) return 'nft-send must preserve balance';
  }
  return undefined;
}

/**
 * The parent's balance less this block's storage charge (a commit's only) — what every type's
 * own arithmetic starts from (a send subtracts its amount, a receive adds its
 * amount, the rest keep it).
 */
export function balanceBase(block: BlockContent, parent: BlockContent): bigint {
  return parent.balance - (block.storageCharge ?? 0n);
}

/**
 * The storage state carries forward unchanged except on a commit, and a commit
 * that states more than its parent burns the days of grace of the difference
 * (escrow.ts): from the two blocks alone, no clock in it. The fee itself is
 * locked and drained by checkpoints, never by a block (DECISIONS 2026-12-29).
 */
function storageStepError(block: BlockContent, parent: BlockContent): string | undefined {
  if (block.storedBytes !== undefined && !(Number.isSafeInteger(block.storedBytes) && block.storedBytes >= 0)) {
    return 'storedBytes must be a safe non-negative integer';
  }
  if (block.type !== 'storage-commit' && storedBytesOf(block) !== storedBytesOf(parent)) {
    return 'storedBytes changes only on a storage-commit';
  }
  if (block.storageCharge !== undefined && typeof block.storageCharge !== 'bigint') return 'storageCharge must be an integer';
  const expected = block.type === 'storage-commit' ? raiseFee(storedBytesOf(parent), storedBytesOf(block)) : 0n;
  if ((block.storageCharge ?? 0n) !== expected) {
    return `storageCharge ${block.storageCharge ?? 0n} is not the ${expected} milli-UNIT the added bytes cost`;
  }
  if (expected > parent.balance) return 'the balance does not cover what the added bytes cost';
  return undefined;
}
