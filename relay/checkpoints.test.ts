import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { encodeBlock } from '../src/engine/core/block.js';
import { checkpointToHex, decodeStatement, checkpointFromHex } from '../src/engine/core/checkpoint.js';
import { blockFromBase64 } from '../src/engine/core/block-codec.js';
import { verifyPacket } from '../src/engine/core/counterparty-proof.js';
import { TEST_ATTESTERS, testIdentityPolicy } from '../src/engine/core/test-identity.js';
import { archiveEngineBlock, clearEngineBlocks, engineBlockStore } from './engine-blocks.js';
import { buildHeadProof } from './block-queries.js';
import { clearCosignerLedgers, cosignCheckpoint, cosignerLedger, REBUILD_MIN_MS } from './checkpoints.js';
import { TestChain } from './test-chains.js';

const archive = (...chains: TestChain[]) => { for (const c of chains) for (const b of c.blocks) archiveEngineBlock(encodeBlock(b), 'testnet'); };
const [R1, R2] = TEST_ATTESTERS as [typeof TEST_ATTESTERS[0], typeof TEST_ATTESTERS[0]];

describe('checkpoint cosigning on the relay — its own replay, never the client\'s numbers', () => {
  beforeEach(() => { clearEngineBlocks(); clearCosignerLedgers(); });

  function economy() {
    const carol = new TestChain(), eve = new TestChain(), bob = new TestChain();
    const c1 = carol.append('send', { recipient: eve.pub, amount: 500n, balance: carol.blocks[0]!.balance - 500n });
    eve.append('receive', { sourceHash: c1.hash, amount: 500n, balance: eve.blocks[0]!.balance + 500n });
    // A forged credit: a receive naming a send nobody holds.
    eve.append('receive', { sourceHash: 'ab'.repeat(32), amount: 9_000n, balance: eve.blocks[1]!.balance + 9_000n });
    return { carol, eve, bob };
  }

  it('two relays state the same balance and pending credit; the record they make is a valid block', () => {
    const { carol, eve, bob } = economy();
    archive(carol, eve, bob);
    const now = eve.blocks[2]!.timestamp + 1;
    const ledger = cosignerLedger('testnet', engineBlockStore, now);
    const head = eve.blocks[2]!;
    const a = cosignCheckpoint(ledger, engineBlockStore, 'testnet', eve.pub, 2, head.hash, R1, now);
    const b = cosignCheckpoint(ledger, engineBlockStore, 'testnet', eve.pub, 2, head.hash, R2, now);
    if (!a.ok || !b.ok) throw new Error('refused');
    expect(a.statement).toEqual(b.statement);
    const st = decodeStatement(a.statement);
    expect(st.pending).toBe(9_000n);   // the forgery, never the honest 500
    expect(st.balance).toBe(head.balance);
    const cp = eve.append('checkpoint', { checkpoint: checkpointToHex({ statement: st, cosigs: [a.cosig, b.cosig] }) });
    // Archive it and serve a packet from it: a send of eve's own money is claimable, history = 1 block.
    archiveEngineBlock(encodeBlock(cp), 'testnet');
    const s = eve.append('send', { recipient: bob.pub, amount: 100n, balance: cp.balance - 100n });
    archiveEngineBlock(encodeBlock(s), 'testnet');
    const proof = buildHeadProof(engineBlockStore, 'testnet', eve.pub, s.hash);
    if (!proof.ok) throw new Error('no packet');
    const packet = {
      openBlock: blockFromBase64(proof.body.open), headBlock: blockFromBase64(proof.body.head),
      sendBlock: blockFromBase64(proof.body.send), history: proof.body.history.map(blockFromBase64),
      anchorParent: blockFromBase64(proof.body.anchorParent!), base: blockFromBase64(proof.body.base!),
      openInclusionProof: proof.body.openProof as string[], sendInclusionProof: proof.body.sendProof as string[],
    };
    expect(packet.history.map(h => h.type)).toEqual(['checkpoint']);
    expect(verifyPacket(packet, bob.pub, testIdentityPolicy('testnet'))).toEqual({ ok: true });
    expect(checkpointFromHex(packet.history[0]!.checkpoint).statement.pending).toBe(9_000n);
  });

  it('refuses a non-head index, a wrong hash, an unknown account and malformed input', () => {
    const { carol, eve, bob } = economy();
    archive(carol, eve, bob);
    const now = eve.blocks[2]!.timestamp + 1;
    const ledger = cosignerLedger('testnet', engineBlockStore, now);
    const ask = (pub: string, through: number, hash: string) => cosignCheckpoint(ledger, engineBlockStore, 'testnet', pub, through, hash, R1, now);
    expect(ask(eve.pub, 1, eve.blocks[1]!.hash)).toMatchObject({ ok: false, status: 409 });     // not the head: would fork eve
    expect(ask(eve.pub, 2, eve.blocks[1]!.hash)).toMatchObject({ ok: false, status: 409 });
    expect(ask('02' + 'cd'.repeat(32), 0, 'ab'.repeat(32))).toMatchObject({ ok: false, status: 404 });
    expect(ask(eve.pub, -1, eve.blocks[2]!.hash)).toMatchObject({ ok: false, status: 400 });
    expect(ask('zz', 2, eve.blocks[2]!.hash)).toMatchObject({ ok: false, status: 400 });
  });

  it('a chain the replay refuses is never cosigned past the refusal', () => {
    const eve = new TestChain();
    // Over-send: balance does not follow from the parent (a holder refuses it).
    const bad = eve.append('send', { recipient: '02' + '11'.repeat(32), amount: 1n, balance: eve.blocks[0]!.balance + 5n });
    archive(eve);
    const ledger = cosignerLedger('testnet', engineBlockStore, bad.timestamp + 1);
    expect(cosignCheckpoint(ledger, engineBlockStore, 'testnet', eve.pub, 1, bad.hash, R1)).toMatchObject({ ok: false, status: 404 });
  });

  it('rebuilds at most once per interval, and only when the archive moved', () => {
    const eve = new TestChain();
    archive(eve);
    const t = 1_000_000;
    const l1 = cosignerLedger('testnet', engineBlockStore, t);
    expect(cosignerLedger('testnet', engineBlockStore, t + REBUILD_MIN_MS * 10)).toBe(l1);   // archive unchanged
    const u = eve.append('update', { updates: { bio: 'x' } });
    archiveEngineBlock(encodeBlock(u), 'testnet');
    expect(cosignerLedger('testnet', engineBlockStore, t + 1)).toBe(l1);                      // throttled
    const l2 = cosignerLedger('testnet', engineBlockStore, t + REBUILD_MIN_MS + 1);
    expect(l2).not.toBe(l1);
    expect(l2.getAccountHead(eve.pub)?.index).toBe(1);
  });
});
