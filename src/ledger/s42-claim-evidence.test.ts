import { describe, it, expect } from 'vitest';

import { MINT } from './engine/types.js';
import { generateKeyPair, sign, type KeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createOpenBlock, createBlock, type Block } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { attestAt, testIdentityPolicy, TEST_ATTESTERS } from '../engine/core/test-identity.js';
import { checkpointPolicyFrom, type CheckpointPolicy } from '../engine/core/checkpoint.js';
import { cosignOutcome, outcomeAnswerPayload, outcomeToHex, OUTCOME_RECALL, type OutcomeAnswer } from '../engine/core/send-outcome.js';
import { CLAIM_EVIDENCE_MARGIN_MS, EngineLedger } from './engine-ledger.js';

/**
 * S42 (ARCHITECTURE §13), attacked at the ledger. The attack: sender and
 * recipient collude — the recipient writes the receive but keeps it from the
 * referees, the sender recalls after the horizon, and the recipient shows the
 * receive to a FULL holder of the sender's chain that has not yet seen the
 * recall. Before the fix that holder released the credit; now a receive that
 * first reaches a holder past its source's recall horizon waits for k referees'
 * signed `claim` answers.
 */

const DAY = 24 * 3600_000;
const T0 = Date.now() - 800 * DAY;
const policy: CheckpointPolicy = checkpointPolicyFrom(testIdentityPolicy('testnet'));
const HORIZON = policy.recallAfterMs;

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
function append(c: Chain, fields: Partial<Block> & { type: Block['type']; balance: bigint }, dt = 1000): Block {
  const h = head(c);
  const b = createBlock({
    accountId: pub(c), index: h.index + 1, previousHash: h.hash, shard: h.shard, timestamp: h.timestamp + dt, ...fields,
  } as Parameters<typeof createBlock>[0], c.keys.priv, c.acc);
  c.blocks.push(b);
  return b;
}
const send = (c: Chain, to: Chain, amount: bigint) => append(c, { type: 'send', recipient: pub(to), amount, balance: head(c).balance - amount });
const receive = (c: Chain, src: Block, dt = 1000) =>
  append(c, { type: 'receive', sourceHash: src.hash, amount: src.amount!, balance: head(c).balance + src.amount! }, dt);
function answer(sendHash: string, kind: OutcomeAnswer['kind'], signer: KeyPair, network = 'testnet'): OutcomeAnswer {
  const a = { network, sendHash, kind, at: Date.now(), signer: signer.pub };
  return { ...a, sig: sign(outcomeAnswerPayload(a), signer.priv) };
}
const claims = (h: string) => TEST_ATTESTERS.map(a => answer(h, 'claim', a));
function shuffled<T>(xs: readonly T[], seed: number): T[] {
  const out = [...xs];
  let s = seed || 1;
  for (let i = out.length - 1; i > 0; i--) {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    const j = Math.abs(s) % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

describe('S42 — a receive first seen past its source\'s recall horizon waits for the referees', () => {
  it('THE ATTACK: a withheld receive shown to a full holder after the recall was signed credits nothing', () => {
    const alice = open(), bob = open(), victim = open();
    const s = send(alice, bob, 400n);
    receive(bob, s);                                   // written, never shown to the referees
    const pay = send(bob, victim, MINT + 300n);        // spends the credit: unbacked without it
    const l = ledger();
    // The holder has alice's chain WITHOUT her recall (it has not arrived), and sees bob's receive today.
    expect(l.replayPersisted([...alice.blocks, ...victim.blocks]).failed).toBe(0);
    for (const b of bob.blocks) expect(l.addBlock(b, Date.now()).success).toBe(true);
    expect(l.getPendingCredit(pub(bob))).toBe(400);    // was 0 before the fix: released on a held, backed source
    expect(l.getUnclaimedForAccount(pub(victim))).toHaveLength(0);   // the onward payment is not offered
    expect(l.receivesAwaitingClaimEvidence().map(w => w.sendHash)).toEqual([s.hash]);
    expect(pay.amount).toBe(MINT + 300n);
  });

  it('only k distinct designated referees answering `claim` for THIS send release it', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n), s2 = send(alice, bob, 5n);
    receive(bob, s);
    const l = ledger();
    l.replayPersisted([...alice.blocks, ...bob.blocks]);
    expect(l.getPendingCredit(pub(bob))).toBe(400);
    const [r1, r2] = TEST_ATTESTERS as [KeyPair, KeyPair];
    const stranger = generateKeyPair();
    expect(l.noteClaimEvidence(s.hash, [answer(s.hash, 'claim', r1)])).toBe(false);                               // 1 of k = 2
    expect(l.noteClaimEvidence(s.hash, [answer(s.hash, 'claim', r1), answer(s.hash, 'claim', r1)])).toBe(false);   // one referee twice
    expect(l.noteClaimEvidence(s.hash, [answer(s.hash, 'claim', r1), answer(s.hash, 'claim', stranger)])).toBe(false);
    expect(l.noteClaimEvidence(s.hash, [answer(s.hash, 'claim', r1), answer(s.hash, 'none', r2)])).toBe(false);
    expect(l.noteClaimEvidence(s.hash, [answer(s.hash, 'claim', r1), answer(s.hash, 'recall', r2)])).toBe(false);
    expect(l.noteClaimEvidence(s.hash, claims(s2.hash))).toBe(false);                                              // another send's answers
    expect(l.noteClaimEvidence(s.hash, [answer(s.hash, 'claim', r1, 'mainnet'), answer(s.hash, 'claim', r2, 'mainnet')])).toBe(false);
    const forged = { ...answer(s.hash, 'recall', r2), kind: 'claim' as const };                                   // kind edited after signing
    expect(l.noteClaimEvidence(s.hash, [answer(s.hash, 'claim', r1), forged])).toBe(false);
    expect(l.getPendingCredit(pub(bob))).toBe(400);
    expect(l.noteClaimEvidence(s.hash, claims(s.hash))).toBe(true);
    expect(l.getPendingCredit(pub(bob))).toBe(0);
    expect(l.receivesAwaitingClaimEvidence()).toHaveLength(0);
  });

  it('a receive seen while its source was young releases at once — no query (the common path costs nothing)', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    const r = receive(bob, s);
    const l = ledger();
    l.replayPersisted([...alice.blocks, ...bob.blocks], () => ({ seenAt: r.timestamp }));
    expect(l.getPendingCredit(pub(bob))).toBe(0);
    expect(l.receivesAwaitingClaimEvidence()).toHaveLength(0);
  });

  it('the boundary is the horizon less the clock margin, by the SENDER\'s timestamp and the holder\'s first sight', () => {
    for (const [dt, late] of [[HORIZON - CLAIM_EVIDENCE_MARGIN_MS - 1, false], [HORIZON - CLAIM_EVIDENCE_MARGIN_MS, true]] as const) {
      const alice = open(), bob = open();
      const s = send(alice, bob, 400n);
      receive(bob, s);
      const l = ledger();
      l.replayPersisted([...alice.blocks, ...bob.blocks], () => ({ seenAt: s.timestamp + dt }));
      expect(l.getPendingCredit(pub(bob)) > 0).toBe(late);
    }
  });

  it('back-dating the RECEIVE buys nothing: the holder\'s own first sight decides, not the recipient\'s clock', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    const r = receive(bob, s, 1);                      // dated a millisecond after the send
    expect(r.timestamp).toBeLessThan(s.timestamp + 10_000);
    const l = ledger();
    l.replayPersisted([...alice.blocks, ...bob.blocks]);   // seen now: 800 days after the send
    expect(l.getPendingCredit(pub(bob))).toBe(400);
  });

  it('every replay order agrees, with and without the evidence (40 shuffles)', () => {
    const alice = open(), bob = open(), carol = open();
    const s1 = send(alice, bob, 400n);
    const r1 = receive(bob, s1);
    const s2 = send(bob, carol, MINT + 100n);          // backed only by r1's credit
    const r2 = receive(carol, s2);
    const all = [...alice.blocks, ...bob.blocks, ...carol.blocks];
    const seen = new Map([[r1.hash, Date.now()], [r2.hash, r2.timestamp]]);   // r1 seen late, r2 seen young
    const view = (l: EngineLedger) => [l.getPendingCredit(pub(bob)), l.getPendingCredit(pub(carol)), l.getUnclaimedForAccount(pub(carol)).length];
    for (let seed = 1; seed <= 40; seed++) {
      const l = ledger();
      expect(l.replayPersisted(shuffled(all, seed), h => ({ seenAt: seen.get(h) })).failed).toBe(0);
      expect(view(l)).toEqual([400, Number(MINT) + 100, 0]);
      expect(l.noteClaimEvidence(s1.hash, claims(s1.hash))).toBe(true);
      expect(view(l)).toEqual([0, 0, 0]);
      // Evidence noted BEFORE the blocks arrive gives the same fixpoint.
      const early = ledger();
      early.noteClaimEvidence(s1.hash, claims(s1.hash));
      early.replayPersisted(shuffled(all, seed + 100), h => ({ seenAt: seen.get(h) }));
      expect(view(early)).toEqual([0, 0, 0]);
    }
  });

  it('a reload keeps the judgement: first sight and shown evidence come back from the store, nothing is asked twice', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    const r = receive(bob, s);
    const all = [...alice.blocks, ...bob.blocks];
    const lateSeen = Date.now();
    const a = ledger();
    a.replayPersisted(all, () => ({ seenAt: lateSeen }));
    expect(a.getPendingCredit(pub(bob))).toBe(400);
    const b = ledger();
    b.replayPersisted(all, h => (h === r.hash ? { seenAt: lateSeen, claimShown: true } : undefined));
    expect(b.getPendingCredit(pub(bob))).toBe(0);
    expect(b.receivesAwaitingClaimEvidence()).toHaveLength(0);
    // A row that lost its first sight is judged as seen now — never young by default.
    const c = ledger();
    c.replayPersisted(all);
    expect(c.getPendingCredit(pub(bob))).toBe(400);
  });

  it('our own late claim waits too: createReceive of an old proven send is pending until the referees hold it', async () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    const l = ledger();
    l.replayPersisted([...alice.blocks, ...bob.blocks]);
    const r = await l.createReceive(pub(bob), s.hash, bob.keys);
    expect(r.block).toBeDefined();
    expect(l.getPendingCredit(pub(bob))).toBe(400);
    expect(l.noteClaimEvidence(s.hash, claims(s.hash))).toBe(true);
    expect(l.getPendingCredit(pub(bob))).toBe(0);
  });

  it('a recalled send is not asked about: it is void, and evidence cannot un-void it', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    receive(bob, s);
    const at = head(alice).timestamp + HORIZON;
    const statement = { network: 'testnet', sendHash: s.hash, kind: OUTCOME_RECALL } as const;
    append(alice, {
      type: 'recall', sourceHash: s.hash, amount: 400n, balance: head(alice).balance + 400n,
      outcome: outcomeToHex({ statement, cosigs: TEST_ATTESTERS.map(k => cosignOutcome(statement, k, at)) }),
    }, HORIZON);
    const l = ledger();
    expect(l.replayPersisted([...alice.blocks, ...bob.blocks]).failed).toBe(0);
    expect(l.receivesAwaitingClaimEvidence()).toHaveLength(0);
    l.noteClaimEvidence(s.hash, claims(s.hash));       // k colluding referees aside, this cannot exist; it still releases nothing
    expect(l.getPendingCredit(pub(bob))).toBe(400);
  });

  it('a referee\'s own view keeps its commitment table as the evidence (the gate is off there, and only there)', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    receive(bob, s);
    const l = ledger();
    l.claimEvidenceRequired = false;
    l.replayPersisted([...alice.blocks, ...bob.blocks]);
    expect(l.getPendingCredit(pub(bob))).toBe(0);
    expect(l.receivesAwaitingClaimEvidence()).toHaveLength(0);
  });

  it('nothing is kept past its use: a reset empties the S42 state', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    receive(bob, s);
    const l = ledger();
    l.replayPersisted([...alice.blocks, ...bob.blocks]);
    l.noteClaimEvidence(s.hash, claims(s.hash));
    expect(l.getPendingCredit(pub(bob))).toBe(0);
    l.reset();
    // The chains come back: judged afresh (seen now → late), and the evidence went with the reset.
    l.replayPersisted([...alice.blocks, ...bob.blocks]);
    expect(l.getPendingCredit(pub(bob))).toBe(400);
  });
});
