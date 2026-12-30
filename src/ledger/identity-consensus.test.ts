// Each `it.fails` asserts the SECURE behaviour of a known hole: green while the hole is open, reported as a failure by vitest the day it closes — then make it a plain `it`.
import { describe, it, expect } from 'vitest';

import type { EngineLedger } from './engine-ledger.js';
import { MINT } from './engine/types.js';
import { generateKeyPair, type KeyPair } from '../engine/core/keys.js';
import type { TypedAttestation } from '../engine/core/attestation.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createOpenBlock, createBlock, type Block } from '../engine/core/block.js';
import { BlockCodecError } from '../engine/core/block-codec.js';
import { checkOpenBlock } from '../engine/core/open-identity.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { verifyAccountHead } from '../engine/core/light-verify.js';
import { buildPacketFromChain } from '../engine/core/counterparty-proof.js';
import { attestAt, testIdentity, testIdentityPolicy } from '../engine/core/test-identity.js';
import { testLedger } from './test-ledger.js';
import { nftTokenId } from './engine/nft-state.js';

/**
 * The identity and money holes measured on 2026-12-19
 * (docs/research/2026-12-19/d0-d14.md §2.2, §2.3), ported from the scratch
 * probes (d0probe/probe.mts, g2.mts, verify-d0/bypass.mts) so they are
 * reproducible in the suite (PRINCIPLES.md → 5). The ledger trusts two test
 * attesters at k = 2, as node.ts trusts the baked pair. The identity holes were
 * closed by D0 (attestation v2 + one open rule in addBlock and light
 * verification); the money holes beside it by D15 (S29) and D16 (S30).
 */

type Net = 'testnet' | 'mainnet';
const trusted = testIdentityPolicy('testnet');
const ledger = (network: Net = 'testnet') => testLedger(network);

/** A signed open for `keys` carrying whatever identity fields it is given; honest attestations are issued now. */
function openFor(
  keys: KeyPair,
  fields: { commitment?: string; attestations?: TypedAttestation[]; timestamp?: number; balance?: bigint; network?: Net } = {},
  acc = new AccountAccumulator(),
): Block {
  const now = Date.now();
  const commitment = fields.commitment ?? deriveCommitment(`nid-${keys.pub.slice(0, 8)}#0`, keys.pub);
  return createOpenBlock({
    accountId: keys.pub,
    identityCommitment: commitment,
    attestations: fields.attestations ?? attestAt(keys.pub, commitment, now, { network: fields.network }),
    timestamp: fields.timestamp ?? now,
    balance: fields.balance ?? MINT,
  }, keys.priv, acc);
}

/** The block after `prev` on the same chain (accumulator `acc` already holds the chain). */
function next(keys: KeyPair, prev: Block, acc: AccountAccumulator, fields: Partial<Block> & { type: Block['type']; balance: bigint }): Block {
  return createBlock({
    accountId: keys.pub, index: prev.index + 1, previousHash: prev.hash, shard: prev.shard,
    timestamp: prev.timestamp + 1000, ...fields,
  } as Parameters<typeof createBlock>[0], keys.priv, acc);
}

/** Bob, opened on his own device the honest way (openAccount checks the quorum there). */
async function bobOn(l: EngineLedger): Promise<KeyPair> {
  const bob = generateKeyPair();
  await l.openAccount(bob.pub, bob, testIdentity(bob.pub, `nid-bob-${bob.pub.slice(0, 8)}#0`, { network: l.network }));
  return bob;
}

// ── Controls: the setup the known-hole tests share is sound ─────────────────
// Without these an `it.fails` could pass on a broken fixture (SCREENING.md §4).

describe('controls for the known-hole tests', () => {
  it('an honest open — its own commitment, both trusted attesters — is accepted on the strict ledger', () => {
    expect(ledger().addBlock(openFor(generateKeyPair()))).toEqual({ success: true });
  });

  it('the creating device enforces the quorum: openAccount refuses no attestations and untrusted attesters', async () => {
    const l = ledger();
    const k = generateKeyPair();
    await expect(l.openAccount(k.pub, k, { nullifier: 'n#0', attestations: [] })).rejects.toThrow(/quorum/i);
    const untrusted = attestAt(k.pub, deriveCommitment('n#0', k.pub), Date.now(), { attesters: [generateKeyPair(), generateKeyPair()] });
    await expect(l.openAccount(k.pub, k, { nullifier: 'n#0', attestations: untrusted })).rejects.toThrow(/quorum/i);
  });

  it('light verification accepts an honest head and refuses an unattested one', () => {
    const honest = openFor(generateKeyPair());
    expect(verifyAccountHead({ openBlock: honest, headBlock: honest, openInclusionProof: [] }, trusted).ok).toBe(true);
    const bare = openFor(generateKeyPair(), { attestations: [] });
    expect(verifyAccountHead({ openBlock: bare, headBlock: bare, openInclusionProof: [] }, trusted).ok).toBe(false);
  });
});

// ── §2.2 identity holes, closed by D0 ─────────────────────────────────────────
// Each failed on the code before D0 (addBlock never counted; v1 attestations
// signed the commitment only, with no network or time).

describe('identity at consensus (S8 / S10 / PROPOSALS D0)', () => {
  it('addBlock refuses an open with no attestations', () => {
    const eve = generateKeyPair();
    const r = ledger('mainnet').addBlock(openFor(eve, { commitment: 'ff'.repeat(32), attestations: [], network: 'mainnet' }));
    expect(r.success).toBe(false);
  });

  it('addBlock refuses an open attested only by an untrusted key', () => {
    const fred = generateKeyPair();
    const X = generateKeyPair();
    const c = deriveCommitment('anything#0', fred.pub);
    const atts = attestAt(fred.pub, c, Date.now(), { network: 'mainnet', attesters: [X] });
    const r = ledger('mainnet').addBlock(openFor(fred, { commitment: c, attestations: atts, network: 'mainnet' }));
    expect(r.success).toBe(false);
  });

  // Mallory lifts Alice's commitment and her two genuine attestations onto her
  // own key: v2 signs the account key, so the copy fails the signature.
  function liftedOpen(network: Net): Block {
    const alice = generateKeyPair();
    const cA = deriveCommitment('nidAlice#0', alice.pub);
    return openFor(generateKeyPair(), { commitment: cA, attestations: attestAt(alice.pub, cA, Date.now(), { network }), network });
  }

  it('light verification refuses an open carrying another account\'s commitment and attestations', () => {
    const mal = liftedOpen('testnet');
    expect(verifyAccountHead({ openBlock: mal, headBlock: mal, openInclusionProof: [] }, trusted).ok).toBe(false);
  });

  it('addBlock refuses an open carrying another account\'s commitment and attestations', () => {
    expect(ledger('mainnet').addBlock(liftedOpen('mainnet')).success).toBe(false);
  });

  it('addBlock refuses an open dated 1970', () => {
    expect(ledger('mainnet').addBlock(openFor(generateKeyPair(), { timestamp: 0, network: 'mainnet' })).success).toBe(false);
  });

  it('addBlock refuses an open dated ten years ahead', () => {
    const future = Date.now() + 10 * 365 * 86_400_000;
    expect(ledger('mainnet').addBlock(openFor(generateKeyPair(), { timestamp: future, network: 'mainnet' })).success).toBe(false);
  });

  it('one open is not accepted on both testnet and mainnet', () => {
    const open = openFor(generateKeyPair());
    const onTestnet = ledger('testnet').addBlock(open).success;
    const onMainnet = ledger('mainnet').addBlock(open).success;
    expect(onTestnet && onMainnet).toBe(false);
    expect(onTestnet).toBe(true);   // the control: it is the network that refuses it
  });

  it('light verification refuses a testnet open under the mainnet policy', () => {
    const open = openFor(generateKeyPair());
    expect(verifyAccountHead({ openBlock: open, headBlock: open, openInclusionProof: [] }, testIdentityPolicy('mainnet')).ok).toBe(false);
  });

  it('one trusted attester signing twice is not a quorum of two', () => {
    const k = generateKeyPair();
    const c = deriveCommitment('twice#0', k.pub);
    const [a] = attestAt(k.pub, c);
    const r = ledger().addBlock(openFor(k, { commitment: c, attestations: [a!, a!] }));
    expect(r).toEqual({ success: false, error: 'open repeats an attester' });
  });

  it('an open carrying more than 8 attestations is refused before any is verified', () => {
    const k = generateKeyPair();
    const c = deriveCommitment('many#0', k.pub);
    const padding = attestAt(k.pub, c, Date.now(), { attesters: Array.from({ length: 7 }, () => generateKeyPair()) });
    const nine = [...attestAt(k.pub, c), ...padding];
    // Such an open cannot be signed or carried at all (the codec's cap is this rule's) …
    expect(() => openFor(k, { commitment: c, attestations: nine })).toThrow(BlockCodecError);
    // … and the rule still stands on its own, ahead of any signature check.
    const open = openFor(k, { commitment: c, attestations: attestAt(k.pub, c) });
    expect(checkOpenBlock({ ...open, attestations: nine }, testIdentityPolicy())).toBe('open carries too many attestations');
  });

  it('an attestation window wider than MAX_ATTESTATION_TTL_MS does not count (a trusted key cannot issue a forever-pass)', () => {
    const k = generateKeyPair();
    const c = deriveCommitment('wide#0', k.pub);
    const r = ledger().addBlock(openFor(k, { commitment: c, attestations: attestAt(k.pub, c, 0, { ttlMs: 100 * 365 * 86_400_000 }) }));
    expect(r.success).toBe(false);
  });

  it('a tampered issue time breaks the signature', () => {
    const k = generateKeyPair();
    const c = deriveCommitment('tamper#0', k.pub);
    const atts = attestAt(k.pub, c, Date.now()).map(a => ({ ...a, issuedAt: 0 }));
    expect(ledger().addBlock(openFor(k, { commitment: c, attestations: atts, timestamp: 1 })).success).toBe(false);
  });

  it('a type that is not personhood v1 does not count', () => {
    const k = generateKeyPair();
    const c = deriveCommitment('type#0', k.pub);
    expect(ledger().addBlock(openFor(k, { commitment: c, attestations: attestAt(k.pub, c, Date.now(), { type: 'stake' }) })).success).toBe(false);
  });

  it('honest: an open authored after its attestations expired (a slow PIN step) is dated inside the window and accepted', async () => {
    const author = ledger();
    const k = generateKeyPair();
    const nullifier = 'slow#0';
    const issuedAt = Date.now() - 60 * 60_000;
    const open = await author.openAccount(k.pub, k, { nullifier, attestations: attestAt(k.pub, deriveCommitment(nullifier, k.pub), issuedAt) });
    expect(open.timestamp).toBe(open.attestations![0]!.expiresAt);
    expect(ledger().addBlock(open)).toEqual({ success: true });
  });

  it('honest: openAccount drops an untrusted relay\'s attestation rather than carrying it', async () => {
    const k = generateKeyPair();
    const nullifier = 'extra#0';
    const c = deriveCommitment(nullifier, k.pub);
    const extra = attestAt(k.pub, c, Date.now(), { attesters: [generateKeyPair()] });
    const open = await ledger().openAccount(k.pub, k, { nullifier, attestations: [...extra, ...attestAt(k.pub, c)] });
    expect(open.attestations).toHaveLength(2);
    expect(ledger().addBlock(open)).toEqual({ success: true });
  });
});

// ── §2.3 money holes D0 does not close (closed by D15 / D16) ────────────────

describe('money holes beside D0 (research 2026-12-19 §2.3)', () => {
  /** An attested sender holding exactly MINT, and a send of `amount` with its balance left at MINT. */
  function overSend(to: string, amount: bigint) {
    const s = generateKeyPair();
    const acc = new AccountAccumulator();
    const open = openFor(s, {}, acc);
    const send = next(s, open, acc, { type: 'send', balance: MINT, recipient: to, amount });
    return { open, send };
  }

  it('control: a holder of the sender\'s chain refuses the over-send', () => {
    const { open, send } = overSend(generateKeyPair().pub, MINT * 1000n);
    const holder = ledger();
    expect(holder.addBlock(open).success).toBe(true);
    expect(holder.addBlock(send)).toEqual({ success: false, error: 'send balance inconsistent' });
  });

  it('control: an honest G2 claim credits exactly the amount sent', async () => {
    const l = ledger();
    const bob = await bobOn(l);
    const before = l.getAccountBalance(bob.pub);
    const s = generateKeyPair();
    const acc = new AccountAccumulator();
    const open = openFor(s, {}, acc);
    const send = next(s, open, acc, { type: 'send', balance: MINT - 25n, recipient: bob.pub, amount: 25n });
    expect(l.registerVerifiedSend(buildPacketFromChain([open, send], send.hash)!, bob.pub).ok).toBe(true);
    expect((await l.createReceive(bob.pub, send.hash, bob)).block).toBeDefined();
    expect(l.getAccountBalance(bob.pub)).toBe(before + 25);
  });

  it('S29 (D15): a proof claim cannot credit more than the sender held', async () => {
    const l = ledger();
    const bob = await bobOn(l);
    const before = l.getAccountBalance(bob.pub);
    const { open, send } = overSend(bob.pub, MINT * 1000n);   // 1,000 × the grant, holding the grant
    // Before D15: 1,000,000,000 → 1,001,000,000,000 milli-UNIT.
    expect(l.registerVerifiedSend(buildPacketFromChain([open, send], send.hash)!, bob.pub))
      .toEqual({ ok: false, error: 'send arithmetic: send balance inconsistent' });
    expect((await l.createReceive(bob.pub, send.hash, bob)).error).toBe('Send block not found or already claimed');
    expect(l.getAccountBalance(bob.pub)).toBe(before);
  });

  it('control: a receive whose source IS held and does not match credits nothing', () => {
    const l = ledger();
    const alice = generateKeyPair();
    const accA = new AccountAccumulator();
    const aOpen = openFor(alice, {}, accA);
    const eve = generateKeyPair();
    const accE = new AccountAccumulator();
    const eOpen = openFor(eve, {}, accE);
    const send = next(alice, aOpen, accA, { type: 'send', balance: MINT - 5n, recipient: eve.pub, amount: 5n });
    const inflated = next(eve, eOpen, accE, { type: 'receive', balance: MINT + 500n, sourceHash: send.hash, amount: 500n });
    for (const b of [aOpen, send, eOpen]) expect(l.addBlock(b).success).toBe(true);
    expect(l.addBlock(inflated)).toEqual({ success: true });
    expect(l.isCreditPending(inflated.hash)).toBe(true);
  });

  describe('a send is received once (found by the chain-retention research, 2026-12-19)', () => {
    function pair() {
      const alice = generateKeyPair(), eve = generateKeyPair();
      const accA = new AccountAccumulator(), accE = new AccountAccumulator();
      const aOpen = openFor(alice, {}, accA), eOpen = openFor(eve, {}, accE);
      const send = next(alice, aOpen, accA, { type: 'send', balance: MINT - 100n, recipient: eve.pub, amount: 100n });
      const r1 = next(eve, eOpen, accE, { type: 'receive', balance: MINT + 100n, sourceHash: send.hash, amount: 100n });
      const r2 = next(eve, r1, accE, { type: 'receive', balance: MINT + 200n, sourceHash: send.hash, amount: 100n });
      return { eve, aOpen, send, eOpen, r1, r2 };
    }

    // Since 2026-12-21 a credit rule, not a refusal (a holder that pruned r1 could not refuse r2 — SCREENING §29).
    it('a validator holding the send never credits a second receive of it', () => {
      const { eve, aOpen, send, eOpen, r1, r2 } = pair();
      const l = ledger();
      for (const b of [aOpen, send, eOpen, r1]) expect(l.addBlock(b).success).toBe(true);
      expect(l.addBlock(r2)).toEqual({ success: true });
      expect(l.getAccountBalance(eve.pub)).toBe(Number(MINT + 100n));
      expect(l.getPendingCredit(eve.pub)).toBe(100);
      expect(l.isCreditPending(r1.hash)).toBe(false);
      expect(l.isCreditPending(r2.hash)).toBe(true);
    });

    it('nor does one that replays the recipient first and holds the send only later', () => {
      const { eve, aOpen, send, eOpen, r1, r2 } = pair();
      const l = ledger();
      for (const b of [eOpen, r1, r2]) expect(l.addBlock(b).success).toBe(true);
      // Both wait for their source (D16)…
      expect(l.getAccountBalance(eve.pub)).toBe(Number(MINT));
      expect(l.getPendingCredit(eve.pub)).toBe(200);
      // …and when it arrives only the first is released.
      for (const b of [aOpen, send]) expect(l.addBlock(b).success).toBe(true);
      expect(l.getAccountBalance(eve.pub)).toBe(Number(MINT + 100n));
      expect(l.getPendingCredit(eve.pub)).toBe(100);
    });

    it('an NFT transfer is received once: a repeat joins the chain and stays pending (D24)', () => {
      const alice = generateKeyPair(), eve = generateKeyPair();
      const accA = new AccountAccumulator(), accE = new AccountAccumulator();
      const aOpen = openFor(alice, {}, accA), eOpen = openFor(eve, {}, accE);
      const contentRef = 'cd'.repeat(32);
      const mint = next(alice, aOpen, accA, { type: 'nft-mint', balance: MINT, tokenId: nftTokenId(alice.pub, 1, contentRef), contentRef });
      const nsend = next(alice, mint, accA, { type: 'nft-send', balance: MINT, tokenId: mint.tokenId, recipient: eve.pub });
      const nr1 = next(eve, eOpen, accE, { type: 'nft-receive', balance: MINT, tokenId: mint.tokenId, sourceHash: nsend.hash });
      const nr2 = next(eve, nr1, accE, { type: 'nft-receive', balance: MINT, tokenId: mint.tokenId, sourceHash: nsend.hash });
      const l = ledger();
      for (const b of [aOpen, mint, nsend, eOpen, nr1]) expect(l.addBlock(b).success).toBe(true);
      expect(l.addBlock(nr2)).toEqual({ success: true });
      expect([l.isNftReceivePending(nr1.hash), l.isNftReceivePending(nr2.hash)]).toEqual([false, true]);
      expect(l.getNftOwner(mint.tokenId!)).toBe(eve.pub);
    });
  });

  it('S30 (D16): a receive naming a send nobody holds does not credit — kept in the chain, pending', () => {
    const l = ledger();
    const eve = generateKeyPair();
    const acc = new AccountAccumulator();
    const open = openFor(eve, {}, acc);
    const fake = next(eve, open, acc, {
      type: 'receive', balance: MINT + MINT * 1_000_000n, sourceHash: 'ab'.repeat(32), amount: MINT * 1_000_000n,
    });
    expect(l.addBlock(open).success).toBe(true);
    // Before D16: accepted, balance 1,000,001 × MINT. Kept (a recipient may replay first), never credited.
    expect(l.addBlock(fake)).toEqual({ success: true });
    expect(l.getAccountBalance(eve.pub)).toBe(Number(MINT));
    expect(l.getPendingCredit(eve.pub)).toBe(Number(MINT * 1_000_000n));
    expect(l.isCreditPending(fake.hash)).toBe(true);
  });
});

// ── The restore door (fixed 2026-12-19) ─────────────────────────────────────

describe('the restart replay never re-seats a block the ledger refused', () => {
  /** A send behind an open `addBlock` refuses (it mints 2 × MINT — a stand-in for any refusal). */
  function refusedChain(to: string) {
    const mal = generateKeyPair();
    const acc = new AccountAccumulator();
    const badOpen = openFor(mal, { commitment: 'ff'.repeat(32), attestations: [], balance: MINT * 2n }, acc);
    const send = next(mal, badOpen, acc, { type: 'send', balance: 0n, recipient: to, amount: MINT * 1000n });
    return { badOpen, send };
  }

  it('a send whose open was refused live is not restored at restart, and its receive cannot credit', async () => {
    const live = ledger();
    const bob = await bobOn(live);
    const { badOpen, send } = refusedChain(bob.pub);
    expect(live.addBlock(badOpen).success).toBe(false);
    expect(live.addBlock(send)).toEqual({ success: false, error: 'missing prior chain' });

    // "Restart": a fresh ledger replays whatever reached the store. Before the
    // fix this was { applied 0, restored 1, failed 1 } and bob's receive
    // credited 1,000 × MINT (research 2026-12-19 §2.3, bypass.mts P2).
    const restarted = ledger();
    await restarted.openAccount(bob.pub, bob, testIdentity(bob.pub, `nid-bob-${bob.pub.slice(0, 8)}#0`));
    const before = restarted.getAccountBalance(bob.pub);
    expect(restarted.replayPersisted([badOpen, send])).toEqual({ applied: 0, restored: 0, failed: 2 });
    expect(restarted.getUnclaimedForAccount(bob.pub)).toEqual([]);
    expect((await restarted.createReceive(bob.pub, send.hash, bob)).error).toBe('Send block not found or already claimed');
    expect(restarted.getAccountBalance(bob.pub)).toBe(before);
  });

  it('nothing behind a refused block mid-chain is restored either', () => {
    const l = ledger();
    const alice = generateKeyPair();
    const acc = new AccountAccumulator();
    const open = openFor(alice, {}, acc);
    // Index 1 mints out of nothing; index 2 spends it.
    const mint = next(alice, open, acc, { type: 'receive', balance: MINT * 3n, sourceHash: 'cd'.repeat(32), amount: MINT });
    const spend = next(alice, mint, acc, { type: 'send', balance: MINT, recipient: generateKeyPair().pub, amount: MINT * 2n });
    const r = l.replayPersisted([open, mint, spend]);
    expect(r).toEqual({ applied: 1, restored: 0, failed: 2 });
    expect(l.getAccountHead(alice.pub)?.hash).toBe(open.hash);
    expect(l.unclaimedSends.has(spend.hash)).toBe(false);
  });

  it('honest: a proof-claimed send ahead of a gap in a held chain is still restored', async () => {
    // The node holds alice's chain to index 1, never got index 2, and claimed
    // her index-3 send by proof: that send must come back after a restart.
    const l = ledger();
    const bob = await bobOn(l);
    const alice = generateKeyPair();
    const acc = new AccountAccumulator();
    const open = openFor(alice, {}, acc);
    const s1 = next(alice, open, acc, { type: 'send', balance: MINT - 1n, recipient: generateKeyPair().pub, amount: 1n });
    const s2 = next(alice, s1, acc, { type: 'send', balance: MINT - 2n, recipient: generateKeyPair().pub, amount: 1n });
    const s3 = next(alice, s2, acc, { type: 'send', balance: MINT - 9n, recipient: bob.pub, amount: 7n });
    expect(l.registerVerifiedSend(buildPacketFromChain([open, s1, s2, s3], s3.hash)!, bob.pub).ok).toBe(true);

    const restarted = ledger();
    const r = restarted.replayPersisted([open, s1, s3]);
    expect(r).toEqual({ applied: 2, restored: 1, failed: 0 });
    expect(restarted.getUnclaimedForAccount(bob.pub).map(u => u.sendBlockHash)).toEqual([s3.hash]);
  });
});

describe('a sign-up retry never signs a second open for its key (src/app/signup-attempt.ts)', () => {
  it('the creating device refuses a second open; a peer shown two opens for one key does not take the second', async () => {
    const l = ledger();
    const k = generateKeyPair();
    await l.openAccount(k.pub, k, testIdentity(k.pub, 'nid-retry#0', { network: l.network }));
    await expect(l.openAccount(k.pub, k, testIdentity(k.pub, 'nid-retry#0', { network: l.network }))).rejects.toThrow(/already opened/);

    // Why the client discards an opened key: two valid opens for one key are a fork, whatever the attestations.
    const peer = ledger();
    const first = openFor(k);
    const again = openFor(k, { timestamp: first.timestamp + 1 });
    expect(peer.addBlock(first).success).toBe(true);
    expect(peer.addBlock(again).success).toBe(false);
    expect(peer.getAccountHead(k.pub)?.hash).toBe(first.hash);
  });
});
