import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { createBlock, encodeBlock, type Block } from '../src/engine/core/block.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { cosign, decodeStatement, checkpointToHex } from '../src/engine/core/checkpoint.js';
import { cosignOutcome, outcomeToHex, OUTCOME_RECALL } from '../src/engine/core/send-outcome.js';
import { generateKeyPair } from '../src/engine/core/keys.js';
import { TEST_ATTESTERS } from '../src/engine/core/test-identity.js';
import { archiveEngineBlock, clearEngineBlocks, engineBlockStore } from './engine-blocks.js';
import { clearCosignerLedgers, cosignCheckpoint, cosignerView } from './checkpoints.js';
import { clearSendOutcomes, outcomeOf } from './send-outcomes.js';
import { TestChain } from './test-chains.js';

/**
 * What a cosigner counts as evidence, attacked (2026-12-24, D27: what it leaves out of `pending` is final on
 * every holder). The archive stores any verified block, so neither a block's presence nor its type proves anything.
 */
const [R1] = TEST_ATTESTERS as [typeof TEST_ATTESTERS[0]];
const archive = (...blocks: Block[]) => { for (const b of blocks) archiveEngineBlock(encodeBlock(b), 'testnet'); };

describe('the cosigner counts only what its own replay validated', () => {
  beforeEach(() => { clearEngineBlocks(); clearCosignerLedgers(); clearSendOutcomes(); });

  // Goal: mint. One attested human signs a send of money it never had at an index past a hole in its own chain; the
  // archive keeps it, no chain contradicts it, and an accomplice's receive of it is then stated as real credit.
  it('a send archived behind a gap in its chain is not proof: the receive of it is stated pending', () => {
    const eve = new TestChain(), bob = new TestChain();
    const forged = createBlock({
      accountId: eve.pub, index: 9, type: 'send', previousHash: 'ab'.repeat(32), shard: eve.blocks[0]!.shard, timestamp: 2_000,
      balance: 0n, recipient: bob.pub, amount: 1_000_000_000_000n,
    }, eve.kp.priv, new AccountAccumulator());
    const r = bob.append('receive', { sourceHash: forged.hash, amount: forged.amount!, balance: bob.blocks[0]!.balance + forged.amount! });
    archive(...eve.blocks, forged, ...bob.blocks);
    const view = cosignerView('testnet', engineBlockStore, 10_000);
    const out = cosignCheckpoint(view.ledger, engineBlockStore, 'testnet', bob.pub, 1, r.hash, R1, 10_000, view.pot);
    if (!out.ok) throw new Error(out.error);
    expect(decodeStatement(out.statement).pending).toBe(forged.amount);
  });

  // Goal: void a stranger's payment. One signature on a `recall` (or a checkpoint's pooled list) no referee signed.
  it('a recall or pooled list that no referee cosigned, or by another account, commits nothing here', () => {
    const alice = new TestChain(), bob = new TestChain(), mal = new TestChain();
    const s = alice.append('send', { recipient: bob.pub, amount: 100n, balance: alice.blocks[0]!.balance - 100n });
    const s2 = alice.append('send', { recipient: bob.pub, amount: 100n, balance: s.balance - 100n });
    bob.append('receive', { sourceHash: s.hash, amount: 100n, balance: bob.blocks[0]!.balance + 100n });
    archive(...alice.blocks, ...bob.blocks, ...mal.blocks);
    expect(outcomeOf('testnet', s.hash)?.kind).toBe('claim');
    const statement = { network: 'testnet', sendHash: s.hash, kind: OUTCOME_RECALL } as const;
    const fake = outcomeToHex({ statement, cosigs: [cosignOutcome(statement, generateKeyPair(), 1_000)] });
    archive(mal.append('recall', { sourceHash: s.hash, amount: 100n, outcome: fake, balance: mal.blocks[0]!.balance + 100n }));
    expect(outcomeOf('testnet', s.hash)?.kind).toBe('claim');
    const view = cosignerView('testnet', engineBlockStore, 10_000);
    const st = { ...view.ledger.checkpointStatement(mal.pub, 0)!, pooled: [s2.hash], pooledAmounts: [5n] };
    archive(mal.append('checkpoint', { checkpoint: checkpointToHex({ statement: st, cosigs: [cosign(st, generateKeyPair(), 1_000)] }) }));
    expect(outcomeOf('testnet', s2.hash)?.kind).toBeUndefined();
    // Genuinely cosigned, but on a stranger's chain: still not the sender's recall.
    const real = outcomeToHex({ statement, cosigs: TEST_ATTESTERS.map(a => cosignOutcome(statement, a, mal.blocks[2]!.timestamp)) });
    archive(mal.append('recall', { sourceHash: s.hash, amount: 100n, outcome: real, balance: mal.blocks[0]!.balance + 100n }));
    expect(outcomeOf('testnet', s.hash)?.kind).toBe('claim');
  });
});
