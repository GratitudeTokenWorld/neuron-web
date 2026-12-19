import type { Block } from './block.js';
import { verifyBlock } from './block.js';
import { verifyInclusion } from './accumulator.js';
import type { QuorumPolicy } from './attestation.js';
import { checkOpenBlock } from './open-identity.js';
import type { Hex } from './hash.js';

/**
 * Light verification of an account head from O(log n) data, no chain replay:
 * the genesis OPEN block (the shared open rule, `checkOpenBlock`), the HEAD
 * (signed, carrying the accumulator root), and a proof that OPEN is leaf 0 under
 * that root. Proves authenticity only — that the head is the LATEST is the
 * committee's job (`consensus/finality.ts`).
 */

export interface AccountHeadProof {
  openBlock: Block;
  headBlock: Block;
  /** Audit path proving openBlock.hash is leaf 0 under headBlock.accumulatorRoot. */
  openInclusionProof: Hex[];
}

export interface HeadVerification {
  ok: boolean;
  reason?: string;
  accountId?: Hex;
  /** Claimed by an authentic head; recency is not proven here. */
  balance?: bigint;
}

export function verifyAccountHead(proof: AccountHeadProof, identityPolicy: QuorumPolicy): HeadVerification {
  const { openBlock, headBlock, openInclusionProof } = proof;

  if (!verifyBlock(openBlock)) {
    return { ok: false, reason: 'open block failed signature/hash check' };
  }
  const openErr = checkOpenBlock(openBlock, identityPolicy);
  if (openErr) return { ok: false, reason: `open block: ${openErr}` };

  if (!verifyBlock(headBlock)) {
    return { ok: false, reason: 'head block failed signature/hash check' };
  }
  if (headBlock.accountId !== openBlock.accountId) {
    return { ok: false, reason: 'head and open block belong to different accounts' };
  }

  // Leaf 0 under the head's root = the head descends from this verified genesis.
  const treeSize = headBlock.index + 1;
  const included = verifyInclusion(
    headBlock.accumulatorRoot,
    openBlock.hash,
    0,
    treeSize,
    openInclusionProof,
  );
  if (!included) {
    return { ok: false, reason: 'open block is not committed by the head accumulator root' };
  }

  return { ok: true, accountId: headBlock.accountId, balance: headBlock.balance };
}
