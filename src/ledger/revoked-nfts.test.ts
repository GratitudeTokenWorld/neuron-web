import { describe, it, expect } from 'vitest';
import { buildPacketFromChain, verifyPacket } from '../engine/core/counterparty-proof.js';
import { testIdentityPolicy } from '../engine/core/test-identity.js';
import type { Block } from '../engine/core/block.js';
import type { EngineLedger } from './engine-ledger.js';
import { testLedger } from './test-ledger.js';
import {
  all, burn, checkpoint, head, mint, nftReceive, nftSend, open, permutations, pub, revoke, shuffled, sub, type Chain,
} from './test-chains.js';

/**
 * A lost device's NFTs (DECISIONS 2026-12-24): what it does past its cut moves
 * nothing, and its main collects each token it held there with an nft-receive
 * whose source is the sub-revoke. One token must never have two owners, and
 * nobody but the device's own main may collect.
 */
const replay = (blocks: Block[]): EngineLedger => {
  const l = testLedger();
  expect(l.replayPersisted(blocks).failed).toBe(0);
  return l;
};
/** Chain by chain exactly as given: replayPersisted sorts by account id, so it cannot put a device last. */
const feed = (...chains: Chain[]): EngineLedger => {
  const l = testLedger();
  for (const b of all(...chains)) expect(l.addBlock(b).success).toBe(true);
  return l;
};
const view = (l: EngineLedger, tokens: string[], ...who: Chain[]) => ({
  owners: tokens.map(t => l.getNftOwner(t)), burned: tokens.map(t => l.isNftBurned(t)),
  owns: who.map(c => l.getNftsOwnedBy(pub(c)).map(n => n.tokenId).sort()),
  pending: who.map(c => l.getPendingNftsForAccount(pub(c)).length),
  offered: who.map(c => l.getUnclaimedNftsForAccount(pub(c)).map(u => u.tokenId).sort()),
});

/** luci's device mints `sold` (honestly sent to bob), `kept` and `burnt`, and holds `gift` from luci; then it is lost. */
function lost() {
  const luci = open(), home = sub(luci), bob = open(), carol = open();
  const [sold, kept, burnt] = ['sold', 'kept', 'burnt'].map(c => mint(home, c).tokenId!) as [string, string, string];
  const gift = mint(luci, 'gift').tokenId!;
  nftReceive(home, gift, nftSend(luci, home, gift).hash);
  nftReceive(bob, sold, nftSend(home, bob, sold).hash);
  return { luci, home, bob, carol, sold, kept, burnt, gift, cut: head(home) };
}

describe('past the cut a device moves nothing, and its main collects', () => {
  it('sold on, passed on and burned by a thief: the main ends with every token the device held, in every replay order', () => {
    const { luci, home, bob, carol, sold, kept, burnt, gift, cut } = lost();
    const dave = open();
    const stolen = nftSend(home, carol, kept);
    nftReceive(carol, kept, stolen.hash);
    nftReceive(dave, kept, nftSend(carol, dave, kept).hash);
    burn(home, burnt);
    nftSend(home, carol, gift);
    const r = revoke(luci, home, cut);
    for (const t of [kept, burnt, gift]) nftReceive(luci, t, r.hash);
    nftReceive(bob, burnt, nftSend(luci, bob, burnt).hash);      // a collected token moves on like any other
    const blocks = all(luci, home, bob, carol, dave), tokens = [sold, kept, burnt, gift], who = [luci, home, bob, carol, dave];
    const want = {
      owners: [pub(bob), pub(luci), pub(bob), pub(luci)], burned: [false, false, false, false],
      owns: [[kept, gift].sort(), [], [sold, burnt].sort(), [], []], pending: [0, 0, 0, 0, 1], offered: [[], [], [], [], []],   // dave waits for ever: carol had nothing to pass on
    };
    permutations([luci, home, bob, carol]).forEach((p, i) => expect(view(feed(...(i % 2 ? [dave, ...p] : [...p, dave])), tokens, ...who)).toEqual(want));
    for (let i = 0; i < 6; i++) expect(view(replay(shuffled(blocks, i + 5)), tokens, ...who)).toEqual(want);
  });

  it('a revoke that arrives after the theft was believed takes it back, a burn included', () => {
    const { luci, home, carol, kept, burnt, gift, cut } = lost();
    nftReceive(carol, kept, nftSend(home, carol, kept).hash);
    burn(home, burnt);
    const l = replay(all(luci, home, carol));
    expect(l.getNftOwner(kept)).toBe(pub(carol));
    expect(l.isNftBurned(burnt)).toBe(true);
    const r = revoke(luci, home, cut);
    expect(l.addBlock(r).success).toBe(true);
    expect(l.isNftBurned(burnt)).toBe(false);
    expect(l.getNftsOwnedBy(pub(carol))).toEqual([]);
    expect(l.getUnclaimedNftsForAccount(pub(luci)).map(u => u.tokenId).sort()).toEqual([kept, burnt, gift].sort());
    expect(l.addBlock(nftReceive(luci, kept, r.hash)).success).toBe(true);
    expect(l.getNftOwner(kept)).toBe(pub(luci));
    expect(l.getNftsOwnedBy(pub(home)).map(n => n.tokenId).sort()).toEqual([burnt, gift].sort());
  });

  it('a transfer taken on a proof before the device\'s chain arrived falls with the cut too', () => {
    const { luci, home, carol, kept, cut } = lost();
    const stolen = nftSend(home, carol, kept);
    nftReceive(carol, kept, stolen.hash);
    const r = revoke(luci, home, cut);
    nftReceive(luci, kept, r.hash);
    for (const rest of permutations([luci, home, carol])) {
      const l = testLedger();
      expect(l.restoreVerifiedBlock(stolen)).toBe(true);
      expect(l.replayPersisted(all(...rest)).failed).toBe(0);
      expect(l.getNftOwner(kept), rest.map(c => pub(c).slice(0, 4)).join()).toBe(pub(luci));
      expect(l.getNftsOwnedBy(pub(carol))).toEqual([]);
    }
  });
});

describe('who may collect, and what', () => {
  it('not what the device had already passed on, not a token twice, not one it never held', () => {
    const { luci, home, bob, sold, kept, cut } = lost();
    const r = revoke(luci, home, cut);
    nftReceive(luci, sold, r.hash);
    nftReceive(luci, 'ef'.repeat(32), r.hash);
    nftReceive(luci, kept, r.hash);
    nftReceive(bob, kept, nftSend(luci, bob, kept).hash);
    nftReceive(luci, kept, r.hash);                              // again, after giving it away
    for (const p of permutations([luci, home, bob])) {
      const l = feed(...p);
      expect(l.getNftOwner(sold)).toBe(pub(bob));
      expect(l.getNftOwner(kept)).toBe(pub(bob));
      expect(l.getPendingNftsForAccount(pub(luci))).toHaveLength(3);
    }
  });

  it('a stranger revoking somebody\'s device collects nothing, nor does anyone naming the real revoke', () => {
    const { luci, home, kept, cut } = lost();
    const mal = open();
    nftReceive(mal, kept, revoke(mal, home, cut).hash);
    expect(replay(all(luci, home, mal)).getNftOwner(kept)).toBe(pub(home));
    const r = revoke(luci, home, cut);
    nftReceive(mal, kept, r.hash);
    for (const p of permutations([luci, home, mal])) {
      const l = feed(...p);
      expect(l.getNftsOwnedBy(pub(mal))).toEqual([]);
      expect(l.getNftOwner(kept)).toBe(pub(home));               // still the device's, until luci collects
    }
  });

  it('nothing is offered or collected before the device\'s chain is held through the cut', () => {
    const { luci, home, bob, sold, cut } = lost();
    const r = revoke(luci, home, cut);
    nftReceive(luci, sold, r.hash);
    const l = replay(all(luci));
    for (const b of home.blocks.slice(0, 2)) expect(l.addBlock(b).success).toBe(true);   // sold is minted; its sale is not here yet
    expect(l.getNftsOwnedBy(pub(luci))).toEqual([]);
    expect(l.getUnclaimedNftsForAccount(pub(luci))).toEqual([]);
    for (const b of [...home.blocks.slice(2), ...bob.blocks]) expect(l.addBlock(b).success).toBe(true);
    expect(l.getNftOwner(sold)).toBe(pub(bob));
  });

  it('knowing the cut block from a proof is not holding the chain up to it', () => {
    const { luci, home, bob, sold, kept } = lost();
    const last = nftSend(home, bob, kept);
    nftReceive(luci, sold, revoke(luci, home, last).hash);
    const l = feed(luci);
    expect(l.restoreVerifiedBlock(last)).toBe(true);
    for (const b of home.blocks.slice(0, 2)) expect(l.addBlock(b).success).toBe(true);
    expect(l.getNftsOwnedBy(pub(luci))).toEqual([]);
    for (const b of [...home.blocks.slice(2), ...bob.blocks]) expect(l.addBlock(b).success).toBe(true);
    expect(l.getNftOwner(sold)).toBe(pub(bob));
  });

  it('a second device\'s late revoke re-derives custody without releasing what the first had passed on', () => {
    const { luci, home, bob, sold, cut } = lost();
    nftReceive(luci, sold, revoke(luci, home, cut).hash);
    const phone = sub(luci, 'phone'), was = head(phone);
    mint(phone, 'later');
    const l = feed(luci, home, bob, phone);
    expect(l.getNftOwner(sold)).toBe(pub(bob));
    expect(l.addBlock(revoke(luci, phone, was)).success).toBe(true);
    expect(l.getNftOwner(sold)).toBe(pub(bob));
    expect(l.getNftsOwnedBy(pub(luci))).toEqual([]);
  });
});

describe('the author path', () => {
  it('the main collects each token once, sends it on after a checkpoint, and the revoked device is refused', async () => {
    const { luci, home, bob, kept, burnt, gift, cut } = lost();
    revoke(luci, home, cut);
    const l = replay(all(luci, home, bob));
    expect((await l.createTransferNft(pub(home), kept, pub(home), home.keys)).error).toMatch(/revoked/);
    expect((await l.createBurnNft(pub(home), kept, home.keys)).error).toMatch(/revoked/);
    const left = l.getUnclaimedNftsForAccount(pub(luci));
    expect(left.map(u => u.tokenId).sort()).toEqual([kept, burnt, gift].sort());
    for (const u of left) {
      const { block } = await l.createReceiveNft(pub(luci), u.nftSendHash, luci.keys, u.tokenId);
      luci.blocks.push(block!); luci.acc.append(block!);
      expect((await l.createReceiveNft(pub(luci), u.nftSendHash, luci.keys, u.tokenId)).error).toMatch(/already claimed/);
    }
    expect(l.getUnclaimedNftsForAccount(pub(luci))).toEqual([]);
    expect(l.addBlock(checkpoint(luci, l)).success).toBe(true);
    const s = nftSend(luci, bob, kept);
    const packet = buildPacketFromChain(luci.blocks, s.hash, 0)!;
    expect(verifyPacket(packet, pub(bob), testIdentityPolicy('testnet'))).toMatchObject({ ok: true });
    expect(replay(shuffled(all(luci, home, bob), 9)).getNftOwner(gift)).toBe(pub(luci));
  });
});
