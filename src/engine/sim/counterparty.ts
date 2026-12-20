import { generateKeyPair, type KeyPair } from '../core/keys.js';
import { AccountAccumulator } from '../core/accumulator.js';
import { createOpenBlock, createBlock, MINT_AMOUNT, type Block } from '../core/block.js';
import { deriveCommitment } from '../core/identity.js';
import { buildPacketFromChain, type CounterpartyPacket } from '../core/counterparty-proof.js';
import { canonicalJson, utf8ToBytes, type Hex } from '../core/hash.js';
import { attestAt, TEST_ATTESTERS } from '../core/test-identity.js';
import type { TypedAttestation } from '../core/attestation.js';

// The packet type + verifier were promoted into the engine proper
// (core/counterparty-proof.ts) when G2 was implemented; the sim re-exports
// them so the measurement harness and tests keep one import site.
export { verifyPacket, buildPacketFromChain, type CounterpartyPacket, type PacketVerification } from '../core/counterparty-proof.js';

/**
 * G2 measured: counterparty verification by PROOF instead of chain replication.
 *
 * Today (the G2 violation) a recipient pulls the sender's ENTIRE chain to verify
 * one payment and keeps it — O(chain length) bytes per counterparty, unbounded
 * for a high-counterparty account (a merchant paid by 100k people holds 100k
 * chains). The designed fix (ARCHITECTURE.md §1.2, "verify without
 * holding") is a compact packet a super-node can serve:
 *
 *   { openBlock, headBlock, openInclusionProof,   ← verifyAccountHead: the head
 *                                                    is the tip of a chain whose
 *                                                    genesis proves a verified
 *                                                    human (O(log n))
 *     sendBlock, sendInclusionProof }             ← the payment is committed by
 *                                                    that same head (O(log n))
 *
 * The recipient verifies the packet, writes its own receive block, and DROPS the
 * sender's chain — per-payment cost is O(log n), per-counterparty steady state is
 * O(1). This module builds real signed chains, real RFC-6962 proofs, and measures
 * both paths so the gap is a number, not an argument.
 */

export interface SenderChain {
  keys: KeyPair;
  blocks: Block[];
  accumulator: AccountAccumulator;
  attester: KeyPair;
}

/** Build a real signed sender chain of `length` blocks with a send at `sendIndex`. */
/** A recipient key for the sends that are not the one under test (a key's width: the codec carries 33 bytes). */
export const FILLER_RECIPIENT: Hex = '02' + '00'.repeat(32);

export function buildSenderChain(
  length: number,
  sendIndex: number,
  recipient: Hex = FILLER_RECIPIENT,
  /** A live-attested identity (the deploy probes); default: the test attesters at t = 1000. */
  identity?: { keys: KeyPair; nullifier: string; attestations: TypedAttestation[]; timestamp: number },
): SenderChain {
  if (length < 2 || sendIndex < 1 || sendIndex >= length) {
    throw new RangeError(`need length ≥ 2 and 1 ≤ sendIndex < length (got ${length}, ${sendIndex})`);
  }
  const keys = identity?.keys ?? generateKeyPair();
  const attester = TEST_ATTESTERS[0]!;
  const nullifier = identity?.nullifier ?? keys.pub.slice(0, 16);
  const t0 = identity?.timestamp ?? 1000;
  const commitment = deriveCommitment(nullifier, keys.pub);
  const accumulator = new AccountAccumulator();
  const blocks: Block[] = [];
  blocks.push(
    createOpenBlock(
      {
        accountId: keys.pub,
        identityCommitment: commitment,
        attestations: identity?.attestations ?? attestAt(keys.pub, commitment, t0),
        timestamp: t0,
      },
      keys.priv,
      accumulator,
    ),
  );
  let balance = MINT_AMOUNT;
  for (let i = 1; i < length; i++) {
    balance -= 1n;
    blocks.push(
      createBlock(
        {
          accountId: keys.pub,
          index: i,
          type: 'send',
          previousHash: blocks[i - 1]!.hash,
          shard: blocks[0]!.shard,
          timestamp: t0 + i,
          balance,
          recipient: i === sendIndex ? recipient : FILLER_RECIPIENT,
          amount: 1n,
        },
        keys.priv,
        accumulator,
      ),
    );
  }
  return { keys, blocks, accumulator, attester };
}

/** What a super-node holding the sender's chain would serve to the recipient. */
export function buildPacket(chain: SenderChain, sendIndex: number): CounterpartyPacket {
  return buildPacketFromChain(chain.blocks, chain.blocks[sendIndex]!.hash)!;
}

/** Canonical on-wire size of any JSON-able value (bigint-safe via canonicalJson). */
export function wireBytes(value: unknown): number {
  return utf8ToBytes(canonicalJson(value)).length;
}

export interface CounterpartyCost {
  chainLength: number;
  /** Today's path (G2): pull + keep the whole sender chain. */
  fullChainBytes: number;
  /** Fixed path: the compact packet, then drop everything but own receive. */
  packetBytes: number;
  /** Hashes in the two inclusion proofs — the O(log n) part, explicitly. */
  proofHashes: number;
}

/** Sweep chain lengths and measure both verification paths on real chains. */
export function measureCounterparty(chainLengths: number[]): CounterpartyCost[] {
  return chainLengths.map((length) => {
    const sendIndex = length >> 1;
    const chain = buildSenderChain(length, sendIndex);
    const packet = buildPacket(chain, sendIndex);
    return {
      chainLength: length,
      fullChainBytes: chain.blocks.reduce((sum, b) => sum + wireBytes(b), 0),
      packetBytes: wireBytes(packet),
      proofHashes: packet.openInclusionProof.length + packet.sendInclusionProof.length,
    };
  });
}
