import { describe, it, expect, vi } from 'vitest';

import { EngineLedger, CHALLENGE_WINDOW_MS, type SignerKeys } from './engine-ledger.js';
import { generateKeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createBlock, type Block } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { testLedger } from './test-ledger.js';
import { attestAt, keyOf } from '../engine/core/test-identity.js';
import { buildPacketFromChain } from '../engine/core/counterparty-proof.js';
import { mint, nftSend, open as openChain, pub, send } from './test-chains.js';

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
