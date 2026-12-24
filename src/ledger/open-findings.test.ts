// S43 and S44 (ARCHITECTURE §13), found 2026-12-21 attacking the pruning prerequisites and closed 2026-12-24 by D24
// and D25: the attacks as first written, now failing. The fixes' own tests: nft-custody, checkpoint-baked and
// sub-cut (.test.ts, here and in relay/).
import { describe, it, expect } from 'vitest';

import { MINT } from './engine/types.js';
import { generateKeyPair, type KeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createOpenBlock, createBlock, type Block } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { attestAt, testIdentityPolicy, TEST_ATTESTERS } from '../engine/core/test-identity.js';
import { createSubOpenBlock } from '../engine/core/sub-accounts.js';
import { cosignSubCut, subCutToHex } from '../engine/core/sub-cut.js';
import { nftTokenId } from './engine/nft-state.js';
import { EngineLedger } from './engine-ledger.js';

const T0 = Date.now() - 30 * 24 * 3600_000;
const ledger = () => new EngineLedger('testnet', undefined, testIdentityPolicy('testnet'));
interface Chain { keys: KeyPair; acc: AccountAccumulator; blocks: Block[] }
function open(): Chain {
  const keys = generateKeyPair();
  const acc = new AccountAccumulator();
  const c = deriveCommitment(`nid-${keys.pub.slice(0, 10)}#0`, keys.pub);
  return { keys, acc, blocks: [createOpenBlock({ accountId: keys.pub, identityCommitment: c, attestations: attestAt(keys.pub, c, T0), timestamp: T0, balance: MINT }, keys.priv, acc)] };
}
function sub(main: Chain): Chain {
  const keys = generateKeyPair();
  const acc = new AccountAccumulator();
  return { keys, acc, blocks: [createSubOpenBlock({ network: 'testnet', child: keys, parent: main.keys, label: 'home', timestamp: T0 + 1000 }, acc)] };
}
const head = (c: Chain) => c.blocks[c.blocks.length - 1]!;
const pub = (c: Chain) => c.keys.pub;
function append(c: Chain, fields: Partial<Block> & { type: Block['type'] }): Block {
  const h = head(c);
  const b = createBlock({
    accountId: pub(c), index: h.index + 1, previousHash: h.hash, shard: h.shard, timestamp: h.timestamp + 1000, balance: h.balance, ...fields,
  } as Parameters<typeof createBlock>[0], c.keys.priv, c.acc);
  c.blocks.push(b);
  return b;
}
const send = (c: Chain, to: Chain, amount: bigint) => append(c, { type: 'send', recipient: pub(to), amount, balance: head(c).balance - amount });
const receive = (c: Chain, src: Block) => append(c, { type: 'receive', sourceHash: src.hash, amount: src.amount!, balance: head(c).balance + src.amount! });
const apply = (l: EngineLedger, ...chains: Chain[]) => chains.flatMap(c => c.blocks.map(b => l.addBlock(b).success));

describe('S43 — an nft-receive of an unheld source is applied as custody (the payment side of this was SCREENING §28)', () => {
  function minted() {
    const owner = open();
    const mint = append(owner, { type: 'nft-mint', tokenId: nftTokenId(pub(owner), 1, 'cid-s43'), contentRef: 'cid-s43' });
    return { owner, tokenId: mint.tokenId! };
  }

  it('control: with the owner\'s chain held first, the owner keeps the token whatever a forged nft-receive says', () => {
    const { owner, tokenId } = minted();
    const thief = open();
    append(thief, { type: 'nft-receive', tokenId, sourceHash: 'ab'.repeat(32) });
    const l = ledger();
    expect(apply(l, owner)).toEqual([true, true]);
    expect(l.getNftOwner(tokenId)).toBe(pub(owner));
    apply(l, thief);
    expect(l.getNftOwner(tokenId)).toBe(pub(owner));
  });

  // Goal: own a token nobody sent you, on every node that replays your chain before its owner's (replay is
  // accountId-sorted: grind a low key). Cost: one signature. The view then lets the thief send or BURN it.
  it('a forged nft-receive applied before the owner\'s chain does not take the token', () => {
    const { owner, tokenId } = minted();
    const thief = open();
    append(thief, { type: 'nft-receive', tokenId, sourceHash: 'ab'.repeat(32) });   // names a send that does not exist
    const l = ledger();
    apply(l, thief, owner);
    expect(l.getNftOwner(tokenId)).toBe(pub(owner));
  });

  // Goal: deny a transfer to its recipient. One signature naming the real nft-send, applied first.
  it('a stranger\'s nft-receive naming a real transfer does not refuse the recipient\'s own', () => {
    const { owner, tokenId } = minted();
    const bob = open(), mal = open();
    const s = append(owner, { type: 'nft-send', tokenId, recipient: pub(bob) });
    append(mal, { type: 'nft-receive', tokenId, sourceHash: s.hash });
    append(bob, { type: 'nft-receive', tokenId, sourceHash: s.hash });
    const l = ledger();
    apply(l, mal, bob, owner);
    expect(l.getAccountHead(pub(bob))?.index).toBe(1);
    expect(l.getNftOwner(tokenId)).toBe(pub(bob));
  });
});

describe('S44 — a sub-revoke may cut BELOW a payment the sub already made', () => {
  function paid() {
    const luci = open(), home = sub(luci), shop = open();
    const funded = receive(home, send(luci, home, 1000n));
    const payment = send(home, shop, 1000n);
    receive(shop, payment);
    return { luci, home, shop, funded, payment };
  }
  const revoke = (main: Chain, child: Chain, cut: Block, outcome?: string) =>
    append(main, { type: 'sub-revoke', ...(outcome ? { outcome } : {}), recipient: pub(child), sourceHash: cut.hash, cutIndex: cut.index, amount: cut.balance, balance: head(main).balance + cut.balance });

  it('control: the payment credits the shop, and a revoke cut AT the payment leaves it credited', () => {
    const { luci, home, shop, payment } = paid();
    const l = ledger();
    expect(l.replayPersisted([...luci.blocks, ...home.blocks, ...shop.blocks]).failed).toBe(0);
    expect(l.getPendingCredit(pub(shop))).toBe(0);
    const statement = { network: 'testnet', main: pub(luci), sub: pub(home), cutIndex: payment.index, cutHash: payment.hash };
    const at = head(luci).timestamp + 1000;
    const record = subCutToHex({ statement, cosigs: TEST_ATTESTERS.map(a => cosignSubCut(statement, a, at)) });
    expect(l.addBlock(revoke(luci, home, payment, record)).success).toBe(true);
    expect(l.getPendingCredit(pub(shop))).toBe(0);
    expect(l.getAccountBalance(pub(shop))).toBe(Number(MINT) + 1000);
  });

  // Goal: spend the same 1000 twice as one human. Pay from a sub-account, take the goods, then revoke the sub
  // with a cut BEFORE the payment: the sweep returns the 1000 to the main and the shop's credit goes back to
  // pending for good. Cost was nothing; a cut now needs k referees,
  // and none signs one under a payment it saw claimed (relay/sub-cuts.test.ts).
  it('a credit released from a sub-account\'s payment survives a later revoke that cuts before it', () => {
    const { luci, home, shop, funded } = paid();
    const l = ledger();
    expect(l.replayPersisted([...luci.blocks, ...home.blocks, ...shop.blocks]).failed).toBe(0);
    expect(l.getPendingCredit(pub(shop))).toBe(0);
    expect(l.addBlock(revoke(luci, home, funded)).error).toMatch(/^sub-revoke/);   // cut one block below the payment, sweeping 1000
    expect(l.getPendingCredit(pub(shop))).toBe(0);
  });
});
