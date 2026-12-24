import { describe, it, expect } from 'vitest';
import { buildMintProofFromChain, buildPacketFromChain, verifyMintProof, verifyPacket } from '../engine/core/counterparty-proof.js';
import { testIdentityPolicy } from '../engine/core/test-identity.js';
import { proveDoubleSpend } from '../engine/consensus/fraud.js';
import type { EngineLedger } from './engine-ledger.js';
import { testLedger } from './test-ledger.js';
import {
  all, append, burn, checkpoint, copy, head, mint, nftReceive, nftSend, open, permutations, pub, shuffled, type Chain,
} from './test-chains.js';

/**
 * D24, attacked (DECISIONS 2026-12-24; closes S43): an nft-receive is custody
 * only once its nft-send is held and backed, proven, or covered by a cosigned
 * checkpoint. The attacker signs whatever blocks it likes; what it may never
 * get is a token, a burn, an offer to a third party, or a denial.
 */
const policy = testIdentityPolicy('testnet');
const replay = (blocks: ReturnType<typeof all>): EngineLedger => {
  const l = testLedger();
  expect(l.replayPersisted(blocks).failed).toBe(0);
  return l;
};
const view = (l: EngineLedger, tokenId: string, ...who: Chain[]) => ({
  owner: l.getNftOwner(tokenId), burned: l.isNftBurned(tokenId),
  owns: who.map(c => l.getNftsOwnedBy(pub(c)).length), pending: who.map(c => l.getPendingNftsForAccount(pub(c)).length),
  offered: who.map(c => l.getUnclaimedNftsForAccount(pub(c)).length),
});

describe('a forged nft-receive buys nothing, in any order', () => {
  it('sent on and burned on the strength of it: the owner keeps the token, nobody is offered it, nothing burns', () => {
    const owner = open(), thief = open(), burner = open(), dupe = open();
    const t = mint(owner).tokenId!;
    nftReceive(thief, t, 'ab'.repeat(32));
    nftSend(thief, dupe, t);
    nftReceive(burner, t, 'cd'.repeat(32));
    burn(burner, t);
    const want = { owner: pub(owner), burned: false, owns: [1, 0, 0, 0], pending: [0, 0, 0, 0], offered: [0, 0, 0, 0] };
    for (const p of permutations([owner, thief, burner, dupe])) {
      const l = testLedger();
      for (const b of all(...p)) expect(l.addBlock(b).success).toBe(true);   // joined, never refused: refusing truncates
      expect(view(l, t, owner, thief, burner, dupe)).toEqual(want);
    }
  });

  it('the thief\'s own client cannot move or burn it either, and is told why', async () => {
    const owner = open(), thief = open(), dupe = open();
    const t = mint(owner).tokenId!;
    nftReceive(thief, t, 'ab'.repeat(32));
    const l = replay(all(thief, owner, dupe));
    l.registerAccount({ pub: pub(dupe), username: 'dupe' });
    expect((await l.createTransferNft(pub(thief), t, 'dupe', thief.keys)).error).toMatch(/not shown yet/);
    expect((await l.createBurnNft(pub(thief), t, thief.keys)).error).toMatch(/not shown yet/);
    expect((await l.createBurnNft(pub(dupe), t, dupe.keys)).error).toBe('You do not own this NFT');
    expect(l.getPendingNftsForAccount(pub(thief))).toEqual([{ tokenId: t, receiveHash: head(thief).hash, sourceHash: 'ab'.repeat(32) }]);
  });

  it('a stranger\'s receive of a real transfer denies its recipient nothing, whichever arrives first', () => {
    const owner = open(), bob = open(), mal = open();
    const t = mint(owner).tokenId!;
    const s = nftSend(owner, bob, t);
    nftReceive(mal, t, s.hash);
    nftSend(mal, mal, t);
    nftReceive(bob, t, s.hash);
    for (const p of permutations([owner, bob, mal])) {
      expect(view(replay(all(...p)), t, owner, bob, mal)).toEqual({ owner: pub(bob), burned: false, owns: [0, 1, 0], pending: [0, 0, 0], offered: [0, 0, 0] });
    }
    // And before bob claims, it is still on offer to him.
    expect(view(replay(all(mal, owner, { ...bob, blocks: bob.blocks.slice(0, 1) })), t, bob).offered).toEqual([1]);
  });

  it('a transfer is received once per chain: after sending the token on, a second receive of the old transfer brings nothing back', () => {
    const owner = open(), bob = open(), carol = open();
    const t = mint(owner).tokenId!;
    const s = nftSend(owner, bob, t);
    nftReceive(bob, t, s.hash);
    nftReceive(carol, t, nftSend(bob, carol, t).hash);
    nftReceive(bob, t, s.hash);                      // again
    burn(bob, t);
    for (const p of permutations([owner, bob, carol])) {
      expect(view(replay(all(...p)), t, owner, bob, carol)).toEqual({ owner: pub(carol), burned: false, owns: [0, 0, 1], pending: [0, 0, 0], offered: [0, 0, 0] });
    }
  });

  it('a receive naming another token than its transfer carried is not custody of either', () => {
    const owner = open(), bob = open();
    const cheap = mint(owner, 'cheap').tokenId!, dear = mint(owner, 'dear').tokenId!;
    nftReceive(bob, dear, nftSend(owner, bob, cheap).hash);
    for (const p of permutations([owner, bob])) {
      const l = replay(all(...p));
      expect([l.getNftOwner(cheap), l.getNftOwner(dear)]).toEqual([undefined, pub(owner)]);
    }
  });
});

describe('replay order', () => {
  it('a token through five hops and home, then burned, with forgeries in between: every shuffle ends the same', () => {
    const [a, b, c, mal] = [open(), open(), open(), open()] as [Chain, Chain, Chain, Chain];
    const t = mint(a).tokenId!, kept = mint(a, 'kept').tokenId!;
    const hop = (from: Chain, to: Chain) => nftReceive(to, t, nftSend(from, to, t).hash);
    nftReceive(mal, t, nftSend(a, b, t).hash);
    nftReceive(b, t, head(a).hash);
    hop(b, c); hop(c, a); hop(a, c); hop(c, b);
    burn(b, t);
    burn(mal, t);
    nftReceive(mal, kept, 'ee'.repeat(32));
    nftReceive(c, kept, nftSend(a, c, kept).hash);
    const blocks = all(a, b, c, mal);
    const snap = (l: EngineLedger) => [view(l, t, a, b, c, mal), view(l, kept, a, b, c, mal)];
    const want = snap(replay(blocks));
    expect(want[0]).toMatchObject({ owner: undefined, burned: true, owns: [0, 0, 1, 0] });   // (c owns `kept`)
    expect(want[1]).toMatchObject({ owner: pub(c), pending: [0, 0, 0, 1] });
    for (let i = 1; i <= 60; i++) expect(snap(replay(shuffled(blocks, i)))).toEqual(want);
  }, 90_000);

  it('a frozen sender\'s transfer is never shown to a node that knew of the freeze first', () => {
    const owner = open(), bob = open();
    const t = mint(owner).tokenId!;
    const fork = copy(owner);
    nftReceive(bob, t, nftSend(owner, bob, t).hash);
    const l = testLedger();
    l.applyEvidence(proveDoubleSpend(head(owner), append(fork, { type: 'update', updates: { a: 'b' } }))!);
    l.replayPersisted(all(owner, bob));
    expect(view(l, t, bob)).toMatchObject({ owner: undefined, owns: [0], pending: [1] });
  });
});

describe('minting — only the position a token id derives from', () => {
  it('nobody can squat on an id before its minter, and a mint registered by proof does not cut the minter\'s chain', () => {
    const owner = open(), mal = open();
    const victim = copy(owner);
    const t = mint(owner, 'art').tokenId!;           // the id mal computes in advance
    append(mal, { type: 'nft-mint', tokenId: t, contentRef: 'art' });
    const l = testLedger();
    expect(l.addBlock(mal.blocks[0]!).success).toBe(true);
    expect(l.addBlock(head(mal)).error).toMatch(/not this block's own/);
    expect(buildMintProofFromChain(mal.blocks, t)).toBeNull();
    const real = buildMintProofFromChain(owner.blocks, t)!;
    expect(verifyMintProof(real, t, policy).ok).toBe(true);
    expect(verifyMintProof({ ...real, openBlock: mal.blocks[0]!, headBlock: head(mal), mintBlock: head(mal) }, t, policy).ok).toBe(false);
    expect(l.registerVerifiedMint(real, t).ok).toBe(true);
    expect(l.getNftOwner(t)).toBeUndefined();        // a mint record names no owner
    append(owner, { type: 'update', updates: { a: 'b' } });
    for (const b of owner.blocks) expect(l.addBlock(b).success).toBe(true);
    expect(l.getNftOwner(t)).toBe(pub(owner));
    expect(victim.blocks.length).toBe(1);
  });
});

describe('light (G2) claims prove the sender held the token (S47)', () => {
  const claim = (from: Chain, sendHash: string, to: Chain) => {
    const p = buildPacketFromChain(from.blocks, sendHash)!;
    return { p, r: verifyPacket(p, pub(to), policy) };
  };

  it('an attested human who never held it: every packet it can build is refused, checkpoint or not', () => {
    const owner = open(), eve = open(), bob = open();
    const t = mint(owner).tokenId!;
    const out = nftSend(eve, bob, t);                // the holder rule refuses this chain; a light claim never sees that
    expect(claim(eve, out.hash, bob).r.reason).toMatch(/custody of the token is unshown/);
    const eve2 = open();
    nftReceive(eve2, t, 'ab'.repeat(32));
    expect(claim(eve2, nftSend(eve2, bob, t).hash, bob).r.reason).toMatch(/custody/);
    // Checkpointed: the honest cosigners list the receive as pending, so the token is not in their root.
    const eve3 = open();
    nftReceive(eve3, t, 'ab'.repeat(32));
    checkpoint(eve3, replay(all(eve3, owner)));
    const { p, r } = claim(eve3, nftSend(eve3, bob, t).hash, bob);
    expect(p.custody).toBeUndefined();
    expect(r.reason).toMatch(/custody/);
    // Nor with a proof lifted from the true owner's checkpoint, or a made-up one.
    const o2 = copy(owner);
    checkpoint(o2, replay(all(owner)));
    const lifted = buildPacketFromChain((nftSend(o2, bob, t), o2.blocks), head(o2).hash)!.custody!;
    expect(lifted).toBeDefined();
    for (const custody of [lifted, { index: 0, proof: [] }, { index: -1, proof: [t] }, { index: 0, proof: 'x' as unknown as string[] }]) {
      expect(verifyPacket({ ...p, custody }, pub(bob), policy).ok).toBe(false);
    }
    const l = replay(all(bob));
    expect(l.registerVerifiedSend(p, pub(bob)).ok).toBe(false);
    expect(l.getUnclaimedNftsForAccount(pub(bob))).toEqual([]);
  });

  it('an honest holder: a mint proves itself; a received token needs one checkpoint, then any holder can prove it', () => {
    const owner = open(), bob = open(), carol = open();
    const t = mint(owner).tokenId!;
    mint(owner, 'other');
    const s1 = nftSend(owner, bob, t);
    expect(claim(owner, s1.hash, bob).r).toEqual({ ok: true });
    nftReceive(bob, t, s1.hash);
    const direct = copy(bob);
    expect(claim(direct, nftSend(direct, carol, t).hash, carol).r.reason).toMatch(/custody/);
    mint(bob, 'another');                            // a root over more than one token
    checkpoint(bob, replay(all(owner, bob)));
    const s2 = nftSend(bob, carol, t);
    const ok = claim(bob, s2.hash, carol);
    expect(ok.r).toEqual({ ok: true });
    expect(verifyPacket({ ...ok.p, custody: undefined }, pub(carol), policy).ok).toBe(false);
    // Sent twice after the checkpoint: the second send no longer holds it.
    const twice = nftSend(bob, carol, t);
    expect(claim(bob, twice.hash, carol).r.reason).toMatch(/custody/);
    // Carol claims on the packet alone, holding neither chain.
    const l = replay(all(carol));
    expect(l.registerVerifiedSend(ok.p, pub(carol)).ok).toBe(true);
    expect(l.getUnclaimedNftsForAccount(pub(carol))).toEqual([{ nftSendHash: s2.hash, tokenId: t, fromPub: pub(bob) }]);
  });

  it('a receive that got here before its proof waits, is released by it, and survives a reload', () => {
    const owner = open(), bob = open();
    const t = mint(owner).tokenId!;
    const s = nftSend(owner, bob, t);
    nftReceive(bob, t, s.hash);
    const l = replay(all(bob));
    expect(l.transferSettled(s.hash)).toBe(false);
    expect(view(l, t, bob)).toMatchObject({ owner: undefined, pending: [1] });
    expect(l.registerVerifiedSend(buildPacketFromChain(owner.blocks, s.hash)!, pub(bob)).ok).toBe(true);
    expect(l.getNftOwner(t)).toBe(pub(bob));
    expect(l.transferSettled(s.hash)).toBe(true);
    expect(l.registerVerifiedSend(buildPacketFromChain(owner.blocks, s.hash)!, pub(bob)).error).toBe('already claimed');
    for (const p of permutations([...bob.blocks, s])) expect(replay(p).getNftOwner(t)).toBe(pub(bob));
  });
});
