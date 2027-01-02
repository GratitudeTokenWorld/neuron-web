import { describe, it, expect, vi } from 'vitest';

import { EngineLedger, CHALLENGE_WINDOW_MS, type SignerKeys } from './engine-ledger.js';
import { generateKeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createBlock, type Block } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { testLedger } from './test-ledger.js';
import { attestAt, keyOf } from '../engine/core/test-identity.js';
import { buildPacketFromChain } from '../engine/core/counterparty-proof.js';
import { all, copy, head, mint, nftSend, open as openChain, pub, send, type Chain } from './test-chains.js';
import { checkpointAt, worldLedger, DAY } from './test-world.js';

/**
 * Phase 2 (fraud-proof safety): a block-lattice "conflict" is an account
 * equivocating — signing two blocks at the same index/previousHash (a
 * double-spend). It must freeze the account on every node that sees the
 * self-verifying evidence, with no committee/vote.
 */


async function openAcct(ledger: EngineLedger, keys: SignerKeys, nullifier: string): Promise<Block> {
  const commitment = deriveCommitment(nullifier, keys.pub);
  return ledger.openAccount(keys.pub, keys, {
    nullifier,
    attestations: attestAt(keys.pub, commitment),
  });
}

/** Craft an index-1 send off the open block (NOT applied) — like engine fraud.test.ts. */
function craftSend(keys: SignerKeys, open: Block, recipient: string, amount: bigint, ts: number): Block {
  const acc = new AccountAccumulator();
  acc.append(open);
  return createBlock(
    { accountId: keys.pub, index: 1, type: 'send', previousHash: open.hash, shard: open.shard,
      timestamp: open.timestamp + ts, balance: 1_000_000_000n - amount, recipient: keyOf(recipient), amount },
    keys.priv,
    acc,
  );
}

describe('fraud-proof conflict safety', () => {
  it('freezes an equivocating account and rejects the conflicting blocks', async () => {
    const ledger = testLedger();
    const alice = generateKeyPair();
    const open = await openAcct(ledger, alice, 'human-alice');

    const s1 = craftSend(alice, open, 'bob', 100_000n, 1001);
    const s2 = craftSend(alice, open, 'carol', 200_000n, 1002); // same height, conflicting
    expect(s1.index).toBe(s2.index);
    expect(s1.hash).not.toBe(s2.hash);

    expect(ledger.addBlock(s1).success).toBe(true);
    expect(ledger.addBlock(s2).success).toBe(false); // conflict detected

    expect(ledger.isEquivocated(alice.pub)).toBe(true);
    expect(ledger.getBlockStatus(s1.hash)).toBe('rejected'); // frozen account
    expect(ledger.getAccountBalance(alice.pub)).toBe(0);     // balance void
  });

  it('does not freeze a normal, non-conflicting chain', async () => {
    const ledger = testLedger();
    const dave = generateKeyPair();
    await openAcct(ledger, dave, 'human-dave');
    const eve = generateKeyPair();
    ledger.registerAccount({ username: 'eve', pub: eve.pub });

    const s = (await ledger.createSend(dave.pub, eve.pub, 100, dave)).block!;
    expect(ledger.addBlock(s).success).toBe(true);
    expect(ledger.isEquivocated(dave.pub)).toBe(false);
    expect(ledger.getBlockStatus(s.hash)).toBe('confirmed');
  });

  it('holds a foreign block as pending within the challenge window, then confirms it', async () => {
    const ledger = testLedger();
    const alice = generateKeyPair();
    const open = await openAcct(ledger, alice, 'human-win');
    const s1 = craftSend(alice, open, 'bob', 100_000n, 1001);

    vi.useFakeTimers();
    try {
      ledger.addBlock(s1); // foreign apply → enters the challenge window
      expect(ledger.getBlockStatus(s1.hash)).toBe('pending');
      vi.advanceTimersByTime(CHALLENGE_WINDOW_MS + 1);
      expect(ledger.getBlockStatus(s1.hash)).toBe('confirmed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies verified network evidence, and rejects a non-conflict as evidence', async () => {
    const src = testLedger();
    const alice = generateKeyPair();
    const open = await openAcct(src, alice, 'human-alice2');
    const s1 = craftSend(alice, open, 'bob', 100_000n, 1001);
    const s2 = craftSend(alice, open, 'bob', 200_000n, 1002);

    // A node that never held the blocks freezes purely from the evidence.
    const fresh = testLedger();
    expect(fresh.applyEvidenceFromBlocks(s1, s2)).toBe(true);
    expect(fresh.isEquivocated(alice.pub)).toBe(true);

    // The same block twice is not a double-spend → not accepted as evidence.
    const fresh2 = testLedger();
    expect(fresh2.applyEvidenceFromBlocks(s1, s1)).toBe(false);
    expect(fresh2.isEquivocated(alice.pub)).toBe(false);
  });

  it('a transfer registered from a proof is in its challenge window for that long and no longer, asked about or not', () => {
    const ledger = testLedger(), payer = openChain(), me = openChain();
    const token = mint(payer), nft = nftSend(payer, me, token.tokenId!), pay = send(payer, me, 5n), later = send(payer, me, 6n);
    const prove = (hash: string) => ledger.registerVerifiedSend(buildPacketFromChain(payer.blocks, hash)!, pub(me)).ok;
    const open = (now?: number) => [nft, pay, later].map(b => ledger.inChallengeWindow(b.hash, now));
    vi.useFakeTimers();
    try {
      const t = Date.now();
      expect([prove(nft.hash), prove(pay.hash)]).toEqual([true, true]);
      expect(open()).toEqual([true, true, false]);
      vi.advanceTimersByTime(CHALLENGE_WINDOW_MS - 1);
      prove(pay.hash);                                   // proven again: the window does not start anew
      expect(open()).toEqual([true, true, false]);
      vi.advanceTimersByTime(1);
      prove(later.hash);                                 // takes out what is over
      vi.setSystemTime(t);                               // and a clock set back brings nothing back, nor holds `later`
      expect(open()).toEqual([false, false, false]);
    } finally { vi.useRealTimers(); }
  });
});

describe('a proven send beside the chain held here', () => {
  const packet = (c: Chain, hash = head(c).hash) => buildPacketFromChain(c.blocks, hash)!;
  const holding = (c: Chain) => { const l = testLedger(); for (const b of c.blocks) expect(l.addBlock(b).success).toBe(true); return l; };
  const offered = (l: EngineLedger, to: Chain) => [l.getUnclaimedForAccount(pub(to)).length, l.getUnclaimedNftsForAccount(pub(to)).length];

  /** Each payer shows us one branch and has signed another, which its packet carries: where the fork lies. */
  const forks: Record<string, (payer: Chain, me: Chain) => { held: Chain; shown: Chain; sibling: Block; pay: Block }> = {
    'in the payment\'s own place': (payer, me) => {
      const held = copy(payer); send(held, openChain(), 1n);
      const pay = send(payer, me, 7n);
      return { held, shown: payer, sibling: pay, pay };
    },
    'below the payment': (payer, me) => {
      const held = copy(payer); send(held, openChain(), 1n);
      const sibling = send(payer, openChain(), 2n);
      return { held, shown: payer, sibling, pay: send(payer, me, 7n) };
    },
    'in the place of an NFT\'s transfer': (payer, me) => {
      const token = mint(payer), held = copy(payer);
      nftSend(held, openChain(), token.tokenId!);
      const pay = nftSend(payer, me, token.tokenId!);
      return { held, shown: payer, sibling: pay, pay };
    },
    'past the payment, at the end of the packet\'s chain': (payer, me) => {
      const pay = send(payer, me, 7n), held = copy(payer);
      send(held, openChain(), 1n);
      return { held, shown: payer, sibling: send(payer, openChain(), 2n), pay };
    },
  };
  it.each(Object.keys(forks))('two signed blocks in one place, %s: refused and frozen, and again after a restart', (where) => {
    const payer = openChain(), me = openChain(), { held, shown, sibling, pay } = forks[where]!(payer, me);
    const l = holding(held);
    expect(l.registerVerifiedSend(packet(shown, pay.hash), pub(me))).toEqual({ ok: false, error: 'sender equivocated' });
    expect([l.isEquivocated(pub(payer)), offered(l, me)]).toEqual([true, [0, 0]]);
    expect(l.allBlocks.has(sibling.hash)).toBe(true);        // what the node writes down
    const again = testLedger();
    again.replayPersisted(l.allBlocks.values());
    expect([again.isEquivocated(pub(payer)), offered(again, me)]).toEqual([true, [0, 0]]);
  });

  it('an honest payer is never refused: held whole, held behind, held through the payment, or not at all', () => {
    const payer = openChain(), me = openChain();
    send(payer, openChain(), 1n); send(payer, openChain(), 2n);
    const pay = send(payer, me, 7n);
    send(payer, openChain(), 3n);
    for (let n = 0; n <= payer.blocks.length; n++) {
      const l = holding({ ...payer, blocks: payer.blocks.slice(0, n) });
      expect(l.registerVerifiedSend(packet(payer, pay.hash), pub(me))).toEqual({ ok: true });
      expect([l.isEquivocated(pub(payer)), offered(l, me)]).toEqual([false, [1, 0]]);
    }
  });

  it('a chain held from a checkpoint: what is not held below it says nothing, a second block past it does', () => {
    const payer = openChain(), me = openChain(), v = worldLedger(), t = head(payer).timestamp;
    const old = send(payer, me, 5n), before = packet(payer, old.hash);
    send(payer, openChain(), 1n);
    for (const b of all(payer)) v.addBlock(b);
    expect(v.addBlock(checkpointAt(payer, v, t + DAY)).success).toBe(true);
    const start = v.checkpointStart(pub(payer))!, held = copy(payer), next = send(held, openChain(), 1n);
    const l = worldLedger();
    expect(l.startFromCheckpoint(start)).toEqual({ success: true });
    expect(l.addBlock(next).success).toBe(true);
    expect(l.getAccountChain(pub(payer)).some(b => b.hash === old.hash)).toBe(false);
    expect(l.registerVerifiedSend(before, pub(me))).toEqual({ ok: true });
    expect(l.isEquivocated(pub(payer))).toBe(false);
    send(payer, me, 7n);
    expect(l.registerVerifiedSend(packet(payer), pub(me)).error).toBe('sender equivocated');
    expect(l.isEquivocated(pub(payer))).toBe(true);
  });

  it('a stranger freezes nobody: a packet with blocks the payer did not sign is refused, and the honest one is then still taken', () => {
    const payer = openChain(), me = openChain(), eve = openChain();
    send(payer, openChain(), 1n);
    const pay = send(payer, me, 7n), good = packet(payer), l = holding({ ...payer, blocks: payer.blocks.slice(0, 2) });
    // Eve signs, in the payer's name, a block for a place we hold, and another payment.
    const fork: Chain = { ...copy({ ...payer, blocks: payer.blocks.slice(0, 1) }), keys: { pub: pub(payer), priv: eve.keys.priv } };
    const forged = send(fork, me, 9n), resealed = { ...forged, signature: pay.signature };
    for (const p of [
      { ...good, history: [payer.blocks[0]!, forged] }, { ...good, sendBlock: forged }, { ...good, headBlock: forged }, { ...good, openBlock: forged },
      { ...good, openBlock: eve.blocks[0]! }, { ...good, sendBlock: resealed, headBlock: resealed }, packet(fork),
    ]) {
      expect(l.registerVerifiedSend(p, pub(me)).ok).toBe(false);
      expect([l.isEquivocated(pub(payer)), l.allBlocks.has(forged.hash), offered(l, me)]).toEqual([false, false, [0, 0]]);
    }
    expect(l.registerVerifiedSend(good, pub(me))).toEqual({ ok: true });
  });

  it('a fork whose second signature was spoilt on the way is refused, but is no proof: nobody is frozen on it', () => {
    const payer = openChain(), me = openChain(), held = copy(payer);
    send(held, openChain(), 1n);
    const sibling = send(payer, openChain(), 2n);
    send(payer, me, 7n);
    const p = packet(payer), l = holding(held);
    const spoilt = { ...p, history: p.history.map(b => b.hash === sibling.hash ? { ...b, signature: '00'.repeat(64) } : b) };
    expect(l.registerVerifiedSend(spoilt, pub(me))).toEqual({ ok: false, error: 'contradicts the chain held here' });
    expect([l.isEquivocated(pub(payer)), l.allBlocks.has(sibling.hash), offered(l, me)]).toEqual([false, false, [0, 0]]);
    expect(l.registerVerifiedSend(p, pub(me)).error).toBe('sender equivocated');
  });
});
