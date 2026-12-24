import { describe, it, expect } from 'vitest';
import type { EngineLedger } from './engine-ledger.js';
import { testLedger } from './test-ledger.js';
import { all, append, checkpoint, copy, head, mint, open, pub, send, T0, type Chain } from './test-chains.js';
import { testIdentityPolicy } from '../engine/core/test-identity.js';
import { buildMintProofFromChain, buildPacketFromChain, verifyMintProof, verifyPacket, type CounterpartyPacket } from '../engine/core/counterparty-proof.js';
import { verifyAccountHead } from '../engine/core/light-verify.js';
import { segmentPath, segmentStarts } from '../engine/core/accumulator.js';
import { D21_DEFAULTS } from '../engine/core/checkpoint.js';
import type { Block } from '../engine/core/block.js';

/** §4.6 prerequisite 1: the accumulator restarts at a permanent checkpoint, and proofs cross that cut only through k cosigners. */
const POLICY = testIdentityPolicy('testnet');
const PERIOD = D21_DEFAULTS.ubiPeriodMs;   // the production checkpoint period, a year

function replay(blocks: readonly Block[]): EngineLedger {
  const v = testLedger();
  for (const b of blocks) { const r = v.addBlock(b); if (!r.success) throw new Error(`${b.type}#${b.index}: ${r.error}`); }
  return v;
}
/** Three segments: [open, mint, send] [cp, send] [cp a year on, send]. */
function threeSegments(): { alice: Chain; bob: Chain; sends: Block[]; token: Block } {
  const alice = open(T0 - 2 * PERIOD), bob = open(T0 - 2 * PERIOD);
  const token = mint(alice);
  const sends = [send(alice, bob, 100n)];
  checkpoint(alice, replay(all(alice)));
  sends.push(send(alice, bob, 200n));
  append(alice, { type: 'update', updates: { username: 'alice' } }, PERIOD);
  checkpoint(alice, replay(all(alice)));
  sends.push(send(alice, bob, 300n));
  return { alice, bob, sends, token };
}

describe('segment proofs', () => {
  it('a send or mint of any segment is proven under one head', () => {
    const { alice, bob, sends, token } = threeSegments();
    expect(segmentStarts(alice.blocks)).toEqual([0, 3, 6]);
    for (const s of sends) {
      const p = buildPacketFromChain(alice.blocks, s.hash)!;
      expect(p.base?.hash).toBe(alice.blocks[6]!.hash);
      expect(p.sendClosed === undefined).toBe(s === sends[2]);
      expect(verifyPacket(p, pub(bob), POLICY)).toEqual({ ok: true });
    }
    const m = buildMintProofFromChain(alice.blocks, token.tokenId!)!;
    expect(verifyMintProof(m, token.tokenId!, POLICY)).toEqual({ ok: true });
  });

  it('a holder of the suffix alone proves its blocks: the base checkpoint stands for everything before it', () => {
    const { alice, bob, sends } = threeSegments();
    const suffix = alice.blocks.slice(6);
    const starts = [0];
    const at = suffix.findIndex(b => b.hash === sends[2]!.hash);
    const packet: CounterpartyPacket = {
      openBlock: alice.blocks[0]!, headBlock: head(alice), base: suffix[0]!,
      openInclusionProof: segmentPath(suffix, starts, 0).proof,
      sendBlock: sends[2]!, sendInclusionProof: segmentPath(suffix, starts, at).proof,
      history: suffix.slice(0, at), anchorParent: alice.blocks[5]!,
    };
    expect(verifyPacket(packet, pub(bob), POLICY)).toEqual({ ok: true });
  });

  it('refuses a base or closing checkpoint that k cosigners did not sign over THIS open', () => {
    const { alice, bob, sends } = threeSegments();
    const p = buildPacketFromChain(alice.blocks, sends[0]!.hash)!;
    // Eve's second chain under the same key: genuine cosigned checkpoint, another open.
    const other = open(T0 - 2 * PERIOD);
    expect(verifyAccountHead({ ...p, openBlock: other.blocks[0]! }, POLICY)).toMatchObject({ ok: false });
    const forged = copy(alice);
    forged.blocks.length = 3;
    const rebuilt = copy(forged);
    checkpoint(rebuilt, replay(all(rebuilt)), { lie: s => ({ ...s, genesis: 'ee'.repeat(32) }) });
    send(rebuilt, bob, 1n);
    const q = buildPacketFromChain(rebuilt.blocks, head(rebuilt).hash)!;
    expect(verifyAccountHead(q, POLICY)).toEqual({ ok: false, reason: 'base checkpoint names another open' });
    expect(replay(all(forged)).addBlock(rebuilt.blocks[3]!)).toEqual({ success: false, error: 'checkpoint names another genesis' });
    // The same segment closed by a record over another open; and a later anchor that names one.
    expect(verifyPacket({ ...p, sendClosed: { checkpoint: rebuilt.blocks[3]!, start: 0 } }, pub(bob), POLICY).reason).toBe('closed segment: another open');
    const late = copy(alice);
    checkpoint(late, replay(all(late)), { lie: s => ({ ...s, genesis: 'ee'.repeat(32) }) });
    send(late, bob, 1n);
    expect(verifyPacket(buildPacketFromChain(late.blocks, head(late).hash)!, pub(bob), POLICY).reason).toBe('checkpoint names another open');
    // Not cosigned at all.
    const bare = copy(forged);
    checkpoint(bare, replay(all(bare)), { signers: [alice.keys, bob.keys] });
    send(bare, bob, 1n);
    expect(verifyAccountHead(buildPacketFromChain(bare.blocks, head(bare).hash)!, POLICY).reason).toMatch(/cosigned by 0\/2/);
    // The closed segment's own checkpoint, swapped for one that did not close it; and a send it never covered.
    expect(verifyPacket({ ...p, sendClosed: { checkpoint: alice.blocks[6]!, start: 0 } }, pub(bob), POLICY).ok).toBe(false);
    expect(verifyPacket({ ...p, sendClosed: undefined }, pub(bob), POLICY).ok).toBe(false);
    const stray = copy(forged);
    send(stray, bob, 9n);
    expect(verifyPacket({ ...p, sendBlock: head(stray) }, pub(bob), POLICY).reason).toMatch(/closed segment/);
    // Omitting the base: the open is no longer a leaf of the head's tree.
    expect(verifyAccountHead({ ...p, base: undefined }, POLICY).ok).toBe(false);
    // A malformed hint never throws.
    for (const start of [-1, 1.5, NaN, 99]) expect(verifyPacket({ ...p, sendClosed: { ...p.sendClosed!, start } }, pub(bob), POLICY).ok).toBe(false);
  });
});
