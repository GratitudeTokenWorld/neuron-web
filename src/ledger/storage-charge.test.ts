import { describe, it, expect, vi, afterEach } from 'vitest';

import { MINT } from './engine/types.js';
import { generateKeyPair, type KeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createOpenBlock, createBlock, decodeBlock, encodeBlock, type Block } from '../engine/core/block.js';
import { BlockCodecError } from '../engine/core/block-codec.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { buildPacketFromChain, verifyPacket } from '../engine/core/counterparty-proof.js';
import { attestAt, testIdentityPolicy } from '../engine/core/test-identity.js';
import { accruedStorageCharge, storageChargeAt, storageChargePeriodMs } from '../engine/content/storage-charge.js';
import { publishCommitment } from '../engine/content/publish-commitment.js';
import { FREE_TIER_BYTES, GB_BYTES } from '../engine/content/storage-settlement.js';
import { testLedger } from './test-ledger.js';

/**
 * D2 attacked (DECISIONS.md 2026-12-19): storage is paid from the storer's own
 * balance, on its own chain, beyond the free 1 GB, and burned. Every block
 * carries the account's `storedBytes` and the `storageCharge` accrued since
 * its parent (content/storage-charge.ts); `chainStepError` checks both from
 * the block and its parent alone.
 *
 * The attacks: under-charging by back- or future-dating, splitting, deleting
 * and republishing, charging another account, dropping the state; and the
 * rules that must never bend: every replay order converges, honest jitter is
 * accepted, and running out shrinks coverage — never a chain, never a send.
 */

const P = storageChargePeriodMs();
const GB = GB_BYTES;
const ROOT = 'ab'.repeat(32);

interface Chain { keys: KeyPair; acc: AccountAccumulator; blocks: Block[] }
const head = (c: Chain) => c.blocks[c.blocks.length - 1]!;
const pub = (c: Chain) => c.keys.pub;

const T0 = Date.now();

function open(balance = MINT): Chain {
  const keys = generateKeyPair();
  const acc = new AccountAccumulator();
  const c = deriveCommitment(`nid-${keys.pub.slice(0, 10)}#0`, keys.pub);
  const b = createOpenBlock({ accountId: keys.pub, identityCommitment: c, attestations: attestAt(keys.pub, c, T0), timestamp: T0, balance }, keys.priv, acc);
  return { keys, acc, blocks: [b] };
}

/**
 * Append the HONEST next block at `ts` (charge computed by the shipping rule,
 * storage state carried), with `delta` applied to the base balance; `patch`
 * forges anything after that. A forged block is signed against a throwaway
 * accumulator copy and NOT kept, so the chain stays appendable.
 */
function next(c: Chain, ts: number, fields: Partial<Block> & { type: Block['type'] }, delta = 0n, patch: Partial<Block> = {}, keep = true): Block {
  const h = head(c);
  const charge = storageChargeAt(h, ts);
  const stored = fields.type === 'storage-commit' ? fields.storedBytes : h.storedBytes;
  const content = {
    accountId: pub(c), index: h.index + 1, previousHash: h.hash, shard: h.shard, timestamp: ts,
    balance: h.balance - charge + delta,
    ...(stored ? { storedBytes: stored } : {}),
    ...(charge > 0n ? { storageCharge: charge } : {}),
    ...fields,
    ...patch,
  } as Parameters<typeof createBlock>[0];
  if (fields.type === 'storage-commit' && fields.storedBytes === 0) content.storedBytes = 0;
  const acc = keep ? c.acc : cloneAcc(c);
  const b = createBlock(content, c.keys.priv, acc);
  if (keep) c.blocks.push(b);
  return b;
}
function cloneAcc(c: Chain): AccountAccumulator {
  const acc = new AccountAccumulator();
  for (const b of c.blocks) acc.append(b.hash);
  return acc;
}
const forge = (c: Chain, ts: number, fields: Partial<Block> & { type: Block['type'] }, patch: Partial<Block>, delta = 0n) =>
  next(c, ts, fields, delta, patch, false);

const commit = (c: Chain, ts: number, storedBytes: number) =>
  next(c, ts, { type: 'storage-commit', storedBytes, storage: { publishRoot: ROOT, fileCount: storedBytes > 0 ? 1 : 0 } });
const update = (c: Chain, ts: number) => next(c, ts, { type: 'update', updates: { k: String(ts) } });
const send = (c: Chain, to: Chain, ts: number, amount: bigint) =>
  next(c, ts, { type: 'send', recipient: pub(to), amount }, -amount);
const receive = (c: Chain, src: Block, ts: number) =>
  next(c, ts, { type: 'receive', sourceHash: src.hash, amount: src.amount! }, src.amount!);

/** A fresh peer that has seen exactly these chains. */
function peer(...chains: Chain[]) {
  const l = testLedger();
  for (const c of chains) for (const b of c.blocks) expect(l.addBlock(b).error).toBeUndefined();
  return l;
}
const chargeOf = (b: Block) => b.storageCharge ?? 0n;
const burned = (c: Chain) => c.blocks.reduce((s, b) => s + chargeOf(b), 0n);

afterEach(() => vi.restoreAllMocks());

describe('the charge as a peer checks it', () => {
  it('a non-provider storing 11 GB pays 10 GB × 10 UNIT for each period, on its own next block', () => {
    const alice = open();
    commit(alice, T0 + 1, FREE_TIER_BYTES + 10 * GB);
    const u = update(alice, T0 + 1 + P);
    expect(u.storageCharge).toBe(100_000n);
    expect(u.balance).toBe(MINT - 100_000n);
    const l = peer(alice);
    expect(l.getAccountHead(pub(alice))!.hash).toBe(u.hash);
  });

  it('time passing writes nothing; a year offline is charged by the first block back', () => {
    const evan = open();
    commit(evan, T0, FREE_TIER_BYTES + 29 * GB);
    const back = update(evan, T0 + 12 * P);
    expect(back.storageCharge).toBe(12n * 290_000n);
    expect(evan.blocks).toHaveLength(3);
    peer(evan);
  });

  it('an under-stated charge is refused — and so is an over-stated one: the rule is exact', () => {
    const alice = open();
    commit(alice, T0, FREE_TIER_BYTES + 10 * GB);
    for (const storageCharge of [0n, 99_999n, 100_001n]) {
      const bad = forge(alice, T0 + P, { type: 'update', updates: { a: 'b' } }, { storageCharge, balance: MINT - storageCharge });
      expect(peer(alice).addBlock(bad).error).toMatch(/storageCharge .* is not the 100000 milli-UNIT accrued/);
    }
    // A negative charge cannot even be signed or carried: the block codec refuses it.
    expect(() => forge(alice, T0 + P, { type: 'update', updates: { a: 'b' } }, { storageCharge: -1n, balance: MINT + 1n }))
      .toThrow(BlockCodecError);
    // A charge that is right but a balance that does not pay it.
    const unpaid = forge(alice, T0 + P, { type: 'update', updates: { a: 'b' } }, { balance: MINT });
    expect(peer(alice).addBlock(unpaid).error).toBe('update must preserve balance');
  });

  it('the storage state cannot be dropped or changed outside a commit', () => {
    const alice = open();
    commit(alice, T0, FREE_TIER_BYTES + 10 * GB);
    const dropped = forge(alice, T0 + P, { type: 'update', updates: { a: 'b' } }, { storedBytes: undefined });
    expect(peer(alice).addBlock(dropped).error).toBe('storedBytes changes only on a storage-commit');
    const shrunk = forge(alice, T0 + P, { type: 'send', recipient: pub(open()), amount: 1n }, { storedBytes: 1 }, -1n);
    expect(peer(alice).addBlock(shrunk).error).toBe('storedBytes changes only on a storage-commit');
    // Not a safe non-negative integer: refused by the codec before it is signed
    // (chainStepError keeps the same rule for any block that reaches it).
    for (const storedBytes of [-1, 1.5, 2 ** 53]) {
      expect(() => forge(alice, T0 + P, { type: 'storage-commit', storedBytes, storage: { publishRoot: ROOT, fileCount: 1 } }, {}))
        .toThrow(BlockCodecError);
    }
  });

  it('a commit is well-formed: a 64-hex root, a file count, no bytes without files', () => {
    const alice = open();
    const c = (storage: Record<string, unknown>, storedBytes = 5) =>
      forge(alice, T0 + 1, { type: 'storage-commit', storedBytes, storage: storage as never }, {});
    const l = peer(alice);
    expect(l.addBlock(c({ fileCount: 1 })).error).toBe('storage-commit: publishRoot must be a 64-hex root');
    expect(l.addBlock(c({ publishRoot: ROOT, fileCount: -1 })).error).toBe('storage-commit: fileCount must be a safe non-negative integer');
    expect(l.addBlock(c({ publishRoot: ROOT, fileCount: 0 })).error).toBe('storage-commit: no files cannot store bytes');
    expect(l.addBlock(c({ publishRoot: ROOT, fileCount: 2 })).error).toBeUndefined();
  });

  it('a light (G2) claim runs the same step: a send under-charging its storage is refused by proof too', () => {
    const alice = open(), bob = open();
    commit(alice, T0, FREE_TIER_BYTES + 10 * GB);
    const s = forge(alice, T0 + P, { type: 'send', recipient: pub(bob), amount: 5n }, { storageCharge: undefined, balance: MINT - 5n });
    const chain = { ...alice, blocks: [...alice.blocks, s] };
    const v = verifyPacket(buildPacketFromChain(chain.blocks, s.hash)!, pub(bob), testIdentityPolicy('testnet'));
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/^send arithmetic: storageCharge 0 is not/);
    const honest = send(alice, bob, T0 + P, 5n);
    expect(verifyPacket(buildPacketFromChain(alice.blocks, honest.hash)!, pub(bob), testIdentityPolicy('testnet'))).toEqual({ ok: true });
  });

  it('an open block carries no storage state, even one added to it in transit', () => {
    const alice = open();
    // Not in the open's signed content, so a relay must not be able to attach it:
    // the codec carries no field the hash does not cover.
    expect(() => encodeBlock({ ...alice.blocks[0]!, storedBytes: 500 * GB })).toThrow(BlockCodecError);
    const l = testLedger();
    expect(l.addBlock(decodeBlock(encodeBlock(alice.blocks[0]!))).success).toBe(true);
    expect(l.addBlock(update(alice, T0 + 10 * P)).error).toBeUndefined();
    expect(head(alice).storageCharge).toBeUndefined();
  });
});

describe('under-charging attacks', () => {
  it('back-dating is floored at the parent (T1): before it is refused, at it charges the time since the parent', () => {
    const alice = open();
    commit(alice, T0 + P, FREE_TIER_BYTES + 10 * GB);
    const before = forge(alice, T0 + P - 1, { type: 'update', updates: { a: 'b' } }, {});
    expect(peer(alice).addBlock(before).error).toBe('timestamp before parent');
  });

  it('back-dating a charge-only block buys nothing: the next block charges the rest', () => {
    const honest = open(), liar = open();
    for (const c of [honest, liar]) commit(c, T0, FREE_TIER_BYTES + 10 * GB);
    update(honest, T0 + 2 * P);
    update(liar, T0 + 1);                 // claims it wrote at once
    update(honest, T0 + 3 * P);
    update(liar, T0 + 3 * P);
    expect(burned(liar)).toBeGreaterThanOrEqual(burned(honest));
    expect(burned(liar) - burned(honest)).toBeLessThanOrEqual(2n);   // ceil dust only
  });

  it('KNOWN RESIDUAL (S37): a back-dated DELETE skips at most the accrual since the account\'s previous block', () => {
    // Nothing at consensus knows when "now" is (T2 bounds only the future), so
    // a commit lowering storedBytes may claim the parent's millisecond. The
    // leak is bounded by that one interval, needs a modified client, and the
    // bytes are gone from the record from then on.
    const honest = open(), liar = open();
    for (const c of [honest, liar]) commit(c, T0, FREE_TIER_BYTES + 10 * GB);
    commit(honest, T0 + 6 * P, 0);
    commit(liar, T0, 0);                  // the delete dated at its parent
    for (const c of [honest, liar]) update(c, T0 + 12 * P);
    const leak = burned(honest) - burned(liar);
    expect(leak).toBe(accruedStorageCharge({ storedBytes: FREE_TIER_BYTES + 10 * GB, fromTs: T0, toTs: T0 + 6 * P }));
    expect(leak).toBe(600_000n);
    peer(liar);                            // and nothing can refuse it
  });

  it('future-dating only overcharges the author (and T2 defers it at admission)', () => {
    const alice = open();
    commit(alice, T0, FREE_TIER_BYTES + 10 * GB);
    const ahead = update(alice, T0 + 2 * P);   // "now" is T0 + P
    expect(ahead.storageCharge).toBe(200_000n);
    // The next block cannot come back below it (T1), so the time is not charged twice either.
    const after = update(alice, T0 + 2 * P);
    expect(after.storageCharge).toBeUndefined();
  });

  it('delete then republish cannot reset accrual: each interval is charged at what was stored then', () => {
    const a = open(), b = open();
    commit(a, T0, FREE_TIER_BYTES + 10 * GB);
    commit(a, T0 + P, 0);                       // delete
    commit(a, T0 + P + 1, FREE_TIER_BYTES + 10 * GB);   // republish a millisecond later
    update(a, T0 + 3 * P);
    commit(b, T0, FREE_TIER_BYTES + 10 * GB);
    update(b, T0 + 3 * P);
    // The only time not charged is the millisecond nothing was stored.
    expect(burned(b) - burned(a)).toBeLessThanOrEqual(1n);
    peer(a, b);
  });

  it('splitting — many commits, many blocks, many files — never charges less than the total for the whole time', () => {
    const files = Array.from({ length: 40 }, (_, i) => ({ cid: `c${i}`, sizeBytes: 300 * 1024 * 1024 + i, timestamp: i }));
    const total = publishCommitment(files).storedBytes;
    const whole = open(), split = open();
    commit(whole, T0, total);
    update(whole, T0 + P);
    // Re-committing the same total in 40 steps (file by file, as a session might), then 200 blocks.
    for (let i = 0; i < 40; i++) commit(split, T0 + i, publishCommitment(files.slice(0, i + 1)).storedBytes);
    for (let k = 1; k <= 200; k++) update(split, T0 + 39 + Math.floor((k * (P - 39)) / 200));
    expect(head(split).storedBytes).toBe(total);
    // A commit REPLACES the total; it never adds to it, so partial commits only ever charge less while partial.
    expect(burned(split)).toBeGreaterThanOrEqual(burned(whole) - accruedStorageCharge({ storedBytes: total, fromTs: T0, toTs: T0 + 39 }));
    peer(whole, split);
  });

  it('nobody can charge — or declare storage for — another account', () => {
    const alice = open(), mallory = open();
    commit(alice, T0, FREE_TIER_BYTES + 2 * GB);
    // Mallory signs a block onto alice's chain: refused on signature.
    const h = head(alice);
    const forged = createBlock({
      accountId: pub(alice), index: h.index + 1, previousHash: h.hash, shard: h.shard, timestamp: T0 + P,
      type: 'storage-commit', balance: h.balance, storedBytes: 900 * GB, storage: { publishRoot: ROOT, fileCount: 1 },
      storageCharge: 20_000n,
    }, mallory.keys.priv, cloneAcc(alice));
    expect(peer(alice).addBlock(forged).error).toBe('invalid signature');
    // Mallory's own commit, and her sends to alice, move only mallory's charge.
    commit(mallory, T0, 900 * GB);
    const s = send(mallory, alice, T0 + P, 1_000n);
    const r = receive(alice, s, T0 + P);
    expect(r.storageCharge).toBe(20_000n);     // alice's 2 GB for one period, nothing of mallory's 900
    peer(alice, mallory);
  });
});

describe('replay order, jitter, and running out', () => {
  /** Alice stores 20 GB and pays bob; bob stores 5 GB and pays carol; carol receives before her source replays. */
  function economy() {
    const alice = open(), bob = open(), carol = open();
    commit(alice, T0, FREE_TIER_BYTES + 19 * GB);
    commit(bob, T0, FREE_TIER_BYTES + 4 * GB);
    const s1 = send(alice, bob, T0 + P, 500_000n);
    const r1 = receive(bob, s1, T0 + 2 * P);
    const s2 = send(bob, carol, T0 + 3 * P, 300_000n);
    receive(carol, s2, T0 + 3 * P);
    commit(carol, T0 + 4 * P, FREE_TIER_BYTES + 1);
    update(carol, T0 + 5 * P);
    commit(bob, T0 + 6 * P, 0);
    update(alice, T0 + 7 * P);
    void r1;
    return [alice, bob, carol];
  }
  const NOW = T0 + 8 * P;
  const snapshot = (l: ReturnType<typeof testLedger>, chains: Chain[]) => chains.map(c => ({
    head: l.getAccountHead(pub(c))!.hash,
    balance: l.getAccountBalance(pub(c), NOW),
    pending: l.getPendingCredit(pub(c)),
    status: l.storageStatus(pub(c), NOW),
  }));
  function shuffled<T>(xs: readonly T[], seed: number): T[] {
    const out = [...xs];
    let s = seed || 1;
    for (let i = out.length - 1; i > 0; i--) {
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
      const j = Math.abs(s) % (i + 1);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }

  it('every replay order — accountId order, its reverse, 40 shuffles, and a reload of the encoded blocks — converges', () => {
    const all = economy();
    const blocks = all.flatMap(c => c.blocks);
    const byAccount = [...blocks].sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : a.index - b.index));
    const reference = testLedger();
    expect(reference.replayPersisted(byAccount).failed).toBe(0);
    const want = snapshot(reference, all);
    expect(want[0]!.status!.storedBytes).toBe(FREE_TIER_BYTES + 19 * GB);
    expect(want[1]!.status!.storedBytes).toBe(0);
    const reloaded = blocks.map(b => decodeBlock(encodeBlock(b)));
    for (const order of [[...byAccount].reverse(), reloaded, ...Array.from({ length: 40 }, (_, i) => shuffled(blocks, i + 11))]) {
      const l = testLedger();
      expect(l.replayPersisted(order).failed).toBe(0);
      expect(snapshot(l, all)).toEqual(want);
    }
  });

  it('the charge reads the WRITTEN balance, so a node missing a source agrees with one holding it', () => {
    const [alice, bob, carol] = economy();
    // carol's chain alone: her receive's source (bob's send) is not held — its credit is pending.
    const partial = peer(carol!);
    expect(partial.getPendingCredit(pub(carol!))).toBe(300_000);
    const full = peer(alice!, bob!, carol!);
    expect(full.getPendingCredit(pub(carol!))).toBe(0);
    expect(partial.getAccountHead(pub(carol!))!.hash).toBe(full.getAccountHead(pub(carol!))!.hash);
    // …while what she may SPEND differs, as D16 says: pending credit pays for nothing locally.
    expect(partial.getAccountBalance(pub(carol!), NOW)).toBe(full.getAccountBalance(pub(carol!), NOW) - 300_000);
  });

  it('honest jitter: a block at its parent\'s millisecond carries no charge and is accepted', () => {
    const alice = open();
    commit(alice, T0 + P, FREE_TIER_BYTES + 10 * GB);
    const same = update(alice, T0 + P);
    expect(same.storageCharge).toBeUndefined();
    peer(alice);
  });

  it('a clock stepping backwards writes max(now, head) and still pays exactly (ledger-authored)', async () => {
    const l = testLedger();
    const keys = generateKeyPair();
    const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
    const c = deriveCommitment('nid-jitter', keys.pub);
    await l.openAccount(keys.pub, keys, { nullifier: 'nid-jitter', attestations: attestAt(keys.pub, c, T0) });
    now.mockReturnValue(T0 + P);
    const cm = (await l.createStorageCommit(keys.pub, keys, { publishRoot: ROOT, storedBytes: FREE_TIER_BYTES + 10 * GB, fileCount: 3 })).block!;
    now.mockReturnValue(T0 + P - 60_000);          // the device clock steps back a minute
    const u = (await l.createUpdate(keys.pub, { a: 'b' }, keys)).block!;
    expect(u.timestamp).toBe(cm.timestamp);
    expect(u.storageCharge).toBeUndefined();
    now.mockReturnValue(T0 + 2 * P);
    const u2 = (await l.createUpdate(keys.pub, { a: 'c' }, keys)).block!;
    expect(u2.storageCharge).toBe(100_000n);
    const replay = testLedger();
    expect(replay.replayPersisted(l.getAccountChain(keys.pub)).failed).toBe(0);
  });

  it('running out shrinks coverage — never the chain, never her ability to send what she receives', async () => {
    const l = testLedger();
    const dana = generateKeyPair(), friend = generateKeyPair();
    const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
    for (const [k, nid] of [[dana, 'nid-dana'], [friend, 'nid-friend']] as const) {
      await l.openAccount(k.pub, k, { nullifier: nid, attestations: attestAt(k.pub, deriveCommitment(nid, k.pub), T0) });
      l.registerAccount({ username: nid, pub: k.pub });
    }
    // Dana gives away all but 1,000 UNIT, then stores 21 GB (200 UNIT a period).
    expect((await l.createSend(dana.pub, friend.pub, Number(MINT - 1_000_000n), dana)).error).toBeUndefined();
    await l.createStorageCommit(dana.pub, dana, { publishRoot: ROOT, storedBytes: FREE_TIER_BYTES + 20 * GB, fileCount: 21 });
    const s0 = l.storageStatus(dana.pub, T0)!;
    expect(s0.coveredUntil).toBe(T0 + 5 * P);
    expect(s0.lapsed).toBe(false);
    expect(l.storageStatus(dana.pub, T0 + 5 * P + 1)!.lapsed).toBe(true);
    // A year later her spendable balance reads 0: the next block burns what is left, no more.
    expect(l.getAccountBalance(dana.pub, T0 + 12 * P)).toBe(0);
    now.mockReturnValue(T0 + 12 * P);
    // Her friend pays her back 50 UNIT; she can send it on at once, less only the seconds since.
    const back = (await l.createSend(friend.pub, dana.pub, 50_000, friend)).block!;
    const r = (await l.createReceive(dana.pub, back.hash, dana)).block!;
    expect(r.storageCharge).toBe(1_000_000n);        // the whole balance, capped: the rest is not debt
    expect(r.balance).toBe(50_000n);
    now.mockReturnValue(T0 + 12 * P + 1_000);
    const spendable = l.getAccountBalance(dana.pub);
    expect(spendable).toBeGreaterThan(49_990);
    const out = await l.createSend(dana.pub, friend.pub, spendable, dana);
    expect(out.error).toBeUndefined();
    expect(out.block!.balance).toBe(0n);
    // More than spendable is refused before signing — never a block peers would refuse.
    now.mockReturnValue(T0 + 12 * P + 2_000);
    expect((await l.createSend(dana.pub, friend.pub, 1, dana)).error).toBe('Insufficient balance');
    // Every block replays on a fresh peer: nothing was truncated.
    const replay = testLedger();
    expect(replay.replayPersisted([...l.getAccountChain(friend.pub), ...l.getAccountChain(dana.pub)]).failed).toBe(0);
    // Deleting down to the free tier stops the charge; coverage is "never charged" again.
    await l.createStorageCommit(dana.pub, dana, { publishRoot: ROOT, storedBytes: FREE_TIER_BYTES, fileCount: 1 });
    expect(l.storageStatus(dana.pub, T0 + 100 * P)!.coveredUntil).toBeNull();
  });
});
