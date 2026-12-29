import { describe, it, expect } from 'vitest';
import { generateKeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { VERIFICATION_MINT_AMOUNT } from '../core/dag-block.js';
import { EngineLedger, type OpenIdentity } from './engine-ledger.js';
import { testLedger } from './test-ledger.js';
import { attestAt, testIdentity } from '../engine/core/test-identity.js';


function identityFor(pub: string, human: string): OpenIdentity {
  const commitment = deriveCommitment(human, pub);
  return { nullifier: human, attestations: attestAt(pub, commitment) };
}

describe('knowsAccountBalance', () => {
  it('separates "holds nothing" from "we hold none of their chain"', async () => {
    // Both render as 0 from getAccountBalance, and under the scale invariant a
    // node holding no chain for a stranger is the NORMAL case — so a screen
    // that shows the number without asking this reports a balance it never
    // measured.
    const ledger = testLedger();
    const alice = generateKeyPair();
    const stranger = generateKeyPair();

    // Registered from a directory record, but no chain held: unknown, not zero.
    ledger.registerAccount({ username: 'stranger', pub: stranger.pub });
    expect(ledger.getAccountBalance(stranger.pub)).toBe(0);
    expect(ledger.knowsAccountBalance(stranger.pub)).toBe(false);

    // An account we hold: known.
    ledger.registerAccount({ username: 'alice', pub: alice.pub });
    await ledger.openAccount(alice.pub, alice, identityFor(alice.pub, 'human-knows-alice'));
    expect(ledger.knowsAccountBalance(alice.pub)).toBe(true);
    expect(ledger.getAccountBalance(alice.pub)).toBe(VERIFICATION_MINT_AMOUNT);

    // A frozen account is the third case and is deliberately KNOWN: its balance
    // is void, not unmeasured. Freezing is exercised in fraud-safety.test.ts.
  });

});

describe('EngineLedger (core flow on the new engine)', () => {
  it('opens accounts, deduplicates by human, and mints the genesis balance', async () => {
    const ledger = testLedger();
    const alice = generateKeyPair();
    ledger.registerAccount({ username: 'alice', pub: alice.pub });
    const open = await ledger.openAccount(alice.pub, alice, identityFor(alice.pub, 'human-alice'));

    expect(open.type).toBe('open');
    expect(ledger.getAccountBalance(alice.pub)).toBe(VERIFICATION_MINT_AMOUNT);
    expect(ledger.getAccountHead(alice.pub)!.shard).toBe(ledger.getShardOf(alice.pub));

    // same human, different key → rejected (one human, one account)
    const alice2 = generateKeyPair();
    await expect(ledger.openAccount(alice2.pub, alice2, identityFor(alice2.pub, 'human-alice'))).rejects.toThrow(/already used/);
  });

  it('sends and receives between accounts, tracking balances and unclaimed sends', async () => {
    const ledger = testLedger();
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    ledger.registerAccount({ username: 'alice', pub: alice.pub });
    ledger.registerAccount({ username: 'bob', pub: bob.pub });
    await ledger.openAccount(alice.pub, alice, identityFor(alice.pub, 'human-alice'));
    await ledger.openAccount(bob.pub, bob, identityFor(bob.pub, 'human-bob'));

    const send = await ledger.createSend(alice.pub, 'bob', 250_000, alice);
    expect(send.error).toBeUndefined();
    expect(ledger.getAccountBalance(alice.pub)).toBe(VERIFICATION_MINT_AMOUNT - 250_000);
    expect(ledger.getUnclaimedForAccount(bob.pub)).toHaveLength(1);

    const recv = await ledger.createReceive(bob.pub, send.block!.hash, bob);
    expect(recv.error).toBeUndefined();
    expect(ledger.getAccountBalance(bob.pub)).toBe(VERIFICATION_MINT_AMOUNT + 250_000);
    expect(ledger.getUnclaimedForAccount(bob.pub)).toHaveLength(0);
  });

  it('rejects an overspend', async () => {
    const ledger = testLedger();
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    ledger.registerAccount({ username: 'bob', pub: bob.pub });
    await ledger.openAccount(alice.pub, alice, identityFor(alice.pub, 'human-alice'));
    const r = await ledger.createSend(alice.pub, bob.pub, VERIFICATION_MINT_AMOUNT + 1, alice);
    expect(r.error).toMatch(/Insufficient/);
  });

  it('makes no block under another account\'s key, and the chain goes on as if nobody had asked (S78)', async () => {
    const l = testLedger(), peer = testLedger(), a = generateKeyPair(), b = generateKeyPair();
    for (const k of [a, b]) peer.addBlock(await l.openAccount(k.pub, k, testIdentity(k.pub, `nid-${k.pub}`)));
    l.registerAccount({ username: 'b', pub: b.pub });
    await expect(l.createSend(a.pub, 'b', 5, b)).rejects.toThrow('does not belong');
    await expect(l.createMintNft(a.pub, 'c', {}, { pub: a.pub, priv: b.priv })).rejects.toThrow('does not belong');
    expect(l.getAccountChain(a.pub)).toHaveLength(1);
    const good = await l.createSend(a.pub, 'b', 5, a);
    expect(peer.addBlock(good.block!)).toEqual({ success: true });   // the accumulator was not touched either
  });

  it('applies remote blocks from peers (open + send) and confirms them', async () => {
    // Source ledger builds a chain; a second ledger applies the same blocks as a peer would.
    const src = testLedger();
    const dst = testLedger();
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    const open = await src.openAccount(alice.pub, alice, identityFor(alice.pub, 'human-alice'));
    src.registerAccount({ username: 'bob', pub: bob.pub });
    const send = await src.createSend(alice.pub, bob.pub, 100_000, alice);

    expect(dst.addBlock(open).success).toBe(true);
    expect(dst.addBlock(send.block!).success).toBe(true);
    expect(dst.getAccountBalance(alice.pub)).toBe(VERIFICATION_MINT_AMOUNT - 100_000);
    expect(dst.getUnclaimedForAccount(bob.pub)).toHaveLength(1);
  });
});

describe('getRecentBlocks', () => {
  it('returns the NEWEST blocks first — "recent" lists used to show the oldest', async () => {
    const ledger = testLedger();
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    ledger.registerAccount({ username: 'alice', pub: alice.pub });
    ledger.registerAccount({ username: 'bob', pub: bob.pub });
    await ledger.openAccount(alice.pub, alice, identityFor(alice.pub, 'human-a'));
    await ledger.openAccount(bob.pub, bob, identityFor(bob.pub, 'human-b'));
    await new Promise((r) => setTimeout(r, 5));
    const send = await ledger.createSend(alice.pub, 'bob', 1_000, alice);
    const recent = ledger.getRecentBlocks(1);
    expect(recent).toHaveLength(1);
    expect(recent[0]!.hash).toBe(send.block!.hash);
    const all = ledger.getRecentBlocks();
    expect(all).toHaveLength(3);
    for (let i = 1; i < all.length; i++) expect(all[i - 1]!.timestamp).toBeGreaterThanOrEqual(all[i]!.timestamp);
  });
});
