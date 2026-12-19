import { type Block, verifyBlock, computeContentHash } from './block.js';
import { chainStepError } from './chain-step.js';
import { AccountAccumulator, verifyInclusion } from './accumulator.js';
import { verifyAccountHead } from './light-verify.js';
import type { QuorumPolicy } from './attestation.js';
import type { Hex } from './hash.js';

/**
 * Counterparty proof packets (G2): a recipient verifies a transfer — and an NFT's
 * mint record — WITHOUT holding the counterparty's chain, in O(log n). Any holder
 * may build one; nobody need be trusted, since every field is checked against the
 * sender's own signatures. Measured in sim/counterparty.ts (flat in the chain
 * length, vs O(chain)); ARCHITECTURE.md §7.
 *
 * The transfer's own arithmetic is checked against its parent, carried in the
 * packet (D15): the step a holder of the chain checks. Blocks BEFORE the parent
 * are not seen — a light claim trusts the parent's balance (§13 S34).
 */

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
  /** The send's parent, authenticated by `sendBlock.previousHash`: what the arithmetic is checked against. */
  prevBlock: Block;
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
  return {
    openBlock: blocks[0]!,
    headBlock: blocks[blocks.length - 1]!,
    openInclusionProof: acc.proofHex(0),
    sendBlock: blocks[sendIndex]!,
    sendInclusionProof: acc.proofHex(sendIndex),
    prevBlock: blocks[sendIndex - 1]!,
  };
}

/** Build a mint proof from the MINTER's chain, anchored on `tokenId`'s nft-mint. */
export function buildMintProofFromChain(blocks: readonly Block[], tokenId: Hex): MintProof | null {
  if (blocks.length === 0) return null;
  const mintIndex = blocks.findIndex((b) => b.type === 'nft-mint' && b.tokenId === tokenId);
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
  const prev = packet.prevBlock;
  let linked = false;
  try {
    linked = !!prev && computeContentHash(prev) === send.previousHash
      && prev.accountId === send.accountId && prev.index === send.index - 1;
  } catch { linked = false; }   // a malformed parent cannot hash
  if (!linked) return { ok: false, reason: 'packet lacks the send\'s parent' };
  const step = chainStepError(send, prev);
  if (step) return { ok: false, reason: `send arithmetic: ${step}` };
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
  return verifyChainInclusion(
    proof.openBlock, proof.headBlock, proof.openInclusionProof,
    mint, proof.mintInclusionProof, identityPolicy,
  );
}
