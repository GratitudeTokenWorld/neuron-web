import { describe, it, expect } from 'vitest';

import { MINT } from './engine/types.js';
import { generateKeyPair, sign, type KeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createOpenBlock, createBlock, type Block } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { attestAt, testIdentityPolicy, TEST_ATTESTERS } from '../engine/core/test-identity.js';
import { checkpointPolicyFrom, checkpointToHex, cosign, type CheckpointPolicy } from '../engine/core/checkpoint.js';
import { outcomeAnswerPayload, type OutcomeAnswer } from '../engine/core/send-outcome.js';
import { prunePlan } from '../engine/core/pruning.js';
import { retentionMs, SOURCE_DATE_SLACK_MS } from '../engine/core/stale-source.js';
import { EngineLedger } from './engine-ledger.js';

/**
 * The stale-source rule attacked at the ledger (ARCHITECTURE §4.6 → *Pruning*,
 * SCREENING §29). Goal: be credited twice for one send. Path: receive it, wait
 * until holders prune that receive (10 periods), write a second receive, and
 * have an UNPRUNED mirror — or a G2 packet — show the send, which it still has.
 * The referees answer `claim` (the first receive was one), so S42 does not help.
 *
 * A pruned holder cannot be built yet (every store replays genesis-forward), so
 * its information is: the recipient's chain shows NO earlier receive of the
 * send. The tests give the ledger exactly that — a chain whose only receive of
 * the send comes after the checkpoints that would have let the first one go.
 */

const policy: CheckpointPolicy = checkpointPolicyFrom(testIdentityPolicy('testnet'));
const YEAR = policy.periodMs;
const H = retentionMs(policy);
const T0 = Date.now() - 30 * YEAR;

function ledger(): EngineLedger {
  const l = new EngineLedger('testnet', undefined, testIdentityPolicy('testnet'));
  l.setCheckpointPolicy(policy);
  return l;
}
interface Chain { keys: KeyPair; acc: AccountAccumulator; blocks: Block[] }
function open(ts = T0): Chain {
  const keys = generateKeyPair();
  const acc = new AccountAccumulator();
  const c = deriveCommitment(`nid-${keys.pub.slice(0, 10)}#0`, keys.pub);
  const b = createOpenBlock({ accountId: keys.pub, identityCommitment: c, attestations: attestAt(keys.pub, c, ts), timestamp: ts, balance: MINT }, keys.priv, acc);
  return { keys, acc, blocks: [b] };
}
const head = (c: Chain) => c.blocks[c.blocks.length - 1]!;
const pub = (c: Chain) => c.keys.pub;
/** Append a block dated `at` (absolute). */
function append(c: Chain, at: number, fields: Partial<Block> & { type: Block['type']; balance: bigint }): Block {
  const h = head(c);
  const b = createBlock({
    accountId: pub(c), index: h.index + 1, previousHash: h.hash, shard: h.shard, timestamp: at, ...fields,
  } as Parameters<typeof createBlock>[0], c.keys.priv, c.acc);
  c.blocks.push(b);
  return b;
}
const send = (c: Chain, to: Chain, amount: bigint, at: number) =>
  append(c, at, { type: 'send', recipient: pub(to), amount, balance: head(c).balance - amount });
const receive = (c: Chain, src: Block, at: number) =>
  append(c, at, { type: 'receive', sourceHash: src.hash, amount: src.amount!, balance: head(c).balance + src.amount! });
/** A checkpoint dated `at`, cosigned in a window opening then, over the statement a cosigner's own replay gives. */
function checkpoint(c: Chain, at: number, alsoHeld: readonly Chain[] = []): Block {
  const v = ledger();
  v.claimEvidenceRequired = false;
  v.replayPersisted([...alsoHeld.flatMap(x => x.blocks), ...c.blocks]);
  const st = v.checkpointStatement(pub(c), undefined, { ubiThrough: 0, ubi: 0n, pooled: [] })!;
  return append(c, at, { type: 'checkpoint', balance: head(c).balance, checkpoint: checkpointToHex({ statement: st, cosigs: TEST_ATTESTERS.map(a => cosign(st, a, at)) }) });
}
function claims(sendHash: string): OutcomeAnswer[] {
  return TEST_ATTESTERS.map(a => {
    const x = { network: 'testnet', sendHash, kind: 'claim' as const, at: Date.now(), signer: a.pub };
    return { ...x, sig: sign(outcomeAnswerPayload(x), a.priv) };
  });
}
/** A random interleaving of the chains, each in its own order — what gossip can deliver. */
function interleaved(chains: readonly Chain[], seed: number): Block[] {
  const next = chains.map(() => 0);
  const out: Block[] = [];
  let s = seed || 1;
  for (;;) {
    const open = chains.map((_, i) => i).filter(i => next[i]! < chains[i]!.blocks.length);
    if (!open.length) return out;
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    const i = open[Math.abs(s) % open.length]!;
    out.push(chains[i]!.blocks[next[i]!++]!);
  }
}
const view = (l: EngineLedger, cs: readonly Chain[]) =>
  cs.map(c => `${l.getAccountHead(pub(c))?.index}:${l.getAccountBalance(pub(c), T0)}:${l.getPendingCredit(pub(c))}`).join(' ');

describe('stale source — a second receive after the first was pruned elsewhere is never credited', () => {
  it('THE ATTACK: an unpruned mirror shows the send, the referees answer claim — the late receive still credits nothing', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n, T0 + 0.2 * YEAR);
    // What a holder that pruned bob's first receive has of bob: checkpoints a retention apart, then THIS receive.
    checkpoint(bob, T0 + 1.1 * YEAR);
    checkpoint(bob, T0 + 1.1 * YEAR + H);
    const again = receive(bob, s, T0 + 1.2 * YEAR + H);
    const l = ledger();
    // The mirror serves alice's whole chain: the send is held and backed. Her chain carries no later checkpoint
    // at all — a rule keyed on the SENDER's checkpoints (the first proposal) would release here.
    for (const b of [...alice.blocks, ...bob.blocks]) expect(l.addBlock(b)).toEqual({ success: true });
    expect(l.noteClaimEvidence(s.hash, claims(s.hash))).toBe(true);      // S42 satisfied: the referees saw a claim
    expect((l as any).receiveDatedOut?.(pub(bob), again.index, s)).toBe('stale');
    expect(l.getPendingCredit(pub(bob))).toBe(400);                      // was 0: credited a second time
    expect(l.getAccountBalance(pub(bob), T0)).toBe(Number(MINT));
    // A payment spending it is not offered to its recipient.
    const victim = open();
    const pay = send(bob, victim, MINT + 300n, T0 + 1.3 * YEAR + H);
    expect(l.addBlock(pay).success).toBe(true);
    expect(l.getUnclaimedForAccount(pub(victim))).toEqual([]);
  });

  it('…nor through a G2-proven send (the packet path a light recipient uses)', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n, T0 + 0.2 * YEAR);
    checkpoint(bob, T0 + 1.1 * YEAR);
    checkpoint(bob, T0 + 1.1 * YEAR + H);
    receive(bob, s, T0 + 1.2 * YEAR + H);
    for (const proofFirst of [true, false]) {
      const l = ledger();
      if (proofFirst) expect(l.restoreVerifiedBlock(s)).toBe(true);
      for (const b of bob.blocks) expect(l.addBlock(b).success).toBe(true);
      if (!proofFirst) expect(l.restoreVerifiedBlock(s)).toBe(true);
      l.noteClaimEvidence(s.hash, claims(s.hash));
      expect(l.getPendingCredit(pub(bob))).toBe(400);
    }
  });

  it('the author is refused too: an honest client never writes a receive that can never credit', async () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n, T0 + 0.2 * YEAR);
    checkpoint(bob, T0 + 1.1 * YEAR);
    checkpoint(bob, T0 + 1.1 * YEAR + H);
    const l = ledger();
    for (const b of [...alice.blocks, ...bob.blocks]) expect(l.addBlock(b).success).toBe(true);
    expect(l.getUnclaimedForAccount(pub(bob)).map(u => u.sendBlockHash)).toEqual([s.hash]);
    const r = await l.createReceive(pub(bob), s.hash, { pub: pub(bob), priv: bob.keys.priv } as never);
    expect(r.block).toBeUndefined();
    expect(r.error).toMatch(/claim window/);
  });

  it('on the full chain: the first receive credits, the repeat joins the chain and never does — and the plan drops only the first', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n, T0 + 0.2 * YEAR);
    const first = receive(bob, s, T0 + 0.3 * YEAR);
    checkpoint(bob, T0 + 1.1 * YEAR, [alice]);
    checkpoint(bob, T0 + 1.1 * YEAR + H, [alice]);
    const again = receive(bob, s, T0 + 1.2 * YEAR + H);
    checkpoint(bob, T0 + 1.3 * YEAR + H, [alice]);
    for (let seed = 1; seed <= 40; seed++) {
      const l = ledger();
      for (const b of interleaved([alice, bob], seed)) expect(l.addBlock(b, T0).success).toBe(true);   // never refused (no fork with pruned holders)
      expect(view(l, [bob]), `seed ${seed}`).toBe(`${head(bob).index}:${Number(MINT) + 400}:400`);
      expect(l.isCreditPending(first.hash)).toBe(false);
      expect(l.isCreditPending(again.hash)).toBe(true);
    }
    const l = ledger();
    l.replayPersisted([...alice.blocks, ...bob.blocks], () => ({ seenAt: T0 }));
    const plan = prunePlan(l.getAccountChain(pub(bob)), {
      sendResolved: h => l.isSendClaimed(h) || l.isSendVoided(h),
      receiveReleased: h => !l.isCreditPending(h),
    }, policy.periodMs, policy.retentionPeriods);
    expect(plan.drop).toEqual([first.index]);
    expect(plan.heldBack).toEqual([]);          // the repeat is not old enough to be judged yet; it is never released
  });

  it('S33 is a credit rule now: a repeat INSIDE the window joins the chain, credits nothing, in every order', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n, T0 + 0.2 * YEAR);
    receive(bob, s, T0 + 0.3 * YEAR);
    receive(bob, s, T0 + 0.4 * YEAR);
    const pay = send(bob, alice, MINT + 500n, T0 + 0.5 * YEAR);   // spends both "credits"
    for (let seed = 1; seed <= 40; seed++) {
      const l = ledger();
      for (const b of interleaved([alice, bob], seed)) expect(l.addBlock(b, T0).success).toBe(true);
      expect(l.getAccountHead(pub(bob))?.index, `seed ${seed}`).toBe(3);
      expect(l.getPendingCredit(pub(bob))).toBe(400);
      expect(l.getUnclaimedForAccount(pub(alice)).map(u => u.sendBlockHash)).not.toContain(pay.hash);   // unbacked: never offered
    }
  });

  it('ACAUSAL: a send dated after the receive\'s next permanent checkpoint never credits, whichever arrives first', () => {
    const alice = open(), bob = open();
    // Dated five years ahead of the receive that names it (honest nodes could not have admitted it yet, T2).
    append(alice, T0 + 5 * YEAR - 1000, { type: 'update', balance: head(alice).balance, updates: { bio: 'later' } });
    const s = send(alice, bob, 400n, T0 + 5 * YEAR);
    const r = receive(bob, s, T0 + 0.3 * YEAR);
    const k = checkpoint(bob, T0 + 1.1 * YEAR);
    for (let seed = 1; seed <= 40; seed++) {
      const l = ledger();
      for (const b of interleaved([alice, bob], seed)) expect(l.addBlock(b, T0).success).toBe(true);
      expect((l as any).receiveDatedOut?.(pub(bob), r.index, s)).toBe('acausal');
      expect(view(l, [bob]), `seed ${seed}`).toBe(`${k.index}:${Number(MINT)}:400`);
    }
    // The receive and its send first (released), the checkpoint last: the one non-monotone arrival re-derives.
    const l = ledger();
    for (const b of [...alice.blocks, ...bob.blocks.slice(0, -1)]) l.addBlock(b, T0);
    expect(l.getPendingCredit(pub(bob))).toBe(0);
    expect(l.addBlock(k, T0).success).toBe(true);
    expect(l.getPendingCredit(pub(bob))).toBe(400);
  });

  it('honest receives are untouched: a nine-year-old send, a send 5 min ahead of the next checkpoint, a chain with no checkpoint', () => {
    const alice = open(), bob = open(), carol = open();
    const old = send(alice, bob, 100n, T0 + 0.2 * YEAR);
    checkpoint(bob, T0 + 0.5 * YEAR);
    checkpoint(bob, T0 + 9 * YEAR);
    const lateClaim = receive(bob, old, T0 + 9.1 * YEAR);                  // 8.9 years after the send, within the window
    const fresh = send(alice, bob, 50n, T0 + 9.5 * YEAR + 5 * 60_000);     // alice's clock 5 min fast
    const quick = receive(bob, fresh, T0 + 9.5 * YEAR);
    checkpoint(bob, T0 + 9.5 * YEAR + 1000, [alice]);                      // cosigned seconds later, dated BEFORE the send
    const toCarol = send(alice, carol, 7n, T0 + 9.6 * YEAR);
    receive(carol, toCarol, T0 + 25 * YEAR);                               // never checkpointed: nothing to date by
    const l = ledger();
    l.claimEvidenceRequired = false;                                        // S42 is not under test
    expect(l.replayPersisted([...alice.blocks, ...bob.blocks, ...carol.blocks]).failed).toBe(0);
    expect((l as any).receiveDatedOut?.(pub(bob), lateClaim.index, old)).toBeUndefined();
    expect((l as any).receiveDatedOut?.(pub(bob), quick.index, fresh)).toBeUndefined();
    expect(l.getPendingCredit(pub(bob))).toBe(0);
    expect(l.getPendingCredit(pub(carol))).toBe(0);
    expect(SOURCE_DATE_SLACK_MS).toBeGreaterThanOrEqual(5 * 60_000);
  });

  it('a purged chain forgets its anchors with it', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n, T0 + 0.2 * YEAR);
    checkpoint(bob, T0 + 1.1 * YEAR);
    checkpoint(bob, T0 + 1.1 * YEAR + H);
    const again = receive(bob, s, T0 + 1.2 * YEAR + H);
    const l = ledger();
    l.replayPersisted([...alice.blocks, ...bob.blocks]);
    expect((l as any).receiveDatedOut?.(pub(bob), again.index, s)).toBe('stale');
    l.purgeAccount(pub(bob));
    expect((l as any).receiveDatedOut?.(pub(bob), again.index, s)).toBeUndefined();
    for (const b of bob.blocks) expect(l.addBlock(b).success).toBe(true);
    expect((l as any).receiveDatedOut?.(pub(bob), again.index, s)).toBe('stale');
  });
});
