import type { Block } from '../../engine/core/block.js';
import { CHALLENGE_WINDOW_MS, type BlockStatus } from './types.js';

/**
 * A held block's status. `settled` tells the caller the challenge-window entry
 * may be freed, which keeps that map bounded to in-window blocks.
 */
export function classifyBlockStatus(args: {
  frozen: boolean; final: boolean; appliedAt: number | undefined; now: number;
}): { status: Exclude<BlockStatus, 'unknown'>; settled: boolean } {
  if (args.frozen) return { status: 'rejected', settled: false };  // frozen by fraud proof
  if (args.final) return { status: 'final', settled: false };      // committee-finalized (V5)
  if (args.appliedAt !== undefined) {
    if (args.now - args.appliedAt < CHALLENGE_WINDOW_MS) return { status: 'pending', settled: false };  // recipient-witnessed window
    return { status: 'confirmed', settled: true };
  }
  return { status: 'confirmed', settled: false };
}

export interface StatusCounts {
  blocks: number; finalBlocks: number; confirmedBlocks: number; pendingBlocks: number; rejectedBlocks: number;
}

/** Counts over held chains by status — this node's view, O(held). */
export function countBlockStatuses(chains: Iterable<readonly Block[]>, statusOf: (hash: string) => BlockStatus): StatusCounts {
  let blocks = 0, finalBlocks = 0, confirmedBlocks = 0, pendingBlocks = 0, rejectedBlocks = 0;
  for (const chain of chains) {
    for (const b of chain) {
      blocks++;
      const st = statusOf(b.hash);
      if (st === 'final') finalBlocks++;
      else if (st === 'confirmed') confirmedBlocks++;
      else if (st === 'pending') pendingBlocks++;
      else if (st === 'rejected') rejectedBlocks++;
    }
  }
  return { blocks, finalBlocks, confirmedBlocks, pendingBlocks, rejectedBlocks };
}
