import { describe, it, expect } from 'vitest';
import { checkpointFromHex, checkpointPolicyFrom, type CheckpointStatement } from '../engine/core/checkpoint.js';
import { heldTokens, tokensRoot } from '../engine/core/nft.js';
import { testIdentityPolicy } from '../engine/core/test-identity.js';
import { proveDoubleSpend } from '../engine/consensus/fraud.js';
import { MINT } from './engine/types.js';
import type { EngineLedger } from './engine-ledger.js';
import { testLedger } from './test-ledger.js';
import {
  all, append, checkpoint, copy, forgedReceive, head, mint, nftReceive, nftSend, open, permutations, pub, receive, revoke, send, shuffled, sub,
  type Chain,
} from './test-chains.js';

/**
 * D27, attacked (DECISIONS 2026-12-24): checkpoint v3 lists the receives still
 * pending; a covered one it does not list is credited for good. So the attacker
 * wants a checkpoint that omits a pending receive, or an event after an honest
 * one that takes a covered credit back.
 */
const replay = (blocks: ReturnType<typeof all>): EngineLedger => {
  const l = testLedger();
  expect(l.replayPersisted(blocks).failed).toBe(0);
  return l;
};
const credit = (l: EngineLedger, c: Chain) => [l.getAccountBalance(pub(c)), l.getPendingCredit(pub(c))];
/** alice pays bob 100; bob's chain, checkpointed by a validator that held both. */
function covered() {
  const alice = open(), bob = open();
  const s = send(alice, bob, 100n);
  receive(bob, s);
  const plain = copy(bob);
  checkpoint(bob, replay(all(alice, bob)));
  return { alice, bob, plain, s };
}

describe('a covered, unlisted credit is final, whatever happens to its source', () => {
  it('source gone (pruned, or never held): credited and spendable; without the checkpoint it is pending', () => {
    const { bob, plain } = covered();
    expect(credit(replay(all(plain)), plain)).toEqual([Number(MINT), 100]);
    expect(credit(replay(all(bob)), bob)).toEqual([Number(MINT) + 100, 0]);
    // What spends it is offered on: 100 more than the mint, with alice's chain unheld.
    const carol = open();
    receive(carol, send(bob, carol, MINT + 50n));
    for (const p of permutations([bob, carol])) expect(credit(replay(all(...p)), carol)).toEqual([Number(MINT) * 2 + 50, 0]);
  });

  it('sender frozen after the covering checkpoint: the payee keeps it, freeze first or chain first, live or reloaded', () => {
    const { alice, bob, plain } = covered();
    const base = { ...alice, blocks: alice.blocks.slice(0, 1) };
    const evidence = proveDoubleSpend(alice.blocks[1]!, append(copy(base), { type: 'update', updates: { a: 'b' } }))!;
    for (const [chain, want] of [[bob, [Number(MINT) + 100, 0]], [plain, [Number(MINT), 100]]] as const) {
      const first = testLedger();
      first.applyEvidence(evidence);
      first.replayPersisted(all(alice, chain));
      expect(credit(first, chain)).toEqual(want);
    }
    const late = replay(all(alice, bob));
    late.applyEvidence(evidence);
    late.recomputeCredits();
    expect(credit(late, bob)).toEqual([Number(MINT) + 100, 0]);
  });

  it('sub-account cut below the payment, even by k colluding referees: the covered credit stays, in every order', () => {
    const luci = open(), home = sub(luci), shop = open(), other = open();
    const funded = receive(home, send(luci, home, 1000n));
    const paid = send(home, shop, 600n), uncovered = send(home, other, 400n);
    receive(shop, paid);
    receive(other, uncovered);
    checkpoint(shop, replay(all(luci, home, shop, other)));
    revoke(luci, home, funded);
    const blocks = all(luci, home, shop, other);
    const snap = (l: EngineLedger) => [credit(l, shop), credit(l, other)];
    const want = [[Number(MINT) + 600, 0], [Number(MINT), 400]];
    for (const p of permutations([luci, home, shop, other])) expect(snap(replay(all(...p)))).toEqual(want);
    for (let i = 1; i <= 20; i++) expect(snap(replay(shuffled(blocks, i)))).toEqual(want);
  });

  it('an NFT received and covered is owned with its sender\'s chain gone', () => {
    const alice = open(), bob = open();
    const t = mint(alice).tokenId!;
    nftReceive(bob, t, nftSend(alice, bob, t).hash);
    const plain = copy(bob);
    checkpoint(bob, replay(all(alice, bob)));
    expect(replay(all(plain)).getNftOwner(t)).toBeUndefined();
    const l = replay(all(bob));
    expect(l.getNftOwner(t)).toBe(pub(bob));
    expect(l.transferSettled(alice.blocks[2]!.hash)).toBe(true);   // no proof is asked for again
    expect(replay(all(alice, bob)).getNftOwner(t)).toBe(pub(bob));
    // Alice's chain held only up to the mint: she looks like a holder too, and yields.
    for (const p of permutations([{ ...alice, blocks: alice.blocks.slice(0, 2) }, bob])) expect(replay(all(...p)).getNftOwner(t)).toBe(pub(bob));
  });

  it('a listed receive is not covered: it stays pending until its source is shown, then releases', () => {
    const alice = open(), bob = open();
    const s = send(alice, bob, 100n);
    receive(bob, s);
    forgedReceive(bob, 7n);
    checkpoint(bob, replay(all(bob)));               // these cosigners never saw alice's chain
    expect(checkpointFromHex(head(bob).checkpoint).statement).toMatchObject({ pending: 107n, pendingReceives: [1, 2] });
    expect(credit(replay(all(bob)), bob)).toEqual([Number(MINT), 107]);
    for (const p of permutations([alice, bob])) expect(credit(replay(all(...p)), bob)).toEqual([Number(MINT) + 100, 7]);
  });
});

describe('a checkpoint that omits a pending receive', () => {
  /** eve holds two forged credits, a forged NFT, and an honest 100. */
  function setup() {
    const alice = open(), eve = open();
    const t = mint(alice).tokenId!;
    forgedReceive(eve, 7_000n);
    receive(eve, send(alice, eve, 100n));
    nftReceive(eve, t, 'ab'.repeat(32));
    forgedReceive(eve, 5n, 'cd'.repeat(32));
    return { alice, eve, t, v: replay(all(alice, eve)) };
  }
  const verdict = (alice: Chain, eve: Chain) => {
    const l = testLedger();
    for (const b of all(alice, eve).slice(0, -1)) expect(l.addBlock(b).success).toBe(true);
    return l.addBlock(head(eve)).error;
  };

  it('the honest cosigner lists all three, and holds no token for eve', () => {
    const { eve, v } = setup();
    expect(v.checkpointStatement(pub(eve))).toMatchObject({ pending: 7_005n, pendingReceives: [1, 3, 4], tokens: 0 });
  });

  it('refused on every holder even with all k signatures, unless pending and tokens agree with the list', () => {
    const lies: Array<[string, (s: CheckpointStatement) => CheckpointStatement, RegExp]> = [
      ['a payment left out', s => ({ ...s, pendingReceives: [3, 4] }), /not the sum/],
      ['the NFT left out', s => ({ ...s, pendingReceives: [1, 4] }), /not what its chain holds/],
      ['a token claimed though listed', s => ({ ...s, tokens: 1, tokensRoot: 'aa'.repeat(32) }), /not what its chain holds/],
      ['an honest receive swapped in', s => ({ ...s, pendingReceives: [2, 3, 4] }), /not the sum/],
      ['a block that is no receive', s => ({ ...s, pendingReceives: [0, 1, 3, 4] }), /not one of its chain/],
      ['an index past what it covers', s => ({ ...s, pendingReceives: [1, 3, 4, 9] }), /not one of its chain/],
      ['another kept link', s => ({ ...s, keptPrev: 'aa'.repeat(32) }), /last permanent checkpoint/],
      ['another kept count', s => ({ ...s, keptSeq: 1 }), /last permanent checkpoint/],
    ];
    for (const [what, lie, why] of lies) {
      const { alice, eve, v } = setup();
      checkpoint(eve, v, { lie });
      expect(verdict(alice, eve), what).toMatch(why);
    }
  });

  it('a self-consistent omission is what the k cosigners vouch against: signed by one of two it is refused', () => {
    const { alice, eve, t, v } = setup();
    const lie = (s: CheckpointStatement): CheckpointStatement => {
      const tokens = heldTokens(eve.blocks, s.throughIndex, []);
      expect(tokens).toEqual([t]);
      return { ...s, pending: 0n, pendingReceives: [], tokens: 1, tokensRoot: tokensRoot(tokens) };
    };
    checkpoint(eve, v, { lie, signers: [checkpointSigner()] });
    expect(verdict(alice, eve)).toMatch(/cosigned by 0\/2/);
  });

  it('a later checkpoint cannot un-credit what an earlier one made final', () => {
    const { alice, bob } = covered();
    append(bob, { type: 'update', updates: { a: 'b' } });
    checkpoint(bob, replay(all(alice, bob)), { lie: s => ({ ...s, pending: 100n, pendingReceives: [1] }) });
    expect(verdict(alice, bob)).toMatch(/un-credits/);
  });

  it('cosigners that lost the source still state the covered credit as final', () => {
    const { bob } = covered();
    append(bob, { type: 'update', updates: { a: 'b' } });
    expect(replay(all(bob)).checkpointStatement(pub(bob))).toMatchObject({ seq: 2, pending: 0n, pendingReceives: [] });
  });
});

describe('dates and kept links', () => {
  const YEAR = 365 * 24 * 3600_000;
  it('keptSeq/keptPrev walk the permanent checkpoints: the first of each period, from any holder\'s replay', () => {
    const c = open(Date.now() - 4 * YEAR);
    const st = () => checkpointFromHex(head(c).checkpoint).statement;
    const cp = (dt: number) => { append(c, { type: 'update', updates: { n: String(dt) } }); return checkpoint(c, replay(all(c)), { dt }); };
    const first = cp(1000);
    expect([st().keptSeq, st().keptPrev]).toEqual([0, c.blocks[0]!.hash]);
    cp(1000);                                        // same period: droppable
    expect([st().keptSeq, st().keptPrev]).toEqual([1, first.hash]);
    const second = cp(YEAR);
    expect([st().keptSeq, st().keptPrev]).toEqual([1, first.hash]);
    cp(YEAR);
    expect([st().keptSeq, st().keptPrev]).toEqual([2, second.hash]);
    replay(all(c));
  });

  it('a cosigner lists a receive whose source is dated past its own clock: that checkpoint would convict it', () => {
    const alice = open(), bob = open();
    append(alice, { type: 'send', recipient: pub(bob), amount: 100n, balance: MINT - 100n }, 40 * 24 * 3600_000);
    receive(bob, head(alice));
    const v = replay(all(alice, bob));
    expect(v.checkpointStatement(pub(bob), 1, undefined, head(bob).timestamp)).toMatchObject({ pending: 100n, pendingReceives: [1] });
    expect(v.checkpointStatement(pub(bob), 1, undefined, head(alice).timestamp)).toMatchObject({ pending: 0n, pendingReceives: [] });
  });
});

describe('replay order', () => {
  it('payments, forgeries, NFTs, a cut, and checkpoints on three chains: 60 shuffles agree', () => {
    const luci = open(), home = sub(luci), bob = open(), eve = open();
    const t = mint(luci).tokenId!;
    receive(home, send(luci, home, 1000n));
    const early = send(home, bob, 300n);
    receive(bob, early);
    forgedReceive(eve, 900n);
    receive(eve, send(bob, eve, 50n));
    nftReceive(bob, t, nftSend(luci, bob, t).hash);
    const now = replay(all(luci, home, bob, eve));
    checkpoint(bob, now);
    checkpoint(eve, now);
    receive(bob, send(eve, bob, MINT + 500n));       // spends the forgery: unbacked, so never released
    receive(eve, send(home, eve, 200n));
    revoke(luci, home, early);
    nftReceive(eve, t, nftSend(bob, eve, t).hash);
    checkpoint(eve, replay(all(luci, home, bob, eve)));
    const blocks = all(luci, home, bob, eve);
    const snap = (l: EngineLedger) => [[luci, home, bob, eve].map(c => credit(l, c)), l.getNftOwner(t),
      [luci, bob, eve].map(c => l.checkpointStatement(pub(c)))];
    const want = snap(replay(blocks));
    expect(want[1]).toBe(pub(eve));
    for (let i = 1; i <= 60; i++) expect(snap(replay(shuffled(blocks, i)))).toEqual(want);
  }, 120_000);
});

function checkpointSigner() {
  // One designated key is not enough and a stranger's adds nothing; sign with a stranger alone.
  expect(checkpointPolicyFrom(testIdentityPolicy('testnet')).k).toBe(2);
  return open().keys;
}
