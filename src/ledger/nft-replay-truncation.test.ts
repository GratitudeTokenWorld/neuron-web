import { describe, it, expect } from 'vitest';

import { EngineLedger, type SignerKeys } from './engine-ledger.js';
import { MINT } from './engine/types.js';
import { generateKeyPair } from '../engine/core/keys.js';
import { createAttestation } from '../engine/core/attestation.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createBlock, type Block } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';

/**
 * Start-up replay must never truncate an honest chain (CLAUDE.md → "never refuse
 * honest jitter mid-chain").
 *
 * The defect: alice → bob → alice, then alice burns (or re-sends). A node holds
 * bob's persisted chain up to his nft-receive, but bob's RETURN nft-send only as
 * a proof-claimed verified block. Replaying bob first makes bob the owner;
 * alice's mint and her final receive leave TWO holders, and the two-holder rule
 * keeps the incumbent (bob). Alice's nft-burn is then "not the owner" and her
 * chain is cut there — before bob's send is ever re-seated.
 */

const attester = generateKeyPair();

async function openAcct(ledger: EngineLedger, keys: SignerKeys, username: string, nullifier: string): Promise<Block> {
  const c = deriveCommitment(nullifier, keys.pub);
  const open = await ledger.openAccount(keys.pub, keys, { nullifier, attestations: [createAttestation('personhood', c, attester)] });
  ledger.registerAccount({ username, pub: keys.pub });
  return open;
}

/** alice mints, sends to bob, bob sends back, alice receives, then `finish` runs on alice. */
async function roundTrip(finish: 'burn' | 'send') {
  const source = new EngineLedger('testnet');
  const alice = generateKeyPair();
  const bob = generateKeyPair();
  const carol = generateKeyPair();
  await openAcct(source, alice, 'alice', 'human-alice');
  await openAcct(source, bob, 'bob', 'human-bob');
  await openAcct(source, carol, 'carol', 'human-carol');
  const tokenId = (await source.createMintNft(alice.pub, 'cid-art', {}, alice)).tokenId!;
  const out = (await source.createTransferNft(alice.pub, tokenId, bob.pub, alice)).block!;
  await source.createReceiveNft(bob.pub, out.hash, bob);
  const back = (await source.createTransferNft(bob.pub, tokenId, alice.pub, bob)).block!;
  await source.createReceiveNft(alice.pub, back.hash, alice);
  const last = finish === 'burn'
    ? (await source.createBurnNft(alice.pub, tokenId, alice)).block!
    : (await source.createTransferNft(alice.pub, tokenId, carol.pub, alice)).block!;
  expect(last).toBeDefined();
  // Something after the NFT op, so a cut shows up as a lost tail too.
  await source.createMintNft(alice.pub, 'cid-later', {}, alice);

  const aliceChain = [...source.getAccountChain(alice.pub)];
  const bobPersisted = source.getAccountChain(bob.pub).filter(b => b.hash !== back.hash);
  const carolChain = [...source.getAccountChain(carol.pub)];
  return { source, alice, bob, carol, tokenId, back, last, aliceChain, bobPersisted, carolChain };
}

describe('NFT start-up replay never truncates an honest chain', () => {
  for (const finish of ['burn', 'send'] as const) {
    it(`round trip then nft-${finish}: bob's chain, alice's chain, bob's return send last`, async () => {
      const t = await roundTrip(finish);
      const replay = new EngineLedger('testnet');
      // The order that cut the chain: bob's persisted chain, then alice's whole
      // chain, with bob's proof-claimed return send only at the end.
      replay.replayPersisted([...t.carolChain, ...t.bobPersisted, ...t.aliceChain, t.back]);

      expect(replay.getAccountChain(t.alice.pub)).toHaveLength(t.aliceChain.length);
      expect(replay.getAccountHead(t.alice.pub)?.hash).toBe(t.aliceChain[t.aliceChain.length - 1]!.hash);
      if (finish === 'burn') {
        expect(replay.isNftBurned(t.tokenId)).toBe(true);
        expect(replay.getNftOwner(t.tokenId)).toBeUndefined();
      } else {
        // carol has not claimed: no holder, but the transfer is claimable by her.
        expect(replay.getNftsOwnedBy(t.alice.pub).map(n => n.tokenId)).not.toContain(t.tokenId);
        expect(replay.getNftsOwnedBy(t.bob.pub)).toHaveLength(0);
        expect(replay.getUnclaimedNftsForAccount(t.carol.pub).map(u => u.nftSendHash)).toEqual([t.last.hash]);
      }
    });
  }

  it('also holds when bob\'s return send sits behind a gap in his persisted chain', async () => {
    // A node holding bob's chain only up to the receive, with later bob blocks
    // missing: the return send cannot link, so only a restore can seat it.
    // bob mints something between his receive and his return send, and the
    // node never got that block.
    const bobSigner = generateKeyPair();
    const source = new EngineLedger('testnet');
    const alice = generateKeyPair();
    await openAcct(source, alice, 'alice', 'human-alice');
    await openAcct(source, bobSigner, 'bob', 'human-bob');
    const tokenId = (await source.createMintNft(alice.pub, 'cid-art', {}, alice)).tokenId!;
    const out = (await source.createTransferNft(alice.pub, tokenId, bobSigner.pub, alice)).block!;
    await source.createReceiveNft(bobSigner.pub, out.hash, bobSigner);
    const gap = (await source.createMintNft(bobSigner.pub, 'cid-bob', {}, bobSigner)).block!;
    const back = (await source.createTransferNft(bobSigner.pub, tokenId, alice.pub, bobSigner)).block!;
    await source.createReceiveNft(alice.pub, back.hash, alice);
    await source.createBurnNft(alice.pub, tokenId, alice);
    const aliceChain = [...source.getAccountChain(alice.pub)];
    const bobHeld = source.getAccountChain(bobSigner.pub).filter(b => b.hash !== back.hash && b.hash !== gap.hash);

    const replay = new EngineLedger('testnet');
    replay.replayPersisted([...bobHeld, ...aliceChain, back]);
    expect(replay.getAccountChain(alice.pub)).toHaveLength(aliceChain.length);
    expect(replay.isNftBurned(tokenId)).toBe(true);
    expect(replay.getAccountChain(bobSigner.pub)).toHaveLength(bobHeld.length);  // the gap is not invented
  });

  it('the live path still refuses a genuinely non-owning nft-send', async () => {
    // bob received and sent back; a second bob send of the same token (a
    // validly-signed double-spend attempt on his own chain) must be refused.
    const t = await roundTrip('burn');
    const ledger = new EngineLedger('testnet');
    ledger.replayPersisted([...t.carolChain, ...t.bobPersisted, t.back, ...t.aliceChain]);
    ledger.registerAccount({ username: 'carol', pub: t.carol.pub });
    const bobHead = ledger.getAccountHead(t.bob.pub)!;
    expect(bobHead.hash).toBe(t.back.hash);
    // bob no longer holds it → the local create refuses.
    expect((await ledger.createTransferNft(t.bob.pub, t.tokenId, t.carol.pub, t.bob)).error).toBe('You do not own this NFT');

    // The ambiguity the two-holder rule exists for, on the LIVE path: alice
    // sent the token to bob (who claimed it), then appends an nft-receive whose
    // source we do not hold (applied optimistically → alice "holds" too) and
    // tries to send it on. Her own custody says she holds it; ownership must
    // still refuse — so the replay fix may not validate against own custody.
    {
      const src = new EngineLedger('testnet');
      const alice = generateKeyPair();
      const bob = generateKeyPair();
      await openAcct(src, alice, 'alice', 'human-alice');
      await openAcct(src, bob, 'bob', 'human-bob');
      const tok = (await src.createMintNft(alice.pub, 'cid', {}, alice)).tokenId!;
      const out = (await src.createTransferNft(alice.pub, tok, bob.pub, alice)).block!;
      await src.createReceiveNft(bob.pub, out.hash, bob);
      const node = new EngineLedger('testnet');
      node.replayPersisted([...src.getAccountChain(alice.pub), ...src.getAccountChain(bob.pub)]);
      expect(node.getNftOwner(tok)).toBe(bob.pub);
      const aChain = node.getAccountChain(alice.pub);
      const fakeRecv = signNext(aChain, alice, { type: 'nft-receive', tokenId: tok, sourceHash: 'ab'.repeat(32) });
      expect(node.addBlock(fakeRecv).success).toBe(true);           // optimistic: source not held
      const resend = signNext(node.getAccountChain(alice.pub), alice, { type: 'nft-send', tokenId: tok, recipient: bob.pub });
      expect(node.addBlock(resend).error).toBe('nft-send: not the owner');
      expect(node.getNftOwner(tok)).toBe(bob.pub);
    }

    // A never-owner forging an nft-send on the live addBlock path is refused too.
    const live = new EngineLedger('testnet');
    const mallory = generateKeyPair();
    const victim = generateKeyPair();
    await openAcct(live, victim, 'victim', 'human-victim');
    await openAcct(live, mallory, 'mallory', 'human-mallory');
    const { tokenId } = await live.createMintNft(victim.pub, 'cid', {}, victim);
    const forged = forgeNftSend(live.getAccountChain(mallory.pub), mallory, tokenId!, victim.pub);
    expect(live.addBlock(forged).error).toBe('nft-send: not the owner');
    expect(live.getNftOwner(tokenId!)).toBe(victim.pub);
  });

  it('replayPersisted still re-seats proof-claimed foreign blocks (no chain held)', async () => {
    const source = new EngineLedger('testnet');
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    await openAcct(source, alice, 'alice', 'human-alice');
    await openAcct(source, bob, 'bob', 'human-bob');
    const mint = (await source.createMintNft(alice.pub, 'cid-art', {}, alice)).block!;
    const out = (await source.createTransferNft(alice.pub, mint.tokenId!, bob.pub, alice)).block!;
    await source.createReceiveNft(bob.pub, out.hash, bob);

    const reloaded = new EngineLedger('testnet');
    const r = reloaded.replayPersisted([mint, out, ...source.getAccountChain(bob.pub)]);
    expect(r.restored).toBe(2);
    expect(reloaded.getNftsOwnedBy(bob.pub).map(n => n.tokenId)).toEqual([mint.tokenId]);
    expect(reloaded.getUnclaimedNftsForAccount(bob.pub)).toHaveLength(0);
  });
});

describe('restoreVerifiedBlock refuses what registerVerifiedSend refuses', () => {
  it('does not re-offer a send or nft-send from a frozen sender', async () => {
    const source = new EngineLedger('testnet');
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    await openAcct(source, alice, 'alice', 'human-alice');
    await openAcct(source, bob, 'bob', 'human-bob');
    const head = source.getAccountHead(alice.pub)!;
    const pay = (await source.createSend(alice.pub, bob.pub, 10, alice)).block!;
    const tokenId = (await source.createMintNft(alice.pub, 'cid', {}, alice)).tokenId!;
    const nsend = (await source.createTransferNft(alice.pub, tokenId, bob.pub, alice)).block!;

    // A fork of alice's chain at the same height as `pay` → evidence.
    const sibling = signNext(source.getAccountChain(alice.pub).slice(0, head.index + 1), alice,
      { type: 'send', amount: 20n, recipient: bob.pub, balance: head.balance - 20n });
    expect(sibling.index).toBe(pay.index);

    const node = new EngineLedger('testnet');
    expect(node.applyEvidenceFromBlocks(pay, sibling)).toBe(true);
    expect(node.restoreVerifiedBlock(pay)).toBe(false);
    expect(node.restoreVerifiedBlock(nsend)).toBe(false);
    expect(node.getUnclaimedForAccount(bob.pub)).toHaveLength(0);
    expect(node.getUnclaimedNftsForAccount(bob.pub)).toHaveLength(0);
  });

  it('does not re-offer an nft-send of a burned token', async () => {
    const source = new EngineLedger('testnet');
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    await openAcct(source, alice, 'alice', 'human-alice');
    await openAcct(source, bob, 'bob', 'human-bob');
    const tokenId = (await source.createMintNft(alice.pub, 'cid', {}, alice)).tokenId!;
    const out = (await source.createTransferNft(alice.pub, tokenId, bob.pub, alice)).block!;
    await source.createReceiveNft(bob.pub, out.hash, bob);
    await source.createBurnNft(bob.pub, tokenId, bob);

    const node = new EngineLedger('testnet');
    for (const b of source.getAccountChain(bob.pub)) node.addBlock(b);
    expect(node.isNftBurned(tokenId)).toBe(true);
    expect(node.restoreVerifiedBlock(out)).toBe(false);
    expect(node.getUnclaimedNftsForAccount(bob.pub)).toHaveLength(0);
  });
});

/**
 * A burn replayed before its mint. Replay order is accountId-then-index, so a
 * burner that sorts before the minter applies its optimistic nft-receive and
 * its nft-burn first; the minter's genuine nft-mint then met "tokenId already
 * exists" and its chain was cut there, dropping a later mint with it.
 */
describe('a burn replayed before its mint does not cut the minter\'s chain', () => {
  async function mintBurnRemint() {
    const source = new EngineLedger('testnet');
    const x = generateKeyPair();   // minter
    const y = generateKeyPair();   // receives T and burns it, then receives T4
    await openAcct(source, x, 'x', 'human-x');
    await openAcct(source, y, 'y', 'human-y');
    const t = (await source.createMintNft(x.pub, 'cid-t', {}, x)).tokenId!;
    const sendT = (await source.createTransferNft(x.pub, t, y.pub, x)).block!;
    await source.createReceiveNft(y.pub, sendT.hash, y);
    await source.createBurnNft(y.pub, t, y);
    const t4 = (await source.createMintNft(x.pub, 'cid-t4', {}, x)).tokenId!;
    const sendT4 = (await source.createTransferNft(x.pub, t4, y.pub, x)).block!;
    await source.createReceiveNft(y.pub, sendT4.hash, y);
    return { x, y, t, t4, xChain: [...source.getAccountChain(x.pub)], yChain: [...source.getAccountChain(y.pub)] };
  }

  it('the burner sorts first: the minter replays whole and the later mint stays visible', async () => {
    const w = await mintBurnRemint();
    const replay = new EngineLedger('testnet');
    // What sortEngineBlocks yields when y's accountId sorts before x's.
    const r = replay.replayPersisted([...w.yChain, ...w.xChain]);
    expect(r.failed).toBe(0);
    expect(replay.getAccountChain(w.x.pub).map(b => b.hash)).toEqual(w.xChain.map(b => b.hash));
    expect(replay.getAccountChain(w.y.pub)).toHaveLength(w.yChain.length);
    expect(replay.isNftBurned(w.t)).toBe(true);
    expect(replay.getNftOwner(w.t)).toBeUndefined();          // the late mint does not resurrect it
    expect(replay.getNftsOwnedBy(w.y.pub).map(n => n.tokenId)).toEqual([w.t4]);
    expect(replay.getNftsOwnedBy(w.x.pub)).toHaveLength(0);
  });

  it('the live path still refuses a second mint of a burned token at another position', async () => {
    const w = await mintBurnRemint();
    const node = new EngineLedger('testnet');
    node.replayPersisted([...w.yChain, ...w.xChain]);
    // x re-uses T's id at its next index: not the id that position derives.
    const again = signNext(node.getAccountChain(w.x.pub), w.x, { type: 'nft-mint', tokenId: w.t, contentRef: 'cid-t' });
    expect(node.addBlock(again).error).toBe('nft tokenId already exists');
    // Nor may anyone mint over a burned id it does not derive, before the genuine mint is seen.
    const fresh = new EngineLedger('testnet');
    fresh.replayPersisted(w.yChain);                          // T burned, never minted here
    const z = generateKeyPair();
    await openAcct(fresh, z, 'z', 'human-z');
    const squat = signNext(fresh.getAccountChain(z.pub), z, { type: 'nft-mint', tokenId: w.t, contentRef: 'cid-t' });
    expect(fresh.addBlock(squat).error).toBe('nft tokenId already exists');
  });
});

describe('a stale block that is not a fork is neither kept nor re-seated', () => {
  /** m holds [open, s1]; y claims index 1 too, but off a previousHash that is not s1's. */
  async function staleWorld() {
    const source = new EngineLedger('testnet');
    const m = generateKeyPair();
    const bob = generateKeyPair();
    await openAcct(source, m, 'm', 'human-m');
    await openAcct(source, bob, 'bob', 'human-bob');
    const s1 = (await source.createSend(m.pub, bob.pub, 1, m)).block!;
    const open = source.getAccountChain(m.pub)[0]!;
    const y = signNext([open], m, {
      type: 'send', previousHash: 'ab'.repeat(32), recipient: bob.pub, amount: 1000n * MINT, balance: 0n,
    });
    expect(y.index).toBe(s1.index);
    return { m, bob, open, s1, y };
  }

  it('addBlock refuses it without retaining it (no evidence, so nothing to tally)', async () => {
    const w = await staleWorld();
    const node = new EngineLedger('testnet');
    node.replayPersisted([w.open, w.s1]);
    expect(node.addBlock(w.y).error).toBe('stale/conflicting');
    expect(node.isEquivocated(w.m.pub)).toBe(false);
    expect(node.allBlocks.has(w.y.hash)).toBe(false);
  });

  it('a persisted copy is not restored over the held chain it contradicts', async () => {
    const w = await staleWorld();
    const node = new EngineLedger('testnet');
    const r = node.replayPersisted([w.open, w.s1, w.y]);
    expect(r.restored).toBe(0);
    expect(node.getUnclaimedForAccount(w.bob.pub).map(u => u.sendBlockHash)).toEqual([w.s1.hash]);
    expect(node.restoreVerifiedBlock(w.y)).toBe(false);
  });

  it('a genuine fork sibling is still retained, and the account frozen', async () => {
    const w = await staleWorld();
    const node = new EngineLedger('testnet');
    node.replayPersisted([w.open, w.s1]);
    const fork = signNext([w.open], w.m, { type: 'send', recipient: w.bob.pub, amount: 2n, balance: w.open.balance - 2n });
    expect(node.addBlock(fork).error).toBe('stale/conflicting');
    expect(node.isEquivocated(w.m.pub)).toBe(true);
    expect(node.allBlocks.has(fork.hash)).toBe(true);
  });
});

/** Sign the next block of `chain` with `keys` — linked and valid, whatever its claim. */
function signNext(chain: readonly Block[], keys: SignerKeys, fields: Partial<Block> & { type: Block['type'] }): Block {
  const acc = new AccountAccumulator();
  for (const b of chain) acc.append(b.hash);
  const head = chain[chain.length - 1]!;
  return createBlock(
    { accountId: keys.pub, index: head.index + 1, previousHash: head.hash, shard: head.shard,
      timestamp: Date.now(), balance: head.balance, ...fields } as Parameters<typeof createBlock>[0],
    keys.priv, acc,
  );
}

function forgeNftSend(chain: readonly Block[], keys: SignerKeys, tokenId: string, recipient: string): Block {
  return signNext(chain, keys, { type: 'nft-send', tokenId, recipient });
}
