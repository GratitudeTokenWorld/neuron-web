import { describe, expect, it, vi, afterEach } from 'vitest';
import { EngineLedger } from './engine-ledger.js';
import { append, head, open, pub, send, sub, type Chain } from './test-chains.js';
import { at, buildWorld, checkpointAt, DAY, random, worldLedger } from './test-world.js';
import { MINT } from './engine/types.js';
import { attestAt, TEST_ATTESTERS, testIdentityPolicy } from '../engine/core/test-identity.js';
import { balanceAfter, checkpointFromHex, checkpointToHex, cosign, lightBackingError, type CheckpointStatement } from '../engine/core/checkpoint.js';
import { coveredUntil, lockOn, lockPlan, OTHERS_REFILL_DAYS, REFILL_DAYS, storageLockOf, whenFree, type LockWish } from '../engine/core/storage-lock.js';
import { dayFee, drained, GRACE_DAYS, lockError as lockErrorOf, payPeriodOf, raiseFee } from '../engine/content/escrow.js';
import { dayOf } from '../engine/content/checker-draw.js';
import { FREE_TIER_BYTES, GB_BYTES } from '../engine/content/storage-price.js';
import { buildPacketFromChain, verifyPacket } from '../engine/core/counterparty-proof.js';
import { BlockCodecError } from '../engine/core/block-codec.js';
import { decodeBlock, encodeBlock, type Block } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { generateKeyPair } from '../engine/core/keys.js';
import { testLedger } from './test-ledger.js';

/**
 * The storer's fee on the chain (DECISIONS 2026-12-29), attacked: added bytes burn three days at the commit, the fee is locked and
 * drained by cosigned checkpoints, and nothing else moves it. Consensus looks at the block, its parent and the checkpoint before.
 */
const ROOT = 'ab'.repeat(32);
const T0 = (dayOf(Date.now()) - 400) * DAY + 3600_000;      // an hour into a day
const commit = (c: Chain, ts: number, storedBytes: number): Block =>
  at(c, ts, { type: 'storage-commit', storedBytes, storage: { publishRoot: ROOT, fileCount: storedBytes ? 1 : 0 } }, 0n);
const holder = (...chains: Chain[]): EngineLedger => {
  const l = worldLedger();
  for (const c of chains) for (const b of c.blocks) expect(l.addBlock(b).error).toBeUndefined();
  return l;
};
/** The same chain, to write something on that is then thrown away. */
const fork = (c: Chain): Chain => {
  const acc = new AccountAccumulator();
  for (const b of c.blocks) acc.append(b);
  return { ...c, blocks: [...c.blocks], acc };
};
/** A checkpoint colluding cosigners sign over anything: what the block rule itself refuses. */
const forged = (c: Chain, ts: number, over: Partial<CheckpointStatement>, balance?: bigint): string | undefined => {
  const l = holder(c), st = { ...l.checkpointStatement(pub(c), undefined, undefined, ts)!, ...over };
  const copy = fork(c);
  const b = append(copy, {
    type: 'checkpoint', balance: balance ?? balanceAfter(st), ...(head(c).storedBytes ? { storedBytes: head(c).storedBytes! } : {}),
    checkpoint: checkpointToHex({ statement: st, cosigs: TEST_ATTESTERS.map(a => cosign(st, a, ts)) }),
  }, ts - head(c).timestamp);
  return l.addBlock(b).error;
};
const lock = (c: Chain, ts: number, reserved: number, locked: bigint): Block => checkpointAt(c, holder(c), ts, {}, { reserved, locked });
/** In ten copies. */
const GB = 10 * GB_BYTES;
const F31 = dayFee(31 * GB);                                 // 10 UNIT a day

afterEach(() => vi.restoreAllMocks());

describe('two devices of one account', () => {
  it('do not refill at the same time: the one that did not write the last commit waits two weeks, or a day of grace', () => {
    const at = (left: number, mine: boolean) => lockPlan({ lock: { locked: BigInt(left) * F31, bytes: 31 * GB, day: 100 }, stored: 31 * GB }, 100, 10n ** 9n, mine)!.due;
    expect([at(REFILL_DAYS - 1, true), at(REFILL_DAYS - 1, false), at(OTHERS_REFILL_DAYS, false), at(OTHERS_REFILL_DAYS - 1, false)]).toEqual([true, false, false, true]);
    const short = (day: number, mine: boolean) => lockPlan({ lock: { locked: 0n, bytes: 0, day: 99 }, stored: 31 * GB, overSince: 100 }, day, 10n ** 9n, mine)!.due;
    expect([short(100, true), short(100, false), short(101, false)]).toEqual([true, false, true]);
  });
});

describe('what a commit burns', () => {
  it('three days of what it adds, from the balance, and nothing for time passing or for less', () => {
    const a = open(T0);
    expect(commit(a, T0 + 1, 31 * GB).storageCharge).toBe(3n * F31);
    expect(head(a).balance).toBe(MINT - 3n * F31);
    const idle = at(a, T0 + 300 * DAY, { type: 'update', updates: { a: 'b' } });
    expect([idle.storageCharge, idle.balance]).toEqual([undefined, MINT - 3n * F31]);
    expect(commit(a, T0 + 301 * DAY, 5 * GB).storageCharge).toBeUndefined();
    holder(a);
  });

  it('is exact: less, more, or on another block is refused; and a balance that does not cover it', () => {
    const a = open(T0), l = holder(a);
    const say = (storageCharge: bigint | undefined, balance = MINT - (storageCharge ?? 0n)) =>
      l.addBlock(at(fork(a), T0 + 1, { type: 'storage-commit', storedBytes: 31 * GB, storage: { publishRoot: ROOT, fileCount: 1 }, storageCharge, balance })).error;
    for (const c of [undefined, 3n * F31 - 1n, 3n * F31 + 1n]) expect(say(c)).toMatch(/storageCharge/);
    expect(say(3n * F31, MINT)).toBe('storage-commit must preserve balance');
    expect(l.addBlock(at(fork(a), T0 + 1, { type: 'update', updates: { a: 'b' }, storageCharge: 5n, balance: MINT - 5n })).error).toMatch(/storageCharge/);
    const poor = open(T0);
    send(poor, a, MINT - 3n * F31 + 1n);
    expect(holder(a, poor).addBlock(at(fork(poor), T0 + 5000, { type: 'storage-commit', storedBytes: 31 * GB, storage: { publishRoot: ROOT, fileCount: 1 }, balance: 0n })).error).toMatch(/does not cover/);
  });

  it('a light claim refuses it too, and storedBytes moves on a commit only', () => {
    const a = open(T0), b = open(T0);
    commit(a, T0 + 1, 31 * GB);
    const s = at(a, T0 + 2, { type: 'send', recipient: pub(b), amount: 5n, storageCharge: 7n }, -12n);
    expect(verifyPacket(buildPacketFromChain(a.blocks, s.hash)!, pub(b), testIdentityPolicy('testnet')).reason).toMatch(/storageCharge/);
    const c = open(T0); commit(c, T0 + 1, 31 * GB);
    expect(holder(c).addBlock(at(fork(c), T0 + 2, { type: 'update', updates: { a: 'b' }, storedBytes: 1 })).error).toBe('storedBytes changes only on a storage-commit');
    expect(() => encodeBlock({ ...c.blocks[0]!, storedBytes: 5 })).toThrow(BlockCodecError);
  });
});

describe('three days of grace', () => {
  it('are not bought with credit nobody has shown: forged UNIT would store anything, again and again', () => {
    const a = open(T0), b = open(T0);
    send(a, b, MINT);
    at(a, T0 + 2000, { type: 'receive', sourceHash: 'cd'.repeat(32), amount: 10n ** 15n }, 10n ** 15n);
    for (let t = T0 + 10_000; t < T0 + 9 * DAY; t += 3 * DAY) {
      commit(a, t, 800_000 * GB);
      const s = storageLockOf(a.blocks)!;
      expect(s.overSince).toBeUndefined();
      expect(coveredUntil(s)).toBeLessThan(t);
      commit(a, t + 1, GB);
      checkpointAt(a, holder(a, b), t + 2, {}, { reserved: 0, locked: 0n });       // the forged credit is still in what this leaves
    }
  });
  it('are, with what a checkpoint or the opening vouched for, also after a payment came in', () => {
    const a = open(T0), b = open(T0), s = send(b, a, 1000n);
    at(a, T0 + 2000, { type: 'receive', sourceHash: s.hash, amount: 1000n }, 1000n);
    commit(a, T0 + 3000, 31 * GB);
    expect(storageLockOf(a.blocks)!.overSince).toBe(dayOf(T0));
  });
  it('a second commit paid with unshown credit takes the grace of the first', () => {
    const a = open(T0);
    send(a, open(T0), MINT - 100_000n);
    commit(a, T0 + 5001, 31 * GB);
    at(a, T0 + 5002, { type: 'receive', sourceHash: 'cd'.repeat(32), amount: 10n ** 15n }, 10n ** 15n);
    commit(a, T0 + 5003, 800_000 * GB);            // more than its own UNIT covers
    expect(storageLockOf(a.blocks)!.overSince).toBeUndefined();
  });
});

describe('whether the grace was paid for with shown credit', () => {
  it('is found in one pass exactly as the rule for a light claim finds it at each commit', () => {
    const rnd = random(77), seen = new Set<boolean>();
    for (let k = 0; k < 300; k++) {
      let balance = BigInt(rnd(3_000));
      const chain = [{ index: 0, type: 'open', hash: 'h0', balance, timestamp: T0 }] as unknown as Block[];
      for (let i = 1; i < 2 + rnd(12); i++) {
        const storageCharge = rnd(3) ? undefined : BigInt(rnd(900)), change = storageCharge !== undefined ? -storageCharge : BigInt(rnd(1200)) - 600n;
        balance = balance + change < 0n ? 0n : balance + change;
        chain.push({ index: i, type: storageCharge === undefined ? (change > 0n ? 'receive' : 'send') : 'storage-commit', hash: `h${i}`, balance, timestamp: T0 + i, storedBytes: 5 * GB, ...(storageCharge ? { storageCharge } : {}) } as unknown as Block);
      }
      if (!chain.some(b => b.type === 'storage-commit')) continue;
      const backed = chain.every((b, i) => i === 0 || !b.storageCharge || !lightBackingError(chain.slice(0, i + 1), 0n));
      expect(storageLockOf(chain)!.overSince !== undefined).toBe(backed);
      seen.add(backed);
    }
    expect(seen.size).toBe(2);
  });
});

describe('the lock', () => {
  it('that pays a day is the one of the last checkpoint of a day before, whatever came since', () => {
    const a = open(T0), day = dayOf(T0);
    commit(a, T0 + 1, 31 * GB);
    lock(a, T0 + 2, 31 * GB, 90n * F31);
    lock(a, T0 + 5 * DAY, 31 * GB, 40n * F31);
    expect([day, day + 1, day + 5, day + 6].map(d => lockOn(a.blocks, d)?.locked)).toEqual([undefined, 90n * F31, 90n * F31, 40n * F31]);
  });

  it('goes in from the balance, drains by the day whatever else is written, and comes out down to a month', () => {
    const a = open(T0);
    commit(a, T0 + 1, 31 * GB);
    const before = head(a).balance;
    lock(a, T0 + 2, 31 * GB, 100n * F31);
    expect(head(a).balance).toBe(before - 100n * F31);
    for (let d = 1; d <= 9; d++) at(a, T0 + d * DAY, { type: 'update', updates: { d: String(d) } });
    const on10 = checkpointAt(a, holder(a), T0 + 10 * DAY, {}, { reserved: 31 * GB, locked: 30n * F31 });
    const s = checkpointFromHex(on10.checkpoint!).statement;
    expect([s.left, s.locked]).toEqual([90n * F31, 30n * F31]);
    expect(head(a).balance).toBe(before - 40n * F31);          // ten days gone, thirty still in
    holder(a);
  });

  it('no cosigners can move it otherwise: too little drained, more than there is, a month not kept, a balance of its own', () => {
    const a = open(T0);
    commit(a, T0 + 1, 31 * GB);
    lock(a, T0 + 2, 31 * GB, 100n * F31);
    const ts = T0 + 10 * DAY, left = 90n * F31;
    expect(forged(a, ts, {})).toBeUndefined();
    expect(forged(a, ts, { left: left + 1n, locked: left + 1n })).toMatch(/lock has left/);
    expect(forged(a, ts, { left: left + F31, locked: left })).toMatch(/lock has left/);
    expect(forged(a, ts, { locked: 30n * F31 - 1n })).toMatch(/takes back what is stored for/);
    expect(forged(a, ts, { locked: 0n, reserved: 0 })).toMatch(/reserves less than is stored/);
    expect(forged(a, ts, { locked: left + head(a).balance + 1n }, 0n)).toBeTruthy();
    expect(forged(a, ts, { locked: 40n * F31 }, head(a).balance + 60n * F31)).toMatch(/not what its statement leaves/);
    expect(forged(a, ts, { paid: 5n })).toMatch(/for no new period/);
    expect(forged(a, ts, { paid: 5n, paidThrough: payPeriodOf(dayOf(ts)) })).toMatch(/not yet closed/);
    expect(forged(a, ts, { paid: 5n, paidThrough: payPeriodOf(dayOf(ts)) - 1 })).toBeUndefined();   // the cosigners' word, as the UBI is
  });

  it('pending credit cannot be locked: it could come back as good UNIT', () => {
    const a = open(T0);
    append(a, { type: 'receive', sourceHash: 'cd'.repeat(32), amount: 10n ** 9n, balance: MINT + 10n ** 9n });
    commit(a, T0 + 5000, 31 * GB);
    const free = head(a).balance - 10n ** 9n;
    expect(forged(a, T0 + 6000, { reserved: 31 * GB, locked: free + 1n })).toMatch(/locks more than/);
    expect(forged(a, T0 + 6000, { reserved: 31 * GB, locked: free })).toBeUndefined();
  });

  it('a delete gives the days not begun back, and dated back it skips nothing: the days are counted by checkpoints', () => {
    const honest = open(T0), liar = open(T0);
    for (const c of [honest, liar]) { commit(c, T0 + 1, 31 * GB); lock(c, T0 + 2, 31 * GB, 100n * F31); }
    commit(honest, T0 + 60 * DAY, 0);
    commit(liar, T0 + 2, 0);                                  // written on day 60, dated on day 0
    for (const c of [honest, liar]) lock(c, T0 + 60 * DAY, 0, 0n);
    expect(head(honest).balance).toBe(MINT - 63n * F31);
    expect(head(liar).balance).toBe(head(honest).balance);
    holder(honest, liar);
  });

  it('one that ran dry with nothing to refill it still reserves what it did, and a recipient that holds no chain of it takes its checkpoint and what it sends', () => {
    const a = open(T0), b = open(T0);
    commit(a, T0 + 1, 10 * GB);
    const l1 = holder(a), all = head(a).balance;
    checkpointAt(a, l1, T0 + DAY, {}, { reserved: 12 * GB, locked: 30n * dayFee(12 * GB) });
    expect(all).toBeGreaterThan(0n);
    checkpointAt(a, holder(a), T0 + 50 * DAY);                              // no wish: it keeps what was reserved, over an empty lock
    expect(storageLockOf(a.blocks)?.lock).toMatchObject({ locked: 0n, bytes: 12 * GB });
    const s = at(a, T0 + 50 * DAY + 5, { type: 'send', recipient: pub(b), amount: 5n }, -5n), packet = buildPacketFromChain(a.blocks, s.hash)!;
    expect(verifyPacket(packet, pub(b), testIdentityPolicy('testnet'))).toEqual({ ok: true });
  });

  it('a second pay period collected twice, or backwards, is refused; a device collects nothing', () => {
    const a = open(T0), p = payPeriodOf(dayOf(T0 + 70 * DAY)) - 1;
    checkpointAt(a, holder(a), T0 + 70 * DAY, { paid: 9n, paidThrough: p });
    expect(head(a).balance).toBe(MINT + 9n);
    expect(forged(a, T0 + 71 * DAY, { paid: 9n })).toMatch(/for no new period/);
    expect(forged(a, T0 + 71 * DAY, { paidThrough: p - 1 })).toMatch(/backwards/);
    const d = sub(a, 'phone', T0 + 71 * DAY), l = holder(a, d);
    const st = { ...l.checkpointStatement(pub(d), undefined, undefined, T0 + 72 * DAY)!, paid: 9n, paidThrough: p };
    const b = append(d, { type: 'checkpoint', balance: balanceAfter(st), checkpoint: checkpointToHex({ statement: st, cosigs: TEST_ATTESTERS.map(k => cosign(st, k, T0 + 72 * DAY)) }) }, DAY);
    expect(l.addBlock(b).error).toMatch(/a sub-account collects nothing/);
  });
});

describe('every order of arrival', () => {
  it('ends in the same balances and locks, with locks in the histories', () => {
    let locks = 0;
    for (let seed = 1; seed <= 4; seed++) {
      const w = buildWorld(seed, 80), blocks = w.chains.flatMap(c => c.blocks).map(b => decodeBlock(encodeBlock(b)));
      locks += w.count.lock ?? 0;
      const snap = (l: EngineLedger) => w.chains.map(c => [l.getAccountHead(pub(c))?.hash, l.getAccountBalance(pub(c)), l.storageStatus(pub(c), w.at)]);
      const rnd = random(seed + 50);
      for (let k = 0; k < 2; k++) {
        const order = blocks.map(b => [rnd(1e9), b] as const).sort((x, y) => x[0] - y[0]).map(x => x[1]), l = worldLedger();
        l.replayPersisted(order);
        expect(snap(l)).toEqual(snap(w.v));
      }
    }
    expect(locks).toBeGreaterThan(3);
  }, 60_000);
});

describe('until when it is paid, and what the owner writes', () => {
  const status = (c: Chain) => storageLockOf(c.blocks)!;

  it('the grace of what was added, then the days of the lock', () => {
    const a = open(T0), day = dayOf(T0);
    expect(coveredUntil(status(a))).toBeNull();
    commit(a, T0 + 1, 31 * GB);
    expect(coveredUntil(status(a))).toBe((day + GRACE_DAYS) * DAY);
    commit(a, T0 + DAY, 32 * GB);                             // more on top starts no new grace
    expect(coveredUntil(status(a))).toBe((day + GRACE_DAYS) * DAY);
    lock(a, T0 + DAY + 1, 32 * GB, 5n * dayFee(32 * GB) + 1n);
    expect(coveredUntil(status(a))).toBe((day + 1 + 5 + 1) * DAY);   // the rest of today, then five whole days
    commit(a, T0 + 2 * DAY, FREE_TIER_BYTES);
    expect(coveredUntil(status(a))).toBeNull();
  });

  it('a storer that grows a little every day writes a checkpoint a quarter at a time, and is never uncovered', () => {
    const a = open(T0);
    let written = 0;
    for (let d = 0; d < 300; d++) {
      const ts = T0 + d * DAY;
      commit(a, ts, Math.floor((3 + d / 30) * GB));           // 3 GB, and 1 GB more a month
      const plan = lockPlan(status(a), dayOf(ts), head(a).balance);
      if (plan?.due) { checkpointAt(a, holder(a), ts + 1, {}, plan.wish); written++; }
      expect(coveredUntil(status(a))!).toBeGreaterThan(ts + DAY);
    }
    expect(written).toBeLessThanOrEqual(12);                  // MEASURED: one a month or fewer, not one an upload
    holder(a);
  }, 60_000);

  it('a poor one locks what it has, every plan is one the rule accepts, and with nothing to spend it asks for nothing', () => {
    const rnd = random(9);
    let asked = 0;
    for (let i = 0; i < 400; i++) {
      const s = { lock: { locked: BigInt(rnd(400_000)), bytes: rnd(3) ? rnd(60) * GB : 0, day: 100 }, stored: rnd(4) ? rnd(60) * GB : 0 };
      const spend = BigInt(rnd(3) ? rnd(500_000) : 0), day = 100 + rnd(60), plan = lockPlan(s, day, spend);
      if (!plan) continue;
      asked++;
      const before = s.lock, next = { locked: plan.wish.locked, bytes: plan.wish.reserved, day };
      expect(lockErrorOf(before, next, spend, s.stored), JSON.stringify([s.stored, String(s.lock.locked), s.lock.bytes, day, String(spend), String(next.locked), next.bytes])).toBeNull();
      expect(plan.wish.reserved >= s.stored || s.stored <= FREE_TIER_BYTES).toBe(true);
    }
    expect(asked).toBeGreaterThan(200);
    expect(lockPlan({ lock: { locked: 0n, bytes: 0, day: 100 }, stored: 31 * GB }, 100, F31 - 1n)).toBeUndefined();
    expect(lockPlan({ lock: { locked: 0n, bytes: 0, day: 100 }, stored: GB }, 100, 10n ** 9n)).toBeUndefined();
    const low = { lock: { locked: BigInt(REFILL_DAYS) * F31, bytes: 31 * GB, day: 100 }, stored: 31 * GB };
    expect([lockPlan(low, 100, 10n ** 9n)!.due, lockPlan(low, 101, 10n ** 9n)!.due, lockPlan(low, 101, 0n)!.due]).toEqual([false, true, false]);
  });

  it('with less free it pays for the rest by reserving more, every plan is one the rule accepts, and only the device that wrote the commit does it', () => {
    const rnd = random(11), free = FREE_TIER_BYTES / 10;
    let asked = 0, poor = 0;
    for (let i = 0; i < 400; i++) {
      const s = { lock: { locked: BigInt(rnd(400_000)), bytes: rnd(3) ? rnd(60) * GB : 0, day: 100 }, stored: rnd(60) * GB };
      const spend = BigInt(rnd(500_000)), day = 100 + rnd(60), plan = lockPlan(whenFree(s, free), day, spend);
      if (!plan) continue;
      asked++;
      expect(lockErrorOf(s.lock, { locked: plan.wish.locked, bytes: plan.wish.reserved, day }, spend, s.stored), JSON.stringify([s.stored, String(s.lock.locked), s.lock.bytes, day, String(spend)])).toBeNull();
      // Without a month's fee for all of it, what was paid for before still is.
      if (s.stored > free && plan.wish.reserved - FREE_TIER_BYTES < s.stored - free) { poor++; expect([plan.wish.reserved, plan.wish.locked >= s.lock.locked - drained(s.lock, day)]).toEqual([Math.max(s.lock.bytes, s.stored), true]); }
    }
    expect(asked).toBeGreaterThan(200);
    expect(poor).toBeGreaterThan(10);
    const s = { lock: { locked: 0n, bytes: 0, day: 100 }, stored: FREE_TIER_BYTES / 2 };
    expect([coveredUntil(s), coveredUntil(whenFree(s, free))]).toEqual([null, 0]);
    expect([lockPlan(whenFree(s, free), 100, 10n ** 9n)!.due, lockPlan(whenFree(s, free), 100, 10n ** 9n, false)!.due]).toEqual([true, false]);
    // With too little for a month of all of it, a lock that still pays is neither cut nor given back.
    const G = FREE_TIER_BYTES / 10, poorly = (bytes: number, left: number, stored: number, more: number) => lockPlan(whenFree({ lock: { locked: BigInt(left) * dayFee(bytes), bytes, day: 100 }, stored }, free), 100, BigInt(more) * dayFee(bytes));
    expect(poorly(20 * G, 10, 12 * G, 15)!.wish).toEqual({ reserved: 20 * G, locked: 25n * dayFee(20 * G) });
    expect(poorly(14 * G, 20, 6 * G, 0)).toEqual({ wish: { reserved: 14 * G, locked: 20n * dayFee(14 * G) }, due: false });
    expect(poorly(0, 0, 6 * G, 0)).toBeUndefined();
    expect(whenFree({ ...s, stored: free }, free).stored).toBe(free);
    expect(whenFree(s, FREE_TIER_BYTES)).toBe(s);
  });

  it('the app\'s ledger writes both, refuses what cannot be paid for, and every block replays', async () => {
    const l = testLedger(), k = generateKeyPair(), now = Date.now();
    await l.openAccount(k.pub, k, { nullifier: 'nid-lock', attestations: attestAt(k.pub, deriveCommitment('nid-lock', k.pub)) });
    const poor = generateKeyPair();
    await l.openAccount(poor.pub, poor, { nullifier: 'nid-poor', attestations: attestAt(poor.pub, deriveCommitment('nid-poor', poor.pub)) });
    l.registerAccount({ username: 'k', pub: k.pub });
    expect((await l.createSend(poor.pub, k.pub, Number(MINT) - 1000, poor)).error).toBeUndefined();
    expect((await l.createStorageCommit(poor.pub, poor, { publishRoot: ROOT, storedBytes: 31 * GB, fileCount: 1 })).error).toMatch(/Not enough/);
    expect((await l.createStorageCommit(k.pub, k, { publishRoot: ROOT, storedBytes: 31 * GB, fileCount: 1 })).block!.storageCharge).toBe(3n * F31);
    expect(l.getAccountBalance(k.pub)).toBe(Number(MINT - 3n * F31));
    const wish: LockWish = lockPlan(storageLockOf(l.getAccountChain(k.pub))!, dayOf(now), BigInt(l.getAccountBalance(k.pub)))!.wish;
    const st = l.checkpointStatement(k.pub, undefined, undefined, now, { wish })!;
    const r = l.createCheckpoint(k.pub, k, st, TEST_ATTESTERS.map(a => cosign(st, a, Date.now())));
    expect(r.error).toBeUndefined();
    expect(l.getAccountBalance(k.pub)).toBe(Number(MINT - 3n * F31 - wish.locked));
    expect(l.storageStatus(k.pub)).toMatchObject({ storedBytes: 31 * GB, reservedBytes: wish.reserved, lockedMilli: wish.locked, lapsed: false });
    expect(l.storageStatus(k.pub, now + 100 * DAY)).toMatchObject({ lapsed: true, lockedMilli: 0n });
    expect(testLedger().replayPersisted(l.getAccountChain(k.pub)).failed).toBe(0);
  });
});
