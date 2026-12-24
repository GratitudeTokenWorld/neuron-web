import { describe, it, expect } from 'vitest';

import { MINT } from './engine/types.js';
import { generateKeyPair, type KeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createOpenBlock, createBlock, type Block } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { attestAt, testIdentityPolicy, TEST_ATTESTERS } from '../engine/core/test-identity.js';
import {
  checkpointPolicyFrom, checkpointToHex, cosign, refereeQuorumError, type CheckpointPolicy, type CheckpointStatement,
} from '../engine/core/checkpoint.js';
import { cosignOutcome, outcomeToHex, OUTCOME_RECALL, type OutcomeRecord } from '../engine/core/send-outcome.js';
import { EngineLedger } from './engine-ledger.js';

/**
 * D21 attacked at the ledger (DECISIONS 2026-12-20 evening): a send waits
 * until claimed; its sender may recall it after `recallAfterMs` with a
 * k-cosigned outcome; unclaimed and unrecalled past `poolAfterMs` it is pooled
 * by the sender's checkpoint. Every rule must give the same answer in every
 * replay order — the recalled/pooled set is a function of the held blocks
 * (stratum 1), D16 runs over it (stratum 2).
 */

const DAY = 24 * 3600_000;
const T0 = Date.now() - 4000 * DAY;   // room for a 10-year pool horizon before "now"
const policy: CheckpointPolicy = checkpointPolicyFrom(testIdentityPolicy('testnet'));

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

function outcome(sendHash: string, at: number, signers: readonly KeyPair[] = TEST_ATTESTERS, network = 'testnet'): OutcomeRecord {
  const statement = { network, sendHash, kind: OUTCOME_RECALL } as const;
  return { statement, cosigs: signers.map(a => cosignOutcome(statement, a, at)) };
}
/** A recall `dt` after the head, its outcome cosigned in a window opening then. */
function recall(c: Chain, s: Block, opts: { dt?: number; signers?: readonly KeyPair[]; sendHash?: string; amount?: bigint } = {}): Block {
  const dt = opts.dt ?? policy.recallAfterMs;
  const at = head(c).timestamp + dt;
  const amount = opts.amount ?? s.amount!;
  return append(c, {
    type: 'recall', sourceHash: s.hash, amount, balance: head(c).balance + amount,
    outcome: outcomeToHex(outcome(opts.sendHash ?? s.hash, at, opts.signers)),
  }, dt);
}
/** A checkpoint `dt` after the head carrying D21 fields, cosigned by `signers`. */
function checkpoint(c: Chain, v: EngineLedger, d21: Pick<CheckpointStatement, 'ubiThrough' | 'ubi' | 'pooled'>, dt = 1000, signers = TEST_ATTESTERS, over: Partial<CheckpointStatement> = {}): Block {
  const st = { ...v.checkpointStatement(pub(c), undefined, d21)!, ...over };
  const at = head(c).timestamp + dt;
  return append(c, { type: 'checkpoint', balance: head(c).balance + d21.ubi, checkpoint: checkpointToHex({ statement: st, cosigs: signers.map(a => cosign(st, a, at)) }) }, dt);
}
function replay(blocks: readonly Block[], l = ledger()) {
  const r = l.replayPersisted(blocks);
  return { l, r };
}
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

describe('D21 recall — the sender takes back an unclaimed send after the horizon', () => {
  it('a k-cosigned recall after the horizon restores the amount; the send is no longer offered', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    recall(alice, s);
    const { l, r } = replay([...alice.blocks, ...bob.blocks]);
    expect(r.failed).toBe(0);
    expect(l.getAccountBalance(pub(alice))).toBe(Number(MINT));
    expect(l.sendResolution(s.hash)).toBe('recall');
    expect(l.isSendVoided(s.hash)).toBe(true);
  });

  it('every forged recall is refused: early, one cosigner, another send\'s outcome, wrong amount, twice, a send not its own', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    const s2 = send(alice, bob, 50n);
    const base = [...alice.blocks];
    const at = (b: Block) => replay([...base, b]).r.failed;
    const fork = (): Chain => ({ keys: alice.keys, acc: rebuildAcc(base), blocks: [...base] });
    expect(at(recall(fork(), s, { dt: policy.recallAfterMs - 2000 }))).toBe(1);        // before the horizon (send + 1 s + dt)
    expect(at(recall(fork(), s, { signers: [TEST_ATTESTERS[0]!] }))).toBe(1);         // 1 of k = 2
    expect(at(recall(fork(), s, { signers: [generateKeyPair(), generateKeyPair()] }))).toBe(1);   // not designated
    expect(at(recall(fork(), s, { sendHash: s2.hash }))).toBe(1);                      // outcome names another send
    expect(at(recall(fork(), s, { amount: 401n }))).toBe(1);                           // more than was sent
    const twice = fork();
    recall(twice, s);
    expect(replay(twice.blocks).r.failed).toBe(0);
    recall(twice, s, { dt: 1000 });
    expect(replay(twice.blocks).r.failed).toBe(1);
    // Mallory "recalls" alice's send on her own chain.
    const mal = open();
    append(mal, { type: 'recall', sourceHash: s.hash, amount: 400n, balance: head(mal).balance + 400n, outcome: outcomeToHex(outcome(s.hash, T0 + policy.recallAfterMs * 2)) }, policy.recallAfterMs * 2);
    expect(replay([...alice.blocks, ...mal.blocks]).r.failed).toBe(1);
  });

  it('no exclusivity, no referee: a policy with 2k ≤ n refuses recalls and pools (stated, not assumed)', () => {
    const three = [...TEST_ATTESTERS, generateKeyPair()];
    const weak = { ...policy, cosigners: new Set(three.map(a => a.pub)), k: 1 };
    expect(refereeQuorumError(weak)).toMatch(/2k > n/);
    expect(refereeQuorumError(policy)).toBeUndefined();   // today: k = n = 2
    const l = new EngineLedger('testnet', undefined, testIdentityPolicy('testnet'));
    l.setCheckpointPolicy(weak);
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    recall(alice, s);
    expect(l.replayPersisted(alice.blocks).failed).toBe(1);
  });
});

describe('claim vs recall — the receive of a recalled send stays in its chain, pending forever', () => {
  it('in accountId order, its reverse, and 40 shuffles: recipient\'s credit pending, sender\'s balance restored', () => {
    const alice = open(), bob = open(), carol = open();
    const s = send(alice, bob, 400n);
    receive(bob, s);                                  // bob claimed where no referee saw it…
    send(bob, carol, MINT + 100n);                    // …and spends the credit
    recall(alice, s);                                 // the referees saw no claim: recall cosigned
    const blocks = [...alice.blocks, ...bob.blocks, ...carol.blocks];
    const snap = (l: EngineLedger) => [alice, bob, carol].map(c => ({ bal: l.getAccountBalance(pub(c)), pending: l.getPendingCredit(pub(c)) }));
    const { l: ref, r } = replay(blocks);
    expect(r.failed).toBe(0);
    const want = snap(ref);
    expect(want[0]!.bal).toBe(Number(MINT));          // alice has it back
    expect(want[1]!.pending).toBe(400);               // bob's credit is never shown
    expect(ref.isSendVoided(s.hash)).toBe(true);
    // carol's credit from bob's over-spend is not offered: bob's send spent pending credit (D16).
    expect([...ref.unclaimedSends.values()].filter(u => u.toPub === pub(carol))).toEqual([]);
    for (let i = 0; i < 40; i++) expect(snap(replay(shuffled(blocks, i + 7)).l)).toEqual(want);
    expect(snap(replay([...blocks].reverse()).l)).toEqual(want);
  });

  it('a recall arriving AFTER the receive was released re-derives D16: released → pending, nothing double-spendable', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    receive(bob, s);
    const before = alice.blocks.length;
    recall(alice, s);
    const l = ledger();
    // Seen while the send was young (S42): a holder that first sees it past the horizon waits for the referees instead.
    const seenWhenWritten = (h: string) => ({ seenAt: bob.blocks.find(b => b.hash === h)?.timestamp });
    expect(l.replayPersisted([...alice.blocks.slice(0, before), ...bob.blocks], seenWhenWritten).failed).toBe(0);
    expect(l.getPendingCredit(pub(bob))).toBe(0);    // released: its source was held and backed
    expect(l.addBlock(alice.blocks[before]!).success).toBe(true);
    expect(l.getPendingCredit(pub(bob))).toBe(400);  // the recall voided it
    const fresh = replay([...alice.blocks, ...bob.blocks]).l;
    expect(fresh.getPendingCredit(pub(bob))).toBe(400);
  });

  it('a recalled send cannot be claimed afterwards, through createReceive or a G2 packet', async () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    recall(alice, s);
    const l = replay([...alice.blocks, ...bob.blocks]).l;
    const r = await l.createReceive(pub(bob), s.hash, bob.keys);
    expect(r.error).toMatch(/recalled/);
  });
});

describe('the author path — createRecall', () => {
  it('dates inside the outcome windows and past the horizon, pre-checks the rule, and a fresh holder accepts it', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    const l = replay([...alice.blocks, ...bob.blocks]).l;
    expect(l.ownUnclaimedSends(pub(alice)).map(b => b.hash)).toEqual([s.hash]);
    const early = s.timestamp + 1000;
    expect(l.createRecall(pub(alice), s.hash, alice.keys, outcome(s.hash, early), early).error).toMatch(/horizon/);
    const at = s.timestamp + policy.recallAfterMs + 5000;
    expect(l.createRecall(pub(alice), s.hash, alice.keys, outcome(s.hash, at, [TEST_ATTESTERS[0]!]), at).error).toMatch(/1\/2/);
    const r = l.createRecall(pub(alice), s.hash, alice.keys, outcome(s.hash, at), at - 60_000);
    expect(r.error).toBeUndefined();
    expect(r.block!.timestamp).toBe(at);
    expect(l.ownUnclaimedSends(pub(alice))).toEqual([]);
    const fresh = ledger();
    expect(fresh.replayPersisted([...l.getAccountChain(pub(alice)), ...bob.blocks]).failed).toBe(0);
    expect(fresh.getAccountBalance(pub(alice))).toBe(Number(MINT));
  });
});

describe('D21 pool — the sender\'s checkpoint pools a send nobody claimed or recalled for 10 periods', () => {
  it('a cosigned pool voids the send (its late receive stays pending); balance unchanged', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    const v = replay(alice.blocks).l;
    checkpoint(alice, v, { ubiThrough: 0, ubi: 0n, pooled: [s.hash] }, policy.poolAfterMs);
    receive(bob, s);
    const { l, r } = replay([...alice.blocks, ...bob.blocks]);
    expect(r.failed).toBe(0);
    expect(l.sendResolution(s.hash)).toBe('pool');
    expect(l.getAccountBalance(pub(alice))).toBe(Number(MINT - 400n));
    expect(l.getPendingCredit(pub(bob))).toBe(400);
  });

  it('refused at another amount: the pot is summed from the checkpoint alone', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    const v = replay(alice.blocks).l;
    checkpoint(alice, v, { ubiThrough: 0, ubi: 0n, pooled: [s.hash] }, policy.poolAfterMs, TEST_ATTESTERS, { pooledAmounts: [401n] });
    const { l, r } = replay(alice.blocks);
    expect(r.failed).toBe(1);
    expect(l.sendResolution(s.hash)).toBeUndefined();
  });

  it('refused: before the horizon, a send of another chain, one already recalled', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    const other = send(bob, alice, 10n);
    const v = replay([...alice.blocks, ...bob.blocks]).l;
    const a1: Chain = { keys: alice.keys, acc: rebuildAcc(alice.blocks), blocks: [...alice.blocks] };
    checkpoint(a1, v, { ubiThrough: 0, ubi: 0n, pooled: [s.hash] }, policy.poolAfterMs - 5000);
    expect(replay([...a1.blocks, ...bob.blocks]).r.failed).toBe(1);
    const a2: Chain = { keys: alice.keys, acc: rebuildAcc(alice.blocks), blocks: [...alice.blocks] };
    checkpoint(a2, v, { ubiThrough: 0, ubi: 0n, pooled: [other.hash] }, policy.poolAfterMs);
    expect(replay([...a2.blocks, ...bob.blocks]).r.failed).toBe(1);
    const a3: Chain = { keys: alice.keys, acc: rebuildAcc(alice.blocks), blocks: [...alice.blocks] };
    recall(a3, s);
    const v3 = replay([...a3.blocks, ...bob.blocks]).l;
    checkpoint(a3, v3, { ubiThrough: 0, ubi: 0n, pooled: [s.hash] }, policy.poolAfterMs);
    expect(replay([...a3.blocks, ...bob.blocks]).r.failed).toBe(1);
  });
});

describe('D21 UBI share — one checkpoint field, closed periods only, each once', () => {
  const period = (ts: number) => Math.floor(ts / policy.ubiPeriodMs);
  it('the balance rises by exactly the cosigned share; a share for an open period, backwards, or twice is refused', () => {
    const alice = open();
    const v = replay(alice.blocks).l;
    const dt = 2 * policy.ubiPeriodMs;
    const cur = period(head(alice).timestamp + dt);
    const ok: Chain = { keys: alice.keys, acc: rebuildAcc(alice.blocks), blocks: [...alice.blocks] };
    checkpoint(ok, v, { ubiThrough: cur - 1, ubi: 7_000n, pooled: [] }, dt);
    const { l, r } = replay(ok.blocks);
    expect(r.failed).toBe(0);
    expect(l.getAccountBalance(pub(alice))).toBe(Number(MINT + 7_000n));
    // The same period again, with a share: refused.
    const v2 = replay(ok.blocks).l;
    const again: Chain = { keys: alice.keys, acc: rebuildAcc(ok.blocks), blocks: [...ok.blocks] };
    checkpoint(again, v2, { ubiThrough: cur - 1, ubi: 7_000n, pooled: [] }, 1000);
    expect(replay(again.blocks).r.failed).toBe(1);
    const back: Chain = { keys: alice.keys, acc: rebuildAcc(ok.blocks), blocks: [...ok.blocks] };
    checkpoint(back, v2, { ubiThrough: cur - 2, ubi: 0n, pooled: [] }, 1000);
    expect(replay(back.blocks).r.failed).toBe(1);
    // The current (open) period.
    const early: Chain = { keys: alice.keys, acc: rebuildAcc(alice.blocks), blocks: [...alice.blocks] };
    checkpoint(early, v, { ubiThrough: cur, ubi: 7_000n, pooled: [] }, dt);
    expect(replay(early.blocks).r.failed).toBe(1);
    // A balance that rises by more than the statement says.
    const greedy: Chain = { keys: alice.keys, acc: rebuildAcc(alice.blocks), blocks: [...alice.blocks] };
    const st = v.checkpointStatement(pub(alice), undefined, { ubiThrough: cur - 1, ubi: 7_000n, pooled: [] })!;
    const at = head(greedy).timestamp + dt;
    append(greedy, { type: 'checkpoint', balance: head(greedy).balance + 8_000n, checkpoint: checkpointToHex({ statement: st, cosigs: TEST_ATTESTERS.map(a => cosign(st, a, at)) }) }, dt);
    expect(replay(greedy.blocks).r.failed).toBe(1);
  });
});

function rebuildAcc(blocks: readonly Block[]): AccountAccumulator {
  const acc = new AccountAccumulator();
  for (const b of blocks) acc.append(b);
  return acc;
}
