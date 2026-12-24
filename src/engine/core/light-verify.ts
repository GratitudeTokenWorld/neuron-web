import type { Block } from './block.js';
import { verifyBlock } from './block.js';
import { verifyInclusion } from './accumulator.js';
import type { QuorumPolicy } from './attestation.js';
import { checkOpenBlock } from './open-identity.js';
import { checkpointPolicyFrom, cosignedStatement } from './checkpoint.js';
import type { Hex } from './hash.js';

/**
 * Light verification of an account head from O(log n) data, no chain replay:
 * the genesis OPEN block (the shared open rule, `checkOpenBlock`), the HEAD
 * (signed, carrying its segment's root), and that the head descends from that
 * open. Leaf 0 under the head's root is the open itself, or — once the chain
 * has a permanent checkpoint — that checkpoint (`base`), whose k cosigners name
 * the genesis of the chain they replayed. A second chain of the same key, opened
 * without attestations, therefore proves nothing: nobody cosigned it. Proves
 * authenticity only — that the head is the LATEST is the
 * committee's job (`consensus/finality.ts`).
 */

export interface AccountHeadProof {
  openBlock: Block;
  headBlock: Block;
  /** The permanent checkpoint the head's segment starts at; absent while it starts at the open. */
  base?: Block;
  /** Audit path proving leaf 0 (`base`, else the open) under headBlock.accumulatorRoot. */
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

  const { base } = proof;
  if (base) {
    const s = cosignedStatement(base, headBlock.accountId, checkpointPolicyFrom(identityPolicy));
    if (typeof s === 'string') return { ok: false, reason: `base: ${s}` };
    if (s.genesis !== openBlock.hash) return { ok: false, reason: 'base checkpoint names another open' };
  }
  const leaf = base ?? openBlock;
  if (!verifyInclusion(headBlock.accumulatorRoot, leaf.hash, 0, headBlock.index - leaf.index + 1, openInclusionProof)) {
    return { ok: false, reason: 'open block is not committed by the head accumulator root' };
  }

  return { ok: true, accountId: headBlock.accountId, balance: headBlock.balance };
}
