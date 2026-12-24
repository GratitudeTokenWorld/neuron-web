import { describe, it, expect } from 'vitest';

import { MINT } from './engine/types.js';
import { generateKeyPair, type KeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createOpenBlock, createBlock, type Block } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { buildPacketFromChain, verifyPacket } from '../engine/core/counterparty-proof.js';
import { attestAt, testIdentityPolicy } from '../engine/core/test-identity.js';
import { testLedger } from './test-ledger.js';

/**
 * D15 (S29) and D16 (S30), attacked: a light claim checks the transfer's
 * arithmetic against its parent; a receive whose source is not shown is kept
 * but credits nothing, and a send spending such credit is not offered — on
 * every replay order, and across a reload.
 */

/** A chain under construction: keys, accumulator and its blocks so far. */
interface Chain { keys: KeyPair; acc: AccountAccumulator; blocks: Block[] }

function open(): Chain {
  const keys = generateKeyPair();
  const acc = new AccountAccumulator();
  const now = Date.now();
  const c = deriveCommitment(`nid-${keys.pub.slice(0, 10)}#0`, keys.pub);
  const b = createOpenBlock({ accountId: keys.pub, identityCommitment: c, attestations: attestAt(keys.pub, c, now), timestamp: now, balance: MINT }, keys.priv, acc);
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

const send = (c: Chain, to: Chain, amount: bigint) =>
  append(c, { type: 'send', recipient: pub(to), amount, balance: head(c).balance - amount });
const receive = (c: Chain, src: Block) =>
  append(c, { type: 'receive', sourceHash: src.hash, amount: src.amount!, balance: head(c).balance + src.amount! });
/** A receive naming a send that exists nowhere. */
const forgedReceive = (c: Chain, amount: bigint) =>
  append(c, { type: 'receive', sourceHash: 'ab'.repeat(16) + pub(c).slice(2, 34), amount, balance: head(c).balance + amount });

const n = (x: bigint) => Number(x);

describe('D15 — a light claim checks the transfer against its parent', () => {
  it('a packet without the parent, or with another block as the parent, is refused', () => {
    const a = open(), b = open();
    send(a, b, 5n);
    const s = send(a, b, 7n);
    const packet = buildPacketFromChain(a.blocks, s.hash)!;
    const policy = testIdentityPolicy('testnet');
    expect(verifyPacket(packet, pub(b), policy)).toEqual({ ok: true });
    expect(verifyPacket({ ...packet, history: packet.history.slice(0, -1) }, pub(b), policy).reason).toBe('packet lacks the send\'s parent');
    expect(verifyPacket({ ...packet, history: [] }, pub(b), policy).reason).toBe('packet lacks the send\'s parent');
    expect(verifyPacket({ ...packet, history: [a.blocks[0]!, a.blocks[0]!] }, pub(b), policy).reason).toBe('packet history is not one chain');
    // A parent rewritten to a richer balance no longer hashes to previousHash.
    const parent = packet.history[packet.history.length - 1]!;
    expect(verifyPacket({ ...packet, history: [...packet.history.slice(0, -1), { ...parent, balance: MINT * 100n }] }, pub(b), policy).ok).toBe(false);
  });

  it('an nft-send that moves balance is refused by a light claim, as by a holder', () => {
    const a = open(), b = open();
    const ns = append(a, { type: 'nft-send', tokenId: 'cd'.repeat(32), recipient: pub(b), balance: MINT * 2n });
    const v = verifyPacket(buildPacketFromChain(a.blocks, ns.hash)!, pub(b), testIdentityPolicy('testnet'));
    expect(v).toEqual({ ok: false, reason: 'send arithmetic: nft-send must preserve balance' });
    const holder = testLedger();
    expect(holder.addBlock(a.blocks[0]!).success).toBe(true);
    expect(holder.addBlock(ns).error).toBe('nft-send must preserve balance');
  });

  it('honest jitter: a send dated at its parent\'s millisecond is claimable by proof', async () => {
    const a = open(), b = open();
    const s = append(a, { type: 'send', recipient: pub(b), amount: 3n, balance: MINT - 3n }, 0);
    const l = testLedger();
    for (const x of b.blocks) l.addBlock(x);
    expect(l.registerVerifiedSend(buildPacketFromChain(a.blocks, s.hash)!, pub(b))).toEqual({ ok: true });
  });
});

describe('D16 — a receive credits once its source is shown', () => {
  it('a forged-source receive mid-chain is kept with everything after it, and adds nothing spendable', async () => {
    const eve = open(), bob = open();
    const fake = forgedReceive(eve, MINT * 1000n);
    append(eve, { type: 'update', updates: { bio: 'x' }, balance: head(eve).balance });
    const l = testLedger();
    for (const b of [...eve.blocks, ...bob.blocks]) expect(l.addBlock(b)).toEqual({ success: true });
    expect(l.getAccountHead(pub(eve))?.index).toBe(2);   // never truncated
    expect(l.isCreditPending(fake.hash)).toBe(true);
    expect(l.getAccountBalance(pub(eve))).toBe(n(MINT));
    // The author's own path refuses to spend it.
    l.registerAccount({ username: 'bob', pub: pub(bob) });
    expect((await l.createSend(pub(eve), pub(bob), n(MINT) + 1, eve.keys)).error).toBe('Insufficient balance');
    expect(l.bondStake(pub(eve), MINT + 1n).ok).toBe(false);
  });

  it('laundering through an accomplice: the send spending forged credit is not offered, and its receive stays pending', () => {
    const eve = open(), bob = open();
    forgedReceive(eve, MINT * 1000n);
    const s = send(eve, bob, MINT * 1000n);        // step-consistent: the parent holds the forged credit
    const r = receive(bob, s);
    const l = testLedger();
    for (const b of [...eve.blocks, ...bob.blocks]) expect(l.addBlock(b)).toEqual({ success: true });
    expect(l.getUnclaimedForAccount(pub(bob))).toEqual([]);
    expect(l.isCreditPending(r.hash)).toBe(true);
    expect(l.getAccountBalance(pub(bob))).toBe(n(MINT));
  });

  it('a held send that spends pending credit is offered only once that credit releases (two hops)', () => {
    const carol = open(), eve = open(), bob = open();
    const c1 = send(carol, eve, 500n);
    receive(eve, c1);
    const e1 = send(eve, bob, MINT + 100n);         // spends the received 500
    const l = testLedger();
    for (const b of [...eve.blocks, ...bob.blocks]) l.addBlock(b);
    expect(l.getUnclaimedForAccount(pub(bob))).toEqual([]);   // eve's credit is pending here
    expect(l.transferSettled(e1.hash)).toBe(false);           // so a proof is what the claim path tries
    for (const b of carol.blocks) l.addBlock(b);               // carol's chain arrives
    expect(l.getPendingCredit(pub(eve))).toBe(0);
    expect(l.getUnclaimedForAccount(pub(bob)).map(u => u.sendBlockHash)).toEqual([e1.hash]);
  });

  it('the source arriving later releases a receive replayed first', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 40n);
    const r = receive(bob, s);
    const l = testLedger();
    for (const b of bob.blocks) l.addBlock(b);
    expect(l.isCreditPending(r.hash)).toBe(true);
    expect(l.getAccountBalance(pub(bob))).toBe(n(MINT));
    for (const b of alice.blocks) l.addBlock(b);
    expect(l.isCreditPending(r.hash)).toBe(false);
    expect(l.getAccountBalance(pub(bob))).toBe(n(MINT + 40n));
  });

  it('a proof releases a receive replayed first, and reports ok so the caller persists the send', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 40n);
    const r = receive(bob, s);
    const l = testLedger();
    for (const b of bob.blocks) l.addBlock(b);
    expect(l.registerVerifiedSend(buildPacketFromChain(alice.blocks, s.hash)!, pub(bob))).toEqual({ ok: true });
    expect(l.isCreditPending(r.hash)).toBe(false);
    expect(l.getUnclaimedForAccount(pub(bob))).toEqual([]);   // already claimed — never re-offered
    // Once released, a second proof has nothing to do.
    expect(l.registerVerifiedSend(buildPacketFromChain(alice.blocks, s.hash)!, pub(bob)).error).toBe('already claimed');
  });

  it('a recovered device: the synced chain\'s receive waits, and the claim path asks a proof for it', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 40n);
    const r = receive(bob, s);
    const fresh = testLedger();
    for (const b of bob.blocks) fresh.addBlock(b);   // bob's own chain, from the archives
    expect(fresh.transferSettled(s.hash)).toBe(false);
    expect(fresh.registerVerifiedSend(buildPacketFromChain(alice.blocks, s.hash)!, pub(bob)).ok).toBe(true);
    expect(fresh.isCreditPending(r.hash)).toBe(false);
    expect(fresh.transferSettled(s.hash)).toBe(true);
  });

  it('a receive that does not match its source stays pending, whichever is here first (S49: refusing it forked holders by arrival order)', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 40n);
    const bad = append(bob, { type: 'receive', sourceHash: s.hash, amount: 400n, balance: head(bob).balance + 400n });
    const first = testLedger();
    for (const b of alice.blocks) first.addBlock(b);
    first.addBlock(bob.blocks[0]!);
    expect(first.addBlock(bad).success).toBe(true);
    expect(first.isCreditPending(bad.hash)).toBe(true);
    expect(first.checkpointStatement(pub(bob))!.pendingReceives).toEqual([1]);
    const late = testLedger();
    for (const b of bob.blocks) late.addBlock(b);
    for (const b of alice.blocks) late.addBlock(b);
    expect(late.isCreditPending(bad.hash)).toBe(true);
    expect(late.getAccountBalance(pub(bob))).toBe(n(MINT));
  });

  // A cycle with no outside source cannot be built (each receive hashes its
  // source, so the hashes would be circular); one seeded by a forged credit can.
  it('credit passed back and forth on a forged seed never releases', () => {
    const x = open(), y = open();
    forgedReceive(x, 10n);
    const sx = send(x, y, MINT + 10n);        // all of x's balance, the seed included
    receive(y, sx);
    const sy = send(y, x, MINT + 5n);         // paid out of sx
    receive(x, sy);
    const l = testLedger();
    for (const b of [...y.blocks, ...x.blocks]) expect(l.addBlock(b).success).toBe(true);
    expect(l.getPendingCredit(pub(x))).toBe(n(10n + MINT + 5n));
    expect(l.getPendingCredit(pub(y))).toBe(n(MINT + 10n));
    expect(l.getAccountBalance(pub(y))).toBe(0);   // overdrawn by what it spent of pending credit
  });

  it('a frozen sender\'s held send releases nothing', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 40n);
    const r = receive(bob, s);
    const l = testLedger();
    for (const b of bob.blocks) l.addBlock(b);
    for (const b of alice.blocks.slice(0, 1)) l.addBlock(b);
    // Alice equivocates at index 1 (two signed siblings); the sibling arrives first.
    const fork = createBlock({ ...s, amount: 41n, balance: MINT - 41n } as Parameters<typeof createBlock>[0], alice.keys.priv, (() => {
      const a = new AccountAccumulator(); a.append(alice.blocks[0]!); return a;
    })());
    expect(l.addBlock(fork).success).toBe(true);
    expect(l.addBlock(s).success).toBe(false);   // conflicting → frozen
    expect(l.isEquivocated(pub(alice))).toBe(true);
    expect(l.isCreditPending(r.hash)).toBe(true);
  });
});

describe('D16 — every replay order converges, and so does a reload', () => {
  /** A small economy: honest pass-through (carol → eve → bob), a forger, a proof-claimed send. */
  function economy() {
    const carol = open(), eve = open(), bob = open(), mal = open(), dan = open();
    const c1 = send(carol, eve, 700n);
    receive(eve, c1);
    const e1 = send(eve, bob, MINT + 300n);
    receive(bob, e1);
    send(bob, carol, 50n);
    forgedReceive(mal, MINT * 50n);
    const m1 = send(mal, dan, MINT * 40n);
    receive(dan, m1);
    send(dan, carol, MINT + 1n);
    return { all: [carol, eve, bob, mal, dan] };
  }

  function snapshot(l: ReturnType<typeof testLedger>, chains: Chain[]) {
    return chains.map(c => ({
      head: l.getAccountHead(pub(c))?.index,
      balance: l.getAccountBalance(pub(c)),
      pending: l.getPendingCredit(pub(c)),
      unclaimed: l.getUnclaimedForAccount(pub(c)).map(u => u.sendBlockHash).sort(),
    }));
  }

  /** Deterministic shuffle (xorshift), so a failure names its seed. */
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

  it('the same balances and pending credit in accountId order, its reverse, and 40 shuffles', () => {
    const { all } = economy();
    const blocks = all.flatMap(c => c.blocks);
    const byAccount = [...blocks].sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : a.index - b.index));
    const reference = testLedger();
    expect(reference.replayPersisted(byAccount).failed).toBe(0);
    const want = snapshot(reference, all);
    // Honest money released through two hops; the forged chain's credit did not.
    expect(want.map(w => w.pending)).toEqual([0, 0, 0, n(MINT * 50n), n(MINT * 40n)]);
    expect(want[2]!.balance).toBe(n(MINT + MINT + 300n - 50n));

    const reversed = [...byAccount].reverse();
    const orders = [reversed, ...Array.from({ length: 40 }, (_, i) => shuffled(blocks, i + 7))];
    for (const order of orders) {
      const l = testLedger();
      expect(l.replayPersisted(order).failed).toBe(0);
      expect(snapshot(l, all)).toEqual(want);
    }
  });

  it('a proof-claimed credit survives a reload: the persisted send re-releases it', async () => {
    const alice = open(), carol = open();
    const live = testLedger();
    for (const b of carol.blocks) live.addBlock(b);
    const s = send(alice, carol, 99n);
    expect(live.registerVerifiedSend(buildPacketFromChain(alice.blocks, s.hash)!, pub(carol)).ok).toBe(true);
    const r = (await live.createReceive(pub(carol), s.hash, carol.keys)).block!;
    expect(live.getAccountBalance(pub(carol))).toBe(n(MINT + 99n));

    // What the node persisted: carol's chain and the proven send (proof-claim.ts) — never alice's chain.
    for (const order of [[...carol.blocks, r, s], [s, r, ...carol.blocks]]) {
      const reloaded = testLedger();
      reloaded.replayPersisted(order);
      expect(reloaded.getAccountBalance(pub(carol))).toBe(n(MINT + 99n));
      expect(reloaded.getPendingCredit(pub(carol))).toBe(0);
    }
    // Without the persisted send the credit is pending, not lost and not granted.
    const bare = testLedger();
    bare.replayPersisted([...carol.blocks, r]);
    expect(bare.getPendingCredit(pub(carol))).toBe(99);
  });
});

describe('known residual of a light claim (ARCHITECTURE §13 S34)', () => {
  // A packet shows the send and its parent; blocks before the parent are not
  // seen, so a forged credit there is invisible to the claim. Holders of the
  // sender's chain defer it (above); a light verifier cannot. Needs a decision.
  it('S34 CLOSED (D19): a light claim of a send funded by a forged credit does not credit', async () => {
    const eve = open(), bob = open();
    forgedReceive(eve, MINT * 1000n);
    const s = send(eve, bob, MINT * 1000n);
    const l = testLedger();
    for (const b of bob.blocks) l.addBlock(b);
    l.registerVerifiedSend(buildPacketFromChain(eve.blocks, s.hash)!, pub(bob));
    await l.createReceive(pub(bob), s.hash, bob.keys);
    expect(l.getAccountBalance(pub(bob))).toBe(n(MINT));
  });
});
