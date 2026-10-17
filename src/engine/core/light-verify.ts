import type { Block } from './block.js';
import { verifyBlock, GENESIS_PREV } from './block.js';
import { verifyInclusion } from './accumulator.js';
import { checkQuorum, type QuorumPolicy } from './attestation.js';
import type { Hex } from './hash.js';

/**
 * Light verification of an account head from O(log n) data, no chain replay:
 * the genesis OPEN block (identity commitment + attestation quorum), the HEAD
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

  if (openBlock.type !== 'open' || openBlock.index !== 0 || openBlock.previousHash !== GENESIS_PREV) {
    return { ok: false, reason: 'open block is not a valid genesis block' };
  }
  if (!verifyBlock(openBlock)) {
    return { ok: false, reason: 'open block failed signature/hash check' };
  }

  if (!openBlock.identityCommitment || !openBlock.attestations) {
    return { ok: false, reason: 'open block missing identity commitment or attestations' };
  }
  const quorum = checkQuorum(openBlock.attestations, openBlock.identityCommitment, identityPolicy);
  if (!quorum.ok) {
    return { ok: false, reason: `identity quorum failed: ${quorum.reason}` };
  }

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
