import { describe, it, expect } from 'vitest';
import {
  accruedStorageCharge, storageChargeAt, coveredUntil, coveredFiles, storedBytesOf, chargeableBytes,
  STORAGE_CHARGE_MILLI_PER_GB_PERIOD, storageChargePeriodMs,
} from './storage-charge.js';
import { FREE_TIER_BYTES, GB_BYTES, MINT_MILLI_PER_GB_SERVED } from './storage-settlement.js';

/**
 * The D2 storage charge, in the units it is denominated in (milli-UNIT,
 * GiB, the settlement period). Independent denomination (DECISIONS.md D7):
 * 1 GiB over the tier for one period must cost what serving 10 GiB mints.
 */
const P = storageChargePeriodMs();
const GB = GB_BYTES;

describe('accruedStorageCharge', () => {
  it('charges nothing within the free tier, however long', () => {
    expect(accruedStorageCharge({ storedBytes: FREE_TIER_BYTES, fromTs: 0, toTs: 1_000 * P })).toBe(0n);
  });

  it('charges 1 GiB over the tier for one period what serving 10 GiB mints', () => {
    const charge = accruedStorageCharge({ storedBytes: FREE_TIER_BYTES + GB, fromTs: 0, toTs: P });
    expect(charge).toBe(BigInt(10 * MINT_MILLI_PER_GB_SERVED));
    expect(charge).toBe(10_000n);
    expect(STORAGE_CHARGE_MILLI_PER_GB_PERIOD).toBe(10_000);
  });

  it('is linear in time and bytes', () => {
    const base = { storedBytes: FREE_TIER_BYTES + 3 * GB, fromTs: 1_000 };
    expect(accruedStorageCharge({ ...base, toTs: 1_000 + 2 * P })).toBe(60_000n);
    expect(accruedStorageCharge({ ...base, toTs: 1_000 + P / 2 })).toBe(15_000n);
  });

  it('rounds UP: one byte over for one millisecond still costs a milli-UNIT', () => {
    expect(accruedStorageCharge({ storedBytes: FREE_TIER_BYTES + 1, fromTs: 0, toTs: 1 })).toBe(1n);
  });

  it('is exact past 2^53 intermediate values (a petabyte for ten years)', () => {
    const pb = 1024 * 1024 * GB;
    const ten = accruedStorageCharge({ storedBytes: FREE_TIER_BYTES + pb, fromTs: 0, toTs: 120 * P });
    expect(ten).toBe(BigInt(1024 * 1024) * 10_000n * 120n);
  });

  it('never charges for time running backwards or standing still', () => {
    expect(accruedStorageCharge({ storedBytes: 10 * GB, fromTs: 5, toTs: 5 })).toBe(0n);
    expect(accruedStorageCharge({ storedBytes: 10 * GB, fromTs: 5, toTs: 4 })).toBe(0n);
  });
});

describe('storageChargeAt — the consensus rule', () => {
  const parent = (balance: bigint, storedBytes?: number) => ({ type: 'update', timestamp: 0, balance, storedBytes });

  it('is the accrual since the parent at the parent\'s storage state', () => {
    expect(storageChargeAt(parent(10n ** 9n, FREE_TIER_BYTES + GB), P)).toBe(10_000n);
  });

  it('is capped at the parent\'s balance — never debt', () => {
    expect(storageChargeAt(parent(7n, FREE_TIER_BYTES + GB), P)).toBe(7n);
    expect(storageChargeAt(parent(0n, FREE_TIER_BYTES + GB), P)).toBe(0n);
  });

  it('an open block carries no storage state, whatever it says', () => {
    expect(storedBytesOf({ type: 'open', storedBytes: 50 * GB })).toBe(0);
    expect(storageChargeAt({ type: 'open', timestamp: 0, balance: 10n ** 9n, storedBytes: 50 * GB }, P)).toBe(0n);
  });

  it('splitting the time into many blocks never charges less than one block for all of it', () => {
    const stored = FREE_TIER_BYTES + 7 * GB + 12345;
    const whole = storageChargeAt({ type: 'update', timestamp: 0, balance: 10n ** 12n, storedBytes: stored }, P);
    let split = 0n; let ts = 0; const n = 997;
    for (let i = 1; i <= n; i++) {
      const next = Math.floor((i * P) / n);
      split += storageChargeAt({ type: 'update', timestamp: ts, balance: 10n ** 12n, storedBytes: stored }, next);
      ts = next;
    }
    expect(split).toBeGreaterThanOrEqual(whole);
    expect(split - whole).toBeLessThan(BigInt(n));
  });
});

describe('coveredUntil', () => {
  it('is null within the free tier (never charged)', () => {
    expect(coveredUntil({ balance: 0n, ts: 0, storedBytes: FREE_TIER_BYTES })).toBeNull();
  });

  it('is the last instant the balance pays for, exactly', () => {
    const args = { balance: 123_457n, ts: 1_000, storedBytes: FREE_TIER_BYTES + 3 * GB + 99 };
    const until = coveredUntil(args)!;
    const at = (t: number) => accruedStorageCharge({ storedBytes: args.storedBytes, fromTs: args.ts, toTs: t });
    expect(at(until)).toBeLessThanOrEqual(args.balance);
    expect(at(until + 1)).toBeGreaterThan(args.balance);
  });

  it('a zero balance above the tier is lapsed from the head on', () => {
    expect(coveredUntil({ balance: 0n, ts: 500, storedBytes: 2 * GB })).toBe(500);
  });

  it('1M UNIT covers 100 GB for over 80 years (D5: not a concern)', () => {
    const until = coveredUntil({ balance: 10n ** 9n, ts: 0, storedBytes: 100 * GB })!;
    expect(until / (365 * 24 * 3600_000)).toBeGreaterThan(80);
  });
});

describe('coveredFiles — custody follows coverage', () => {
  const files = [
    { cid: 'a', sizeBytes: 600 * 1024 * 1024 },
    { cid: 'b', sizeBytes: 400 * 1024 * 1024 },
    { cid: 'c', sizeBytes: 5 * GB },
    { cid: 'd', sizeBytes: 1 },
  ];

  it('covers everything while paid', () => {
    expect([...coveredFiles(files, false)]).toEqual(['a', 'b', 'c', 'd']);
  });

  it('once lapsed, only the free prefix in priority order', () => {
    // d is tiny but sits after c: the prefix is positional, as one sum proof shows it.
    expect([...coveredFiles(files, true)]).toEqual(['a', 'b']);
  });

  it('chargeable bytes are what lies beyond the free tier', () => {
    expect(chargeableBytes(FREE_TIER_BYTES - 1)).toBe(0);
    expect(chargeableBytes(FREE_TIER_BYTES + 5)).toBe(5);
  });
});
