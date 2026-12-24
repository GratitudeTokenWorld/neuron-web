import { type Block, verifyBlock, computeContentHash } from './block.js';
import { chainStepError } from './chain-step.js';
import { AccountAccumulator, verifyInclusion } from './accumulator.js';
import { verifyAccountHead } from './light-verify.js';
import {
  checkpointBlockError, checkpointFromHex, checkpointPolicyFrom, lightBackingError, type CheckpointStatement,
} from './checkpoint.js';
import { custodyProof, heldTokens, lightCustodyError, mintsItsToken, type CustodyProof, type TokenStep } from './nft.js';
import type { QuorumPolicy } from './attestation.js';
import type { Hex } from './hash.js';

/**
 * Counterparty proof packets (G2): a recipient verifies a transfer — and an NFT's
 * mint record — WITHOUT holding the counterparty's chain, in O(log n). Any holder
 * may build one; nobody need be trusted, since every field is checked against the
 * sender's own signatures. Measured in sim/counterparty.ts (flat in the chain
 * length, vs O(chain)); ARCHITECTURE.md §7.
 *
 * Every step from the sender's latest checkpoint (or its open) to the send is
 * carried and checked with the holder's step rule (D15), and the send must be
 * covered by credit the anchor's cosigners vouched for (D19 closes §13 S34,
 * `lightBackingError`): blocks before the anchor are what k cosigners replayed.
 */

/**
 * The most blocks a packet may carry between anchor and send. An honest client
 * checkpoints before a send once its chain is `CHECKPOINT_SOFT_BLOCKS` past the
 * anchor (network/node/checkpoints.ts), so only a sender that could not reach
 * the cosigners gets near it. 1,024 sends ≈ 270 KB (MEASURED codec, 258 B each).
 */
export const MAX_PACKET_HISTORY = 1024;

export interface CounterpartyPacket {
  /** Sender's genesis — carries the identity commitment + attestation quorum. */
  openBlock: Block;
  /** Sender's current head — its accumulatorRoot commits the whole history. */
  headBlock: Block;
  /** Audit path: openBlock is leaf 0 under headBlock.accumulatorRoot. */
  openInclusionProof: Hex[];
  /** The transfer being claimed (send or nft-send). */
  sendBlock: Block;
  /** Audit path: sendBlock is leaf `sendBlock.index` under the same root. */
  sendInclusionProof: Hex[];
  /**
   * The sender's chain from its latest checkpoint before the send (or its open)
   * through the send's parent, in order; each authenticated by the next one's
   * `previousHash`, the last by the send's. history[0] is the anchor.
   */
  history: Block[];
  /** The anchor checkpoint's parent — what its statement is checked against. Absent when the anchor is the open. */
  anchorParent?: Block;
  /**
   * nft-send only: that the anchor checkpoint's token root names this token —
   * the sender held it, shown (D24). Absent when the history itself mints it.
   */
  custody?: CustodyProof;
}

/**
 * Proof that an NFT's mint record is on the MINTER's chain. A transfer packet
 * cannot prove what the token IS, and after the first hop the minter is not the
 * sender — without this the token claims but has no content to render.
 */
export interface MintProof {
  /** Minter's genesis — carries the identity commitment + attestation quorum. */
  openBlock: Block;
  /** Minter's current head — its accumulatorRoot commits the whole history. */
  headBlock: Block;
  /** Audit path: openBlock is leaf 0 under headBlock.accumulatorRoot. */
  openInclusionProof: Hex[];
  /** The nft-mint block that defines the token. */
  mintBlock: Block;
  /** Audit path: mintBlock is leaf `mintBlock.index` under the same root. */
  mintInclusionProof: Hex[];
}

export interface PacketVerification {
  ok: boolean;
  reason?: string;
}

/** Build a packet from a full, in-order chain; recomputes the accumulator. */
export function buildPacketFromChain(blocks: readonly Block[], sendHash: Hex): CounterpartyPacket | null {
  if (blocks.length === 0) return null;
  const sendIndex = blocks.findIndex((b) => b.hash === sendHash);
  if (sendIndex < 1) return null;   // index 0 is the open, never a transfer
  const acc = new AccountAccumulator();
  for (const b of blocks) acc.append(b.hash);
  let anchor = sendIndex - 1;
  while (anchor > 0 && blocks[anchor]!.type !== 'checkpoint') anchor--;
  const send = blocks[sendIndex]!;
  const custody = anchor > 0 && send.type === 'nft-send' && send.tokenId ? anchorCustody(blocks, blocks[anchor]!, send.tokenId) : undefined;
  return {
    openBlock: blocks[0]!,
    headBlock: blocks[blocks.length - 1]!,
    openInclusionProof: acc.proofHex(0),
    sendBlock: send,
    sendInclusionProof: acc.proofHex(sendIndex),
    history: blocks.slice(anchor, sendIndex),
    ...(anchor > 0 ? { anchorParent: blocks[anchor - 1]! } : {}),
    ...(custody ? { custody } : {}),
  };
}

/** The proof that checkpoint `anchor` of `chain` (genesis first, complete) vouches for `tokenId`, if it does. */
export function anchorCustody(chain: readonly TokenStep[], anchor: Block, tokenId: Hex): CustodyProof | undefined {
  try {
    const s = checkpointFromHex(anchor.checkpoint).statement;
    return custodyProof(heldTokens(chain, s.throughIndex, s.pendingReceives), tokenId);
  } catch { return undefined; }
}

/** Build a mint proof from the MINTER's chain, anchored on `tokenId`'s nft-mint. */
export function buildMintProofFromChain(blocks: readonly Block[], tokenId: Hex): MintProof | null {
  if (blocks.length === 0) return null;
  const mintIndex = blocks.findIndex((b) => b.tokenId === tokenId && mintsItsToken(b));
  if (mintIndex < 0) return null;
  const acc = new AccountAccumulator();
  for (const b of blocks) acc.append(b.hash);
  return {
    openBlock: blocks[0]!,
    headBlock: blocks[blocks.length - 1]!,
    openInclusionProof: acc.proofHex(0),
    mintBlock: blocks[mintIndex]!,
    mintInclusionProof: acc.proofHex(mintIndex),
  };
}

/**
 * Shared by both proof shapes, so neither can skip it: the head is authentic
 * (verified-human genesis, signed head) and `block` is committed by its root.
 */
function verifyChainInclusion(
  openBlock: Block,
  headBlock: Block,
  openInclusionProof: Hex[],
  block: Block,
  blockInclusionProof: Hex[],
  identityPolicy: QuorumPolicy,
): PacketVerification {
  const head = verifyAccountHead({ openBlock, headBlock, openInclusionProof }, identityPolicy);
  if (!head.ok) return { ok: false, reason: `head: ${head.reason}` };

  if (block.accountId !== headBlock.accountId) {
    return { ok: false, reason: 'block belongs to a different account' };
  }
  if (!verifyBlock(block)) return { ok: false, reason: 'block failed signature/hash check' };

  const included = verifyInclusion(
    headBlock.accumulatorRoot,
    block.hash,
    block.index,
    headBlock.index + 1,
    blockInclusionProof,
  );
  if (!included) return { ok: false, reason: 'block is not committed by the head accumulator root' };
  return { ok: true };
}

/**
 * Recipient's full check: chain inclusion, addressed to `recipient`, and the
 * transfer's arithmetic against its parent (S29: without it an attested sender
 * holding MINT was credited 1,000 × MINT by the recipient's claim).
 */
export function verifyPacket(
  packet: CounterpartyPacket,
  recipient: Hex,
  identityPolicy: QuorumPolicy,
): PacketVerification {
  const send = packet.sendBlock;
  if (send.type !== 'send' && send.type !== 'nft-send') {
    return { ok: false, reason: 'packet block is not a send' };
  }
  if (send.recipient !== recipient) return { ok: false, reason: 'send is not addressed to this recipient' };
  const included = verifyChainInclusion(
    packet.openBlock, packet.headBlock, packet.openInclusionProof,
    send, packet.sendInclusionProof, identityPolicy,
  );
  if (!included.ok) return included;
  const history = packet.history;
  if (!Array.isArray(history) || history.length === 0) return { ok: false, reason: 'packet lacks the send\'s parent' };
  if (history.length > MAX_PACKET_HISTORY) return { ok: false, reason: 'packet history too long: the sender has not checkpointed' };
  // [anchor, …, parent, send], each authenticated by its successor's previousHash.
  const steps = [...history, send];
  for (let i = 0; i + 1 < steps.length; i++) {
    const a = steps[i]!, b = steps[i + 1]!;
    let linked = false;
    try {
      linked = !!a && computeContentHash(a) === b.previousHash && a.hash === b.previousHash
        && a.accountId === send.accountId && a.index === b.index - 1;
    } catch { linked = false; }   // a malformed block cannot hash
    if (!linked) return { ok: false, reason: i === steps.length - 2 ? 'packet lacks the send\'s parent' : 'packet history is not one chain' };
    const step = chainStepError(b, a);
    if (step) return { ok: false, reason: i === steps.length - 2 ? `send arithmetic: ${step}` : `history step ${b.index}: ${step}` };
  }
  // The anchor: the open (already verified as leaf 0 under the head) or a cosigned checkpoint.
  const anchor = history[0]!;
  let statement: CheckpointStatement | undefined;
  if (anchor.type === 'open') {
    if (anchor.hash !== packet.openBlock.hash) return { ok: false, reason: 'history does not start at the open' };
  } else if (anchor.type === 'checkpoint') {
    const parent = packet.anchorParent;
    let parentOk = false;
    try { parentOk = !!parent && computeContentHash(parent) === parent.hash && parent.hash === anchor.previousHash; } catch { parentOk = false; }
    if (!parentOk) return { ok: false, reason: 'packet lacks the checkpoint\'s parent' };
    const stepErr = chainStepError(anchor, parent!);
    if (stepErr) return { ok: false, reason: `checkpoint step: ${stepErr}` };
    const cpErr = checkpointBlockError(anchor, parent!, undefined, checkpointPolicyFrom(identityPolicy));
    if (cpErr) return { ok: false, reason: cpErr };
    statement = checkpointFromHex(anchor.checkpoint).statement;
  } else {
    return { ok: false, reason: 'history does not start at a checkpoint or the open' };
  }
  const backing = lightBackingError(steps, statement?.pending ?? 0n);
  if (backing) return { ok: false, reason: backing };
  if (send.type === 'nft-send') {
    const custody = lightCustodyError(steps, statement, packet.custody);
    if (custody) return { ok: false, reason: custody };
  }
  return { ok: true };
}

/**
 * Verify a token's mint against the minter's chain. A relay can serve this but
 * cannot invent a token, re-point it at other content, or claim another's mint.
 */
export function verifyMintProof(
  proof: MintProof,
  tokenId: Hex,
  identityPolicy: QuorumPolicy,
): PacketVerification {
  const mint = proof.mintBlock;
  if (mint.type !== 'nft-mint') return { ok: false, reason: 'proof block is not an nft-mint' };
  if (mint.tokenId !== tokenId) return { ok: false, reason: 'mint block is for a different token' };
  if (!mint.contentRef) return { ok: false, reason: 'mint block has no content reference' };
  if (!mintsItsToken(mint)) return { ok: false, reason: 'the token id is not this mint\'s own' };
  return verifyChainInclusion(
    proof.openBlock, proof.headBlock, proof.openInclusionProof,
    mint, proof.mintInclusionProof, identityPolicy,
  );
}
