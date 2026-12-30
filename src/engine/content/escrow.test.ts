import { describe, expect, it } from 'vitest';
import { chargedAt, closeRow, collectable, dayFee, dayLock, drained, keptOn, lockError, paidOn, paysFor, RATE_FROM, RATE_PLAIN, RATE_TO, RATE_TOP, rateOf, raiseFee, splitDay, SWAP_MILLI, type Lock } from './escrow.js';
import { GB_BYTES } from './storage-price.js';

const GB = GB_BYTES, lock = (locked: bigint, gb: number, day = 0): Lock => ({ locked, bytes: gb * GB, day });

describe('the lock', () => {
  it('costs 10 UNIT per GiB beyond the first and 30 days, rounded up by the day', () => {
    expect([dayFee(0), dayFee(GB), dayFee(GB + 1), dayFee(2 * GB), dayFee(31 * GB)]).toEqual([0n, 0n, 1n, 334n, 10_000n * 30n / 30n]);
  });

  it('pays day after day until it is empty, and its days add up to what has left it', () => {
    for (const locked of [0n, 1n, 9_999n, 10_000n, 25_001n, 10n ** 9n]) for (const n of [0, 1, 2, 3, 50]) {
      const l = lock(locked, 31, 7);
      let sum = 0n;
      for (let d = 0; d <= 7 + n; d++) sum += paidOn(l, d);
      expect(drained(l, 7 + n)).toBe(sum);
    }
  });

  it('what comes on top pays its days of grace at once, each time, and in pieces as much as whole', () => {
    expect([raiseFee(31 * GB, 61 * GB), raiseFee(61 * GB, 31 * GB), raiseFee(0, GB), raiseFee(5, 5)]).toEqual([30_000n, 0n, 0n, 0n]);
    let sum = 0n;
    for (let b = 31 * GB; b < 32 * GB; b += GB / 1024) sum += raiseFee(b, b + GB / 1024);
    expect(sum).toBe(raiseFee(31 * GB, 32 * GB));
  });

  it('a holder keeps what is paid for, what is on top for three days, and nothing for a lock run dry', () => {
    const l = lock(40_000n, 31, 10), on = (d: number, gb = 31, since?: number) => keptOn(l, d, gb * GB, since);
    expect([on(11), on(12), on(13)]).toEqual([true, true, false]);
    expect(keptOn(lock(40_001n, 31, 10), 13, 31 * GB)).toBe(false);          // a part of a day is not a day
    expect([on(11, 32, 10), on(12, 32, 10), on(12, 32, 9), on(11, 32)]).toEqual([true, true, false, false]);
    expect([keptOn(lock(0n, 0), 9, GB / 2), keptOn(lock(0n, 0), 9, 5 * GB, 7), keptOn(lock(0n, 0), 10, 5 * GB, 7)]).toEqual([true, true, false]);
  });

  it('reserves more than is stored only over a period\'s fee: it bounds what an owner lists, and whom it sends to the back', () => {
    const PB = 1024 ** 5, dry = lock(0n, 0, 5), F31 = dayLock(31 * GB), to = (locked: bigint, bytes: number): Lock => ({ locked, bytes, day: 10 });
    expect(lockError(dry, to(0n, PB), 10n ** 15n, 0)).toMatch(/reserves more/);
    expect(lockError(lock(3n, 0, 9), to(3n, 4e15), 0n, 0)).toMatch(/reserves more/);
    expect(lockError(dry, to(30n * F31 - 1n, 31 * GB), 10n ** 15n, 2 * GB)).toMatch(/reserves more/);
    expect(lockError(dry, to(30n * F31, 31 * GB), 10n ** 15n, 2 * GB)).toBeNull();
    expect(lockError(dry, to(0n, 31 * GB), 0n, 31 * GB)).toBeNull();          // what it stores, with nothing left to pay: it can still write one
  });

  it('pays for lines until the last whole day of its fee', () => {
    const F31 = dayLock(31 * GB), l: Lock = { locked: 5n * F31, bytes: 31 * GB, day: 10 };
    expect([10, 14, 15, 16].map(d => paysFor(l, d) / GB)).toEqual([31, 31, 31, 0]);
    expect([paysFor({ locked: 0n, bytes: 31 * GB, day: 10 }, 10), paysFor({ locked: 0n, bytes: GB / 2, day: 10 }, 10)]).toEqual([0, 0]);
    expect(paysFor({ locked: 10n ** 18n, bytes: 1024 ** 5, day: 10 }, 11)).toBe(2 ** 49);
  });

  it('adds what can be spent, takes back what is not stored for, and nothing else', () => {
    const l = lock(2_000_000n, 31), to = (locked: bigint, gb = 31, day = 10): Lock => lock(locked, gb, day), left = 1_800_000n;
    expect(lockError(l, to(left), 0n, 31 * GB)).toBeNull();
    expect(lockError(l, to(left + 5n), 5n, 31 * GB)).toBeNull();
    expect(lockError(l, to(left + 6n), 5n, 31 * GB)).toMatch(/more than/);
    expect(lockError(l, to(left + 1n), -5n, 31 * GB)).toMatch(/more than/);
    expect(lockError(l, to(600_000n), 0n, 31 * GB)).toBeNull();
    expect(lockError(l, to(599_999n), 0n, 31 * GB)).toMatch(/takes back/);
    expect(lockError(l, to(0n, 1), 0n, 31 * GB)).toBeNull();                         // everything deleted: all the days not begun
    expect(lockError(lock(20_000n, 31), to(0n), 0n, 31 * GB)).toBeNull();              // run dry: nothing is owed
    expect(lockError(l, to(left, 31, -1), 0n, 31 * GB)).toBe('malformed');
    expect(lockError(l, to(-1n, 1), 0n, 31 * GB)).toBe('malformed');
  });
});

describe('the rate', () => {
  it('rises evenly from the plain fee to twice that, and is the plain one while nobody can say how full it is', () => {
    expect([undefined, 0, RATE_FROM, 75, RATE_TO, 100].map(rateOf)).toEqual([RATE_PLAIN, RATE_PLAIN, RATE_PLAIN, 150, RATE_TOP, RATE_TOP]);
    for (let f = 1; f <= 100; f++) expect(rateOf(f)).toBeGreaterThanOrEqual(rateOf(f - 1));
  });
  it('charges of what the lock paid never more than that, nor less than the plain fee', () => {
    for (const bytes of [GB + 1, 2 * GB, 31 * GB, 7e12]) {
      const paid = dayLock(bytes);
      expect([chargedAt(paid, RATE_PLAIN), chargedAt(paid, RATE_TOP), chargedAt(paid, 0), chargedAt(paid, 9_999)]).toEqual([dayFee(bytes), paid, dayFee(bytes), paid]);
    }
    for (const paid of [0n, 1n, 3n]) for (let r = RATE_PLAIN; r <= RATE_TOP; r++) expect(chargedAt(paid, r) <= paid && chargedAt(paid, r) * 2n >= paid).toBe(true);
  });
});

describe('a closed day', () => {
  it('each holder a tenth of the fee for all the bytes, the rest back', () => {
    const s = splitDay(10_000n, 100, [{ holder: 'a', bytes: 100 }, { holder: 'b', bytes: 50 }]);
    expect(s).toEqual({ earned: new Map([['a', 1_000n], ['b', 500n]]), back: 8_500n });
    expect(splitDay(10_000n, 100, [], [{ holder: 'c', bytes: 100 }]).earned.get('c')).toBe(1_000n);
    expect(splitDay(10_000n, 0, [])).toEqual({ earned: new Map(), back: 10_000n });
  });

  it('a friend with a large line gets all there is and never more, and a stand-in only what is left', () => {
    const s = splitDay(10_000n, 100, [{ holder: 'a', bytes: 1_000 }], [{ holder: 'c', bytes: 100 }]);
    expect([s.earned.get('a'), s.earned.get('c'), s.back]).toEqual([10_000n, undefined, 0n]);
    expect(() => splitDay(10_000n, 100, [{ holder: 'a', bytes: 1_000 }, { holder: 'b', bytes: 1 }])).toThrow();
    for (const paid of [0n, 1n, 7n, 9_999n]) for (const bytes of [1, 33, 600]) {
      const d = splitDay(paid, 77, [{ holder: 'a', bytes }, { holder: 'a', bytes: 5 }, { holder: 'b', bytes: 77 }]);
      expect([...d.earned.values()].reduce((x, y) => x + y, d.back)).toBe(paid);
    }
  });
});

describe('closing a person\'s period', () => {
  it('a tenth of what was earned beyond the own storing is burned: ten held pay for one stored', () => {
    expect(closeRow(10_000n, 10_000n, 5n)).toEqual({ row: { earned: 10_000n, back: 5n }, burned: 0n });
    expect(closeRow(10_000n, 0n, 0n)).toEqual({ row: { earned: 9_000n, back: 0n }, burned: 1_000n });
    expect(closeRow(10_000n, 4_000n, 0n)).toEqual({ row: { earned: 9_400n, back: 0n }, burned: 600n });
    expect(closeRow(1n, 0n, 0n)).toEqual({ row: { earned: 0n, back: 0n }, burned: 1n });           // dust is burned, never made
    expect(closeRow(2n * SWAP_MILLI, 2n * SWAP_MILLI, 0n)).toEqual({ row: { earned: 2n * SWAP_MILLI - SWAP_MILLI / 10n, back: 0n }, burned: SWAP_MILLI / 10n });   // past ten gigabytes the swap is burned from
    expect(closeRow(3n, 10n, 0n)).toEqual({ row: { earned: 3n, back: 0n }, burned: 0n });
  });
});

describe('collecting', () => {
  const rows = new Map([[3, { earned: 5n, back: 1n }], [4, { earned: 7n, back: 0n }], [6, { earned: 100n, back: 0n }]]), of = (p: number) => rows.get(p);
  it('each closed period once, in order, never past one that is not signed', () => {
    expect(collectable(2, 7, of)).toEqual({ paid: 13n, through: 4 });
    expect(collectable(4, 7, of)).toEqual({ paid: 0n, through: 4 });
    expect(collectable(3, 5, of)).toEqual({ paid: 7n, through: 4 });
    expect(collectable(5, 6, of)).toEqual({ paid: 0n, through: 5 });
    expect(collectable(-1, 16, of, 12)).toEqual({ paid: 7n, through: 4 });               // period 3 is more than twelve back
  });
});
