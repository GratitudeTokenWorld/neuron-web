import { describe, it, expect } from 'vitest';
import {
  buildSenderChain,
  buildPacket,
  verifyPacket,
  measureCounterparty,
  wireBytes,
} from './counterparty.js';
import { testIdentityPolicy } from '../core/test-identity.js';
import { CHECKPOINT_SOFT_BLOCKS } from '../core/checkpoint.js';

const POLICY = testIdentityPolicy();


/** The recipient under test: a 33-byte key, as the block codec carries one. */
const R = '03' + 'cafe01'.repeat(10) + 'cafe';
describe('G2 — counterparty verification by proof, not chain replication', () => {
  it('a recipient verifies a payment from the compact packet alone', () => {
    const chain = buildSenderChain(64, 32, R);
    const packet = buildPacket(chain, 32);
    expect(verifyPacket(packet, R, POLICY)).toEqual({ ok: true });
  });

  it('packet cost: O(log n) + the blocks since the last checkpoint (D19); without checkpoints it is O(n)', () => {
    const lengths = [64, 256, 1024];
    const never = measureCounterparty(lengths);
    // eslint-disable-next-line no-console
    console.log('\n  never checkpointed: packet KB = ' + never.map(c => (c.packetBytes / 1024).toFixed(1)).join(', '));
    // A sender that never checkpoints ships its whole history: the packet grows with the chain.
    expect(never[2]!.packetBytes / never[0]!.packetBytes).toBeGreaterThan(8);
    const costs = measureCounterparty(lengths, 16);

    // eslint-disable-next-line no-console
    console.log('\n  chain len   full-chain KB   packet KB   proof hashes   saving');
    for (const c of costs) {
      // eslint-disable-next-line no-console
      console.log(
        `  ${String(c.chainLength).padEnd(11)} ${(c.fullChainBytes / 1024).toFixed(1).padEnd(15)} ${(c.packetBytes / 1024).toFixed(2).padEnd(11)} ${String(c.proofHashes).padEnd(14)} ${(c.fullChainBytes / c.packetBytes).toFixed(1)}x`,
      );
    }

    const first = costs[0]!;
    const last = costs[costs.length - 1]!;
    const chainGrowth = last.fullChainBytes / first.fullChainBytes;
    const packetGrowth = last.packetBytes / first.packetBytes;

    // Chain replication grew ~linearly with the 16x length sweep …
    expect(chainGrowth).toBeGreaterThan(8);
    // … with a checkpoint every 16 blocks the packet is 16 blocks of history plus
    // 2 audit paths of ~log2(n) hashes: it barely grows.
    expect(packetGrowth).toBeLessThan(1.5);
    for (const c of costs) {
      expect(c.proofHashes).toBeLessThanOrEqual(2 * Math.ceil(Math.log2(c.chainLength)));
    }
  });

  it('rejects tampering: wrong recipient, altered amount, foreign proof', () => {
    const chain = buildSenderChain(32, 16, R);
    const packet = buildPacket(chain, 16);

    // Not addressed to us.
    expect(verifyPacket(packet, 'beef02', POLICY).ok).toBe(false);

    // Amount altered after signing — content hash breaks.
    const forgedAmount = {
      ...packet,
      sendBlock: { ...packet.sendBlock, amount: 999_999n },
    };
    expect(verifyPacket(forgedAmount, R, POLICY).ok).toBe(false);

    // A send block swapped in from a DIFFERENT chain (valid in isolation, but not
    // committed by this head's accumulator root) — the inclusion proof catches it.
    const other = buildSenderChain(32, 16, R);
    const swapped = {
      ...packet,
      sendBlock: other.blocks[16]!,
      sendInclusionProof: other.accumulator.proofHex(16),
    };
    const swappedResult = verifyPacket(swapped, R, POLICY);
    expect(swappedResult.ok).toBe(false);
    expect(swappedResult.reason).toContain('different account');

    // Truncated proof.
    const truncated = { ...packet, sendInclusionProof: packet.sendInclusionProof.slice(1) };
    expect(verifyPacket(truncated, R, POLICY).ok).toBe(false);
  });

  it('steady state: recipient keeps O(1) per counterparty; the packet is bounded by the checkpoint segment', () => {
    // What the recipient must RETAIN after claiming: its own receive block. The
    // packet itself is discardable post-verification (re-servable by any holder);
    // even keeping it is O(log n). Compare both against the chain it replaced.
    // With honest checkpointing (every CHECKPOINT_SOFT_BLOCKS) the packet is
    // bounded by that segment, not the chain's age.
    const every = new Set(Array.from({ length: 7 }, (_, i) => (i + 1) * CHECKPOINT_SOFT_BLOCKS));
    const chain = buildSenderChain(2048, 1800, R, undefined, every);
    const packet = buildPacket(chain, 1800);
    expect(verifyPacket(packet, R, POLICY)).toEqual({ ok: true });
    expect(packet.history.length).toBeLessThanOrEqual(CHECKPOINT_SOFT_BLOCKS);
    const chainBytes = chain.blocks.reduce((sum, b) => sum + wireBytes(b), 0);
    expect(wireBytes(packet)).toBeLessThan(chainBytes / 6);
  });
});
