import './test-data-dir.js';
import { readFileSync } from 'fs';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { encodeBlock } from '../src/engine/core/block.js';
import { checkpointPolicyFrom, checkpointToHex, decodeStatement, type CheckpointPolicy } from '../src/engine/core/checkpoint.js';
import { outcomeAnswerPayload, outcomeToHex, recallRequestPayload, OUTCOME_RECALL } from '../src/engine/core/send-outcome.js';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import { TEST_ATTESTERS, testIdentityPolicy } from '../src/engine/core/test-identity.js';
import { archiveEngineBlock, clearEngineBlocks, engineBlockStore } from './engine-blocks.js';
import { clearCosignerLedgers, cosignCheckpoint, cosignerView, setD21Overrides } from './checkpoints.js';
import {
  clearSendOutcomes, commitPool, decideRecall, isVoidedHere, loadSendOutcomes, outcomeOf, reconcileTentative, saveSendOutcomes, signedAnswer,
} from './send-outcomes.js';
import { SEND_OUTCOMES_FILE } from './config.js';
import { Journal } from '../src/storage-node/journal.js';
import { TestChain } from './test-chains.js';
import { EngineLedger } from '../src/ledger/engine-ledger.js';

/**
 * D21's referee attacked: one outcome per send per referee, committed before
 * anything is signed; the horizon on the referee's own clock; a race between
 * a claim at one referee and a recall at another never strands both.
 */
const [R1, R2] = TEST_ATTESTERS as [typeof TEST_ATTESTERS[0], typeof TEST_ATTESTERS[0]];
const DAY = 24 * 3600_000;
const policy: CheckpointPolicy = checkpointPolicyFrom(testIdentityPolicy('testnet'));
const H = policy.recallAfterMs;
const archive = (now: number, ...blocks: { hash: string }[]) => {
  for (const b of blocks) archiveEngineBlock(encodeBlock(b as never), 'testnet', now);
};
const ask = (c: TestChain, sendHash: string, ts: number) =>
  ({ network: 'testnet', sendHash, ts, sig: sign(recallRequestPayload('testnet', sendHash, ts), c.kp.priv) });

describe('the recall referee — at most one outcome per send, horizon on its own clock', () => {
  beforeEach(() => { clearEngineBlocks(); clearCosignerLedgers(); clearSendOutcomes(); setD21Overrides({}); });

  it('cosigns a sender-signed recall once the horizon passed on both clocks; idempotent; then refuses a claim\'s credit', () => {
    const alice = new TestChain(Date.now() - 400 * DAY), bob = new TestChain();
    const s = alice.append('send', { recipient: bob.pub, amount: 100n, balance: alice.blocks[0]!.balance - 100n });
    const seen = s.timestamp + 1000;
    archive(seen, ...alice.blocks);
    // Back-dating buys nothing: the horizon counts from first sight HERE when that is later.
    expect(decideRecall(ask(alice, s.hash, seen + H - 1), engineBlockStore, policy, R1, seen + H - 1)).toMatchObject({ ok: false, status: 425, eligibleAt: seen + H });
    const now = seen + H;
    const r = decideRecall(ask(alice, s.hash, now), engineBlockStore, policy, R1, now);
    expect(r.ok).toBe(true);
    expect(outcomeOf('testnet', s.hash)?.kind).toBe('recall');
    expect(decideRecall(ask(alice, s.hash, now + 5), engineBlockStore, policy, R1, now + 5).ok).toBe(true);   // re-sign, same outcome
    // A receive archived afterwards is not a claim here.
    const rcv = bob.append('receive', { sourceHash: s.hash, amount: 100n, balance: bob.blocks[0]!.balance + 100n });
    archive(now + 10, ...bob.blocks);
    expect(outcomeOf('testnet', s.hash)?.kind).toBe('recall');
    expect(isVoidedHere('testnet', s.hash)).toBe(true);
    // The cosigner's replay holds bob's credit pending: its checkpoint statement says so.
    const view = cosignerView('testnet', engineBlockStore, now + 20);
    expect(view.ledger.getPendingCredit(bob.pub)).toBe(100);
    expect(rcv.sourceHash).toBe(s.hash);
  });

  it('refuses: a claimed send, a stranger\'s signature, a stale request, an unknown send, a policy with 2k ≤ n', () => {
    const alice = new TestChain(Date.now() - 400 * DAY), bob = new TestChain(), mal = new TestChain();
    const s = alice.append('send', { recipient: bob.pub, amount: 100n, balance: alice.blocks[0]!.balance - 100n });
    const s2 = alice.append('send', { recipient: bob.pub, amount: 5n, balance: alice.blocks[1]!.balance - 5n });
    archive(s.timestamp, ...alice.blocks);
    bob.append('receive', { sourceHash: s.hash, amount: 100n, balance: bob.blocks[0]!.balance + 100n });
    archive(s.timestamp + 1, ...bob.blocks);
    const now = s2.timestamp + H + 1;
    expect(decideRecall(ask(alice, s.hash, now), engineBlockStore, policy, R1, now)).toMatchObject({ ok: false, status: 409, kind: 'claim' });
    expect(decideRecall(ask(mal, s2.hash, now), engineBlockStore, policy, R1, now)).toMatchObject({ ok: false, status: 403 });
    expect(decideRecall(ask(alice, s2.hash, now - 10 * 60_000), engineBlockStore, policy, R1, now)).toMatchObject({ ok: false, status: 400 });
    expect(decideRecall(ask(alice, 'ab'.repeat(32), now), engineBlockStore, policy, R1, now)).toMatchObject({ ok: false, status: 404 });
    const weak = { ...policy, cosigners: new Set([R1.pub, R2.pub, generateKeyPair().pub]), k: 1 };
    expect(decideRecall(ask(alice, s2.hash, now), engineBlockStore, weak, R1, now)).toMatchObject({ ok: false, status: 503 });
    expect(outcomeOf('testnet', s2.hash)?.kind).toBeUndefined();   // nothing committed by a refusal
  });

  it('SCREENING §28: only the RECIPIENT\'s receive is a claim — a stranger\'s blocks neither recall nor pool, in either arrival order', () => {
    const alice = new TestChain(Date.now() - 400 * DAY), bob = new TestChain(), mal = new TestChain();
    const s = alice.append('send', { recipient: bob.pub, amount: 100n, balance: alice.blocks[0]!.balance - 100n });
    const s2 = alice.append('send', { recipient: bob.pub, amount: 5n, balance: alice.blocks[1]!.balance - 5n });
    const s3 = alice.append('send', { recipient: bob.pub, amount: 7n, balance: alice.blocks[2]!.balance - 7n });
    // One signature each, from a key whose open is not even archived: receives naming alice's sends to bob.
    archive(s.timestamp, mal.append('receive', { sourceHash: s.hash, amount: 100n, balance: mal.blocks[0]!.balance + 100n }));   // BEFORE the send
    archive(s.timestamp, ...alice.blocks);
    archive(s.timestamp + 1, mal.append('receive', { sourceHash: s2.hash, amount: 5n, balance: mal.blocks[1]!.balance + 5n }));   // AFTER it
    expect(outcomeOf('testnet', s.hash)?.kind).toBeUndefined();    // was 'claim'
    expect(outcomeOf('testnet', s2.hash)?.kind).toBeUndefined();
    const now = s3.timestamp + H + 1;
    expect(decideRecall(ask(alice, s.hash, now), engineBlockStore, policy, R1, now).ok).toBe(true);   // was 409 'send already claimed'
    // bob's own receive IS the claim — archived before its send or after.
    const late = new TestChain(Date.now() - 400 * DAY), carol = new TestChain();
    const t = late.append('send', { recipient: carol.pub, amount: 9n, balance: late.blocks[0]!.balance - 9n });
    archive(t.timestamp, ...carol.blocks, carol.append('receive', { sourceHash: t.hash, amount: 9n, balance: carol.blocks[0]!.balance + 9n }));
    expect(outcomeOf('testnet', t.hash)?.kind).toBeUndefined();   // the send is not here yet: nothing to commit to
    archive(t.timestamp + 5, ...late.blocks);
    expect(outcomeOf('testnet', t.hash)?.kind).toBe('claim');
    archive(now, ...bob.blocks, bob.append('receive', { sourceHash: s2.hash, amount: 5n, balance: bob.blocks[0]!.balance + 5n }));
    expect(outcomeOf('testnet', s2.hash)?.kind).toBe('claim');
    expect(decideRecall(ask(alice, s2.hash, now + 1), engineBlockStore, policy, R1, now + 1)).toMatchObject({ ok: false, status: 409, kind: 'claim' });
    // The cosigner's own replay still lists s3 as poolable for alice's checkpoint: no receive of bob's names it.
    expect(cosignerView('testnet', engineBlockStore, now + 2).ledger.ownUnclaimedSends(alice.pub).map(b => b.hash)).toContain(s3.hash);
  });

  it('claim at one referee, recall at the other: the tentative recall converts to claim on signed answers only', async () => {
    const alice = new TestChain(Date.now() - 400 * DAY), bob = new TestChain();
    const s = alice.append('send', { recipient: bob.pub, amount: 100n, balance: alice.blocks[0]!.balance - 100n });
    archive(s.timestamp, ...alice.blocks);
    const now = s.timestamp + H + 1;
    expect(decideRecall(ask(alice, s.hash, now), engineBlockStore, policy, R1, now).ok).toBe(true);   // we are R1
    // R2 committed to claim (it archived bob's receive first). Its signed answer:
    const claimAt2 = { network: 'testnet', sendHash: s.hash, kind: 'claim', at: now, signer: R2.pub } as const;
    const good = { ...claimAt2, sig: sign(outcomeAnswerPayload(claimAt2), R2.priv) };
    const forged = { ...claimAt2, sig: sign(outcomeAnswerPayload(claimAt2), generateKeyPair().priv) };
    const self = signedAnswer('testnet', s.hash, R1, now);
    // Forged and own answers convert nothing.
    expect(await reconcileTentative(policy, R1.pub, async () => [forged, self, { ...good, sendHash: 'cd'.repeat(32) }], now + 120_000)).toBe(0);
    expect(outcomeOf('testnet', s.hash)?.kind).toBe('recall');
    expect(await reconcileTentative(policy, R1.pub, async () => [good], now + 120_000)).toBe(1);
    expect(outcomeOf('testnet', s.hash)?.kind).toBe('claim');
    expect(decideRecall(ask(alice, s.hash, now + 130_000), engineBlockStore, policy, R1, now + 130_000)).toMatchObject({ ok: false, status: 409 });
  });

  it('a recall block on chain is final: a later claim answer converts nothing', async () => {
    const alice = new TestChain(Date.now() - 400 * DAY), bob = new TestChain();
    const s = alice.append('send', { recipient: bob.pub, amount: 100n, balance: alice.blocks[0]!.balance - 100n });
    archive(s.timestamp, ...alice.blocks);
    const now = s.timestamp + H + 1;
    const c1 = decideRecall(ask(alice, s.hash, now), engineBlockStore, policy, R1, now);
    const c2 = decideRecall(ask(alice, s.hash, now), engineBlockStore, policy, R2, now);
    if (!c1.ok || !c2.ok) throw new Error('refused');
    const outcome = outcomeToHex({ statement: { network: 'testnet', sendHash: s.hash, kind: OUTCOME_RECALL }, cosigs: [c1.cosig, c2.cosig] });
    const rc = alice.append('recall', { sourceHash: s.hash, amount: 100n, balance: alice.blocks[1]!.balance + 100n, outcome, timestamp: now });
    archive(now, rc);
    expect(outcomeOf('testnet', s.hash)).toMatchObject({ kind: 'recall', onChain: true });
    const claim = { network: 'testnet', sendHash: s.hash, kind: 'claim', at: now, signer: R2.pub } as const;
    expect(await reconcileTentative(policy, R1.pub, async () => [{ ...claim, sig: sign(outcomeAnswerPayload(claim), R2.priv) }], now + 120_000)).toBe(0);
    const l = new EngineLedger('testnet', undefined, testIdentityPolicy('testnet'));
    expect(l.replayPersisted(alice.blocks).failed).toBe(0);
    expect(l.sendResolution(s.hash)).toBe('recall');
  });
});

describe('the pool — committed before the checkpoint statement that lists it is signed', () => {
  beforeEach(() => { clearEngineBlocks(); clearCosignerLedgers(); clearSendOutcomes(); setD21Overrides({}); });

  it('a send unclaimed for poolAfterMs is pooled by both cosigners identically; a claimed one never', () => {
    const t0 = Date.now() - 11 * 365 * DAY;
    const alice = new TestChain(t0), bob = new TestChain(t0);
    const s1 = alice.append('send', { recipient: bob.pub, amount: 100n, balance: alice.blocks[0]!.balance - 100n });
    const s2 = alice.append('send', { recipient: bob.pub, amount: 7n, balance: s1.balance - 7n });
    bob.append('receive', { sourceHash: s2.hash, amount: 7n, balance: bob.blocks[0]!.balance + 7n });
    archive(t0 + 10, ...alice.blocks, ...bob.blocks);
    const now = Date.now();
    const view = cosignerView('testnet', engineBlockStore, now);
    const head = alice.blocks[2]!;
    const a = cosignCheckpoint(view.ledger, engineBlockStore, 'testnet', alice.pub, 2, head.hash, R1, now, view.pot);
    const b = cosignCheckpoint(view.ledger, engineBlockStore, 'testnet', alice.pub, 2, head.hash, R2, now, view.pot);
    if (!a.ok || !b.ok) throw new Error('refused');
    expect(a.statement).toEqual(b.statement);
    const st = decodeStatement(a.statement);
    expect(st.pooled).toEqual([s1.hash]);
    expect(outcomeOf('testnet', s1.hash)?.kind).toBe('pool');
    expect(commitPool('testnet', [s2], now)).toEqual([]);     // claimed: never pooled
    // The block validates on a fresh holder (D21 rule), and voids s1 there.
    const cp = alice.append('checkpoint', { checkpoint: checkpointToHex({ statement: st, cosigs: [a.cosig, b.cosig] }), balance: head.balance + st.ubi, timestamp: now });
    const l = new EngineLedger('testnet', undefined, testIdentityPolicy('testnet'));
    expect(l.replayPersisted([...alice.blocks, ...bob.blocks]).failed).toBe(0);
    expect(l.sendResolution(s1.hash)).toBe('pool');
    archive(now, cp);
    expect(outcomeOf('testnet', s1.hash)).toMatchObject({ kind: 'pool', onChain: true });
  });
});

describe('what was committed, on disk', () => {
  const LOG = SEND_OUTCOMES_FILE.replace(/\.json$/, '.log');
  const send = (i: number) => ({ hash: i.toString(16).padStart(64, '0'), accountId: 'a', index: i });
  /** The process gone and started again. */
  const restart = async () => { clearSendOutcomes(); await loadSendOutcomes(); };
  beforeEach(async () => { clearSendOutcomes(); await saveSendOutcomes(); await loadSendOutcomes(); });

  it('a new send writes one entry, not the table, and nothing new writes nothing', async () => {
    commitPool('testnet', Array.from({ length: 200 }, (_, i) => send(i)), 1);
    await saveSendOutcomes();
    const before = readFileSync(LOG);
    await saveSendOutcomes();
    expect(readFileSync(LOG).equals(before)).toBe(true);
    commitPool('testnet', [send(999)], 2);
    await saveSendOutcomes();
    const after = readFileSync(LOG);
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
    expect(after.length - before.length).toBeLessThan(300);
    await restart();
    expect([0, 199, 999, 500].map(i => outcomeOf('testnet', send(i).hash))).toEqual([{ kind: 'pool', at: 1 }, { kind: 'pool', at: 1 }, { kind: 'pool', at: 2 }, undefined]);
  });

  it('a failed write is refused to all who wait for it, and written by the next save with nothing new in between', async () => {
    commitPool('testnet', [send(1)], 1);
    await saveSendOutcomes();
    const put = vi.spyOn(Journal.prototype, 'put').mockImplementation(() => Promise.reject(new Error('disk full')));
    commitPool('testnet', [send(2)], 2);
    const both = await Promise.allSettled([saveSendOutcomes(), saveSendOutcomes()]);
    expect(both.map(r => r.status)).toEqual(['rejected', 'rejected']);
    put.mockRestore();
    await saveSendOutcomes();
    await restart();
    expect([1, 2].map(i => outcomeOf('testnet', send(i).hash)?.kind)).toEqual(['pool', 'pool']);
  });

  it('a disk that failed once is opened again by the next save', async () => {
    const open = vi.spyOn(Journal, 'open');
    await loadSendOutcomes();
    (open.mock.results[0]!.value as { fd: number }).fd = 999_999;   // no such file: this journal is broken for good
    open.mockRestore();
    commitPool('testnet', [send(1)], 1);
    await expect(saveSendOutcomes()).rejects.toThrow(/could not be written/);
    await saveSendOutcomes();
    await restart();
    expect(outcomeOf('testnet', send(1).hash)?.kind).toBe('pool');
  });

  it('a save resolves only once what was committed during the one before it is on disk too', async () => {
    commitPool('testnet', [send(1)], 1);
    const first = saveSendOutcomes();
    await Promise.resolve(); await Promise.resolve();
    commitPool('testnet', [send(2)], 2);
    await saveSendOutcomes();
    expect(readFileSync(LOG, 'utf8')).toContain(send(2).hash);
    await first;
  });

  it('a wiped entry stays gone after a restart, the other network\'s stays', async () => {
    commitPool('testnet', [send(1)], 1); commitPool('mainnet', [send(1)], 1);
    await saveSendOutcomes();
    clearSendOutcomes('testnet');
    await saveSendOutcomes();
    await restart();
    expect(outcomeOf('testnet', send(1).hash)).toBeUndefined();
    expect(outcomeOf('mainnet', send(1).hash)?.kind).toBe('pool');
  });
});
