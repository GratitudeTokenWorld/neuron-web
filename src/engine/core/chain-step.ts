import type { BlockContent } from './block.js';
import { isBlockTimestamp } from './timestamps.js';

/**
 * The rules a block must satisfy against its own parent that need nothing but
 * the two blocks: T1, and a transfer's arithmetic. One definition, run by
 * `checkLinkedBlock` on a held chain and by `verifyPacket` on a light (G2)
 * claim, so a claim never accepts a step a holder refuses (ARCHITECTURE §13
 * S29, PROPOSALS D15).
 */
export function chainStepError(block: BlockContent, parent: BlockContent): string | undefined {
  // T1 (D1): time never runs backwards within one chain.
  if (!isBlockTimestamp(block.timestamp)) return 'timestamp must be a safe non-negative integer';
  if (block.timestamp < parent.timestamp) return 'timestamp before parent';
  if (block.type === 'send') {
    if (typeof block.amount !== 'bigint' || block.amount <= 0n) return 'send amount must be positive';
    if (typeof block.balance !== 'bigint' || block.balance < 0n || block.balance !== parent.balance - block.amount) {
      return 'send balance inconsistent';
    }
  } else if (block.type === 'nft-send') {
    if (block.balance !== parent.balance) return 'nft-send must preserve balance';
  }
  return undefined;
}
