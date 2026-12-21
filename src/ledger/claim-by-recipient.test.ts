import { describe, it, expect } from 'vitest';

import { MINT } from './engine/types.js';
import { generateKeyPair, type KeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createOpenBlock, createBlock, type Block } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { attestAt, testIdentityPolicy } from '../engine/core/test-identity.js';
import { EngineLedger } from './engine-ledger.js';

/**
 * SCREENING §27, attacked at the ledger. The S33 guard ("a send credits once")
 * was one global flag per send, set by ANY chain's receive naming it. A
 * stranger's receive — one signature, applied before the sender's chain is
 * held (replay is accountId-sorted, so the stranger grinds a low key) — then
 * refused the true recipient's receive, truncating an honest chain, and took
 * the send off the sender's recall list. The guard is per claimant chain now.
 */

const T0 = Date.now() - 3600_000;
const ledger = () => new EngineLedger('testnet', undefined, testIdentityPolicy('testnet'));
interface Chain { keys: KeyPair; acc: AccountAccumulator; blocks: Block[] }
function open(): Chain {
  const keys = generateKeyPair();
  const acc = new AccountAccumulator();
  const c = deriveCommitment(`nid-${keys.pub.slice(0, 10)}#0`, keys.pub);
  const b = createOpenBlock({ accountId: keys.pub, identityCommitment: c, attestations: attestAt(keys.pub, c, T0), timestamp: T0, balance: MINT }, keys.priv, acc);
  return { keys, acc, blocks: [b] };
}
const head = (c: Chain) => c.blocks[c.blocks.length - 1]!;
const pub = (c: Chain) => c.keys.pub;
function append(c: Chain, fields: Partial<Block> & { type: Block['type']; balance: bigint }): Block {
  const h = head(c);
  const b = createBlock({
    accountId: pub(c), index: h.index + 1, previousHash: h.hash, shard: h.shard, timestamp: h.timestamp + 1000, ...fields,
  } as Parameters<typeof createBlock>[0], c.keys.priv, c.acc);
  c.blocks.push(b);
  return b;
}
const send = (c: Chain, to: Chain, amount: bigint) => append(c, { type: 'send', recipient: pub(to), amount, balance: head(c).balance - amount });
const receive = (c: Chain, src: Block) =>
  append(c, { type: 'receive', sourceHash: src.hash, amount: src.amount!, balance: head(c).balance + src.amount! });
/** A random interleaving of the chains, each in its own order — what gossip can deliver. */
function interleaved(chains: readonly Chain[], seed: number): Block[] {
  const next = chains.map(() => 0);
  const out: Block[] = [];
  let s = seed || 1;
  for (;;) {
    const open = chains.map((c, i) => i).filter(i => next[i]! < chains[i]!.blocks.length);
    if (!open.length) return out;
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    const i = open[Math.abs(s) % open.length]!;
    out.push(chains[i]!.blocks[next[i]!++]!);
  }
}

describe('a receive is its own chain\'s claim, never the send\'s (SCREENING §27)', () => {
  it('THE ATTACK: a stranger\'s receive applied first no longer refuses the recipient\'s own', () => {
    const alice = open(), bob = open(), mal = open();
    const s = send(alice, bob, 400n);
    receive(mal, s);                 // forged: the send is bob's
    receive(bob, s);
    const l = ledger();
    // The stranger's chain arrives before the sender's — nothing here can refute it yet.
    for (const b of mal.blocks) expect(l.addBlock(b).success).toBe(true);
    for (const b of bob.blocks) expect(l.addBlock(b)).toEqual({ success: true });   // was: 'source send already received'
    expect(l.getAccountHead(pub(bob))?.index).toBe(1);
    for (const b of alice.blocks) expect(l.addBlock(b).success).toBe(true);
    expect(l.getAccountBalance(pub(bob))).toBe(Number(MINT) + 400);
    expect(l.getPendingCredit(pub(bob))).toBe(0);
    // The forger gains nothing: its credit never releases.
    expect(l.getPendingCredit(pub(mal))).toBe(400);
    expect(l.getAccountBalance(pub(mal))).toBe(Number(MINT));
  });

  it('a stranger\'s receive is not the send\'s claim: still offered to its recipient, still on the sender\'s recall list', () => {
    const alice = open(), bob = open(), mal = open();
    const s = send(alice, bob, 400n);
    receive(mal, s);
    const l = ledger();
    for (const b of [...mal.blocks, ...alice.blocks, ...bob.blocks]) expect(l.addBlock(b).success).toBe(true);
    expect(l.isSendClaimed(s.hash)).toBe(false);
    expect(l.ownUnclaimedSends(pub(alice)).map(b => b.hash)).toEqual([s.hash]);
    expect(l.getUnclaimedForAccount(pub(bob)).map(u => u.sendBlockHash)).toEqual([s.hash]);
    expect(l.transferSettled(s.hash)).toBe(true);     // on offer — nothing a proof would add
    // …and bob's real receive, arriving last, is the claim.
    expect(l.addBlock(receive(bob, s))).toEqual({ success: true });
    expect(l.isSendClaimed(s.hash)).toBe(true);
    expect(l.ownUnclaimedSends(pub(alice))).toEqual([]);
    expect(l.getUnclaimedForAccount(pub(bob))).toEqual([]);
    expect(l.getAccountBalance(pub(bob))).toBe(Number(MINT) + 400);
  });

  it('S33 holds where it matters: one chain is credited for a send once, in any order', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    receive(bob, s);
    const again = createBlock({
      accountId: pub(bob), index: 2, previousHash: head(bob).hash, shard: head(bob).shard, timestamp: head(bob).timestamp + 1000,
      type: 'receive', sourceHash: s.hash, amount: 400n, balance: head(bob).balance + 400n,
    } as Parameters<typeof createBlock>[0], bob.keys.priv, bob.acc);
    for (const first of [alice, bob]) {
      const l = ledger();
      const second = first === alice ? bob : alice;
      for (const b of [...first.blocks, ...second.blocks]) expect(l.addBlock(b).success).toBe(true);
      expect(l.addBlock(again)).toEqual({ success: true });   // joins the chain (a pruned holder could not refuse it)…
      expect(l.getAccountBalance(pub(bob))).toBe(Number(MINT) + 400);   // …and credits nothing
      expect(l.getPendingCredit(pub(bob))).toBe(400);
    }
  });

  it('every replay order agrees, forged receives included', () => {
    const alice = open(), bob = open(), mal = open(), mal2 = open();
    const s = send(alice, bob, 400n);
    const s2 = send(alice, bob, 50n);
    receive(mal, s); receive(mal2, s); receive(mal2, s2);
    receive(bob, s); receive(bob, s2);
    send(bob, alice, MINT + 420n);       // spends both credits
    const honest = (l: EngineLedger) => [alice, bob].map(c =>
      `${l.getAccountHead(pub(c))?.index}:${l.getAccountBalance(pub(c))}:${l.getPendingCredit(pub(c))}`).join(' ');
    const expected = `2:${Number(MINT) - 450}:0 3:30:0`;
    for (let seed = 1; seed <= 60; seed++) {
      const l = ledger();
      for (const b of interleaved([alice, bob, mal, mal2], seed)) l.addBlock(b);
      // Honest chains are identical in every order; a forger's receive is refused (sender held first) or pending forever.
      expect(honest(l), `seed ${seed}`).toBe(expected);
      expect(l.getUnclaimedForAccount(pub(alice)).map(u => u.amount)).toEqual([Number(MINT) + 420]);   // backed in every order
      expect(l.getAccountBalance(pub(mal))).toBe(Number(MINT));
      expect(l.getAccountBalance(pub(mal2))).toBe(Number(MINT));
    }
  });

  it('purging a chain removes its claims: the chain can be held again', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 400n);
    receive(bob, s);
    const l = ledger();
    expect(l.replayPersisted([...alice.blocks, ...bob.blocks]).failed).toBe(0);
    l.purgeAccount(pub(bob));
    for (const b of bob.blocks) expect(l.addBlock(b).success).toBe(true);   // was refused: the purged chain's own claim stayed
    expect(l.getAccountBalance(pub(bob))).toBe(Number(MINT) + 400);
  });
});
