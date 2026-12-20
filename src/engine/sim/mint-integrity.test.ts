import { describe, it, expect } from 'vitest';
import {
  forgeSettlements, taperBypass, attackYieldPerPeriod, creditToUnits, backdatingMultiplier,
  muteBudgetBytes, dilution, measureEvidence, settleBlockBytes, newcomerStats,
  derivedCeilingBreakEvenPrice, budgetTradeoff, MB, GB, TB, type Attacker,
} from './mint-integrity.js';
import { DEFAULT_FLEET } from './reward-formula.js';
import { HEAVY_READER_MONTHLY_BYTES } from './reader-concentration.js';
import { collusionCeilingBytes } from '../content/read-receipts.js';

/**
 * Stream B findings, pinned. Each `it` names the hypothesis it tests and the
 * direction a change to the shipping rules would flip it. The forged blocks are
 * real P-256-signed objects run through the SHIPPING `ProviderLedger.validate`,
 * so a validator change flips the H-B1 block below — R0 flipped it (2026-12-19).
 */

/** Signup grant in milli-UNIT: VERIFICATION_MINT_AMOUNT = 1,000,000 UNIT (literal; src/core is app-layer). */
const SIGNUP_GRANT_MILLI = 1_000_000 * 1000;
const home = DEFAULT_FLEET.find(f => f.name === 'home server')!;
const HOME_UNITS = creditToUnits(home.bytesServed);   // ASSUMED volume → 100 UNIT/period

describe('H-B1 under R0: the forgery that minted 12.6M UNIT is refused (DECISIONS 2026-12-19, D1)', () => {
  // Before R0 the first case was accepted 20 times and minted > 12 signup grants.
  const SAFE_PER_BLOCK = Math.floor(Number.MAX_SAFE_INTEGER / 40);

  it('refuses the 20 back-to-back settles from an unregistered provider at the first block', () => {
    const r = forgeSettlements({ readerKeys: 3, blocks: 20, bytesPerReceiptPerBlock: SAFE_PER_BLOCK });
    expect(r.providerRegistered).toBe(false);
    expect(r.accepted).toBe(0);
    expect(r.mintedMilli).toBe(0);
    expect(r.firstError).toMatch(/not a registered storage provider/);
  });

  it('registered, it settles ONE block per real period: the second at the same timestamp is refused', () => {
    const r = forgeSettlements({ readerKeys: 3, blocks: 20, bytesPerReceiptPerBlock: SAFE_PER_BLOCK, register: true });
    expect(r.accepted).toBe(1);
    expect(r.firstError).toMatch(/not the period of its timestamp/);
    expect(r.mintedMilli).toBeLessThan(SIGNUP_GRANT_MILLI);
  });

  it('refuses a receipt counter past 2^53 — the 1e300 receipt that minted 5.6e291 milli-UNIT', () => {
    const r = forgeSettlements({ readerKeys: 3, blocks: 1, bytesPerReceiptPerBlock: 1e300, register: true });
    expect(r.accepted).toBe(0);
    // Refused by validate() (counters), or — as now — before signing: the claimed
    // mint takes the balance past what the block codec carries (2^128).
    expect(r.firstError).toMatch(/safe non-negative integers|bigint in \[0, 2\^128\)/);
  });

  it('with two bare keys it is refused — the floor still counts keys, not humans (H-B2)', () => {
    const r = forgeSettlements({ readerKeys: 2, blocks: 1, bytesPerReceiptPerBlock: GB, register: true });
    expect(r.accepted).toBe(0);
    expect(r.firstError).toMatch(/distinct reader/);
  });

  it('STILL OPEN until T5 (D0): a chain dated from 1970 walks one settle per past period', () => {
    const r = forgeSettlements({ readerKeys: 3, blocks: 20, bytesPerReceiptPerBlock: GB, register: true, now: 0, stepPeriods: true });
    expect(r.accepted).toBe(20);
    expect(r.firstError).toBeNull();
  });
});

describe('Q5a: the reader-side repeat rule binds only honest readers', () => {
  it('a colluder signing every re-read out-credits the honest client 100× on 100 re-reads', () => {
    const t = taperBypass({ fileBytes: 10 * MB, reads: 100 });
    expect(t.honestCredited).toBe(10 * MB);   // one paid read per file per window (#69; was ≤ 2× under the ½ taper)
    expect(t.ratio).toBe(100);
    // A receipt names no file, so validate() cannot tell these two apart —
    // and, per H-B1, the colluder need not even claim a multiple of a real read.
  });

  it('a per-file log in the block would cost O(files) — 10,000 files ≈ 700 KB per reader', () => {
    const ev = measureEvidence();
    expect(10_000 * ev.taperLogEntry).toBeGreaterThan(600_000);
  });
});

describe('H-B2 FALSIFIED: counting humans prices ENTRY, not VOLUME', () => {
  const a: Attacker = { humans: 1, keysPerHuman: 3, heldBytes: TB, providers: 5 };
  it('personhood-only leaves the per-period mint unbounded', () => {
    expect(attackYieldPerPeriod('personhood-only', a).creditedBytesPerPeriod).toBe(Infinity);
  });
  it('and on testnet (FACE_MAX 3) one face still clears a 3-reader floor', () => {
    expect(attackYieldPerPeriod('personhood-only', a, { accountsPerFace: 3 }).humansToEnter).toBe(1);
    expect(attackYieldPerPeriod('personhood-only', a, { accountsPerFace: 1 }).humansToEnter).toBe(3);
  });
});

describe('H-B3 FALSIFIED: a held-bytes ceiling + custody bounds the mint by DISK, which is cheap', () => {
  const a: Attacker = { humans: 1, keysPerHuman: 1, heldBytes: TB, providers: 1 };
  it('one human with 1 TB mints ~100× what an honest home server earns', () => {
    const u = creditToUnits(attackYieldPerPeriod('derived-ceiling', a).creditedBytesPerPeriod);
    expect(u).toBe(10_240);                       // DERIVED: 1 TB × 1 paid read per file × 10 windows (was 20,480 under the ½ taper)
    expect(u / HOME_UNITS).toBeGreaterThan(100);
    // Agrees exactly with the shipping statement of the same bound.
    expect(collusionCeilingBytes({ identities: 1, heldBytes: TB, windowsPerPeriod: 10 })).toBe(10 * TB);
  });
  it('profitable at any UNIT price above ~$0.00012 (disk ASSUMED $15/TB/yr)', () => {
    // DERIVED; doubled from ~$0.00006 when #69 was enforced exactly (2026-12-20).
    expect(derivedCeilingBreakEvenPrice({ heldBytes: TB, humans: 1 })).toBeCloseTo(1.2e-4, 5);
    // Sensitivity: 10× dearer disk still breaks even near a thousandth of a dollar.
    expect(derivedCeilingBreakEvenPrice({ heldBytes: TB, humans: 1, diskCostPerTBPeriod: 12.3 })).toBeLessThan(1.5e-3);
  });
  it('and custody in validate() is infeasible with whole 8 MB chunks (~370 MB/block), feasible only with sub-chunk leaves', () => {
    const ev = measureEvidence();
    expect(ev.custodyChallengesFor90pctLiarAt99).toBe(44);
    expect(settleBlockBytes('derived-ceiling', ev, { readers: 256, chainLen: 64 })).toBeGreaterThan(300e6);
    expect(settleBlockBytes('derived-ceiling', ev, { readers: 256, chainLen: 64, amortisedOpens: true, subChunkLeaf: 1024 }))
      .toBeLessThan(400_000);
  });
});

describe('H-B4: a per-HUMAN budget spent on the reader chain bounds the ring by humans × B', () => {
  const ring: Attacker = { humans: 2, keysPerHuman: 3, heldBytes: 100 * TB, providers: 10 };
  it('is independent of keys, disk and provider count', () => {
    const y = attackYieldPerPeriod('human-budget', ring, { budgetBytes: 300 * GB });
    expect(creditToUnits(y.creditedBytesPerPeriod)).toBe(600);
    const more = attackYieldPerPeriod('human-budget', { ...ring, keysPerHuman: 30, heldBytes: 0, providers: 100 }, { budgetBytes: 300 * GB });
    expect(more.creditedBytesPerPeriod).toBe(y.creditedBytesPerPeriod);
  });
  it('but the same budget carried only in receipts multiplies by providers', () => {
    const y = attackYieldPerPeriod('human-budget-in-receipt', ring, { budgetBytes: 300 * GB });
    expect(creditToUnits(y.creditedBytesPerPeriod)).toBe(6_000);
  });
  it('every per-period bound is ×691 if a fresh account can backdate its open block (needs stream C)', () => {
    expect(backdatingMultiplier(Date.UTC(2026, 8, 26))).toBe(691);
  });
});

describe('H-B5 FALSIFIED: the old mute criterion cannot coexist with paying honest heavy reading', () => {
  it('the budget that keeps a year of wash yield under the free tier is ~840 MB — 1/365 of a heavy reader', () => {
    const b = muteBudgetBytes(1);
    expect(b / MB).toBeCloseTo(841.6, 0);
    expect(HEAVY_READER_MONTHLY_BYTES / b).toBeGreaterThan(350);
  });
  it('trade-off: B = 30 GB caps a colluder at 30 UNIT/period and still pays 10% of a heavy month', () => {
    const t = budgetTradeoff(30 * GB, HEAVY_READER_MONTHLY_BYTES);
    expect(t.attackerUnitsPerHumanPeriod).toBe(30);
    expect(t.honestCoverage).toBeCloseTo(0.1, 5);
    expect(t.yearOfWashVsFreeTier).toBeGreaterThan(30);   // still far above the old mute line
  });
  it('dilution: at B = 300 GB, 1% colluders add ~30% to an honest 10 GB/human mint; 5% more than double it', () => {
    const d = (x: number, b: number) => dilution({ colluderFraction: x, budgetBytes: b, honestCreditPerHumanBytes: 10 * GB });
    expect(d(0.01, 300 * GB)).toBeCloseTo(0.303, 2);
    expect(d(0.05, 300 * GB)).toBeGreaterThan(1);
    expect(d(0.05, 30 * GB)).toBeLessThan(0.2);
  });
});

describe('evidence sizes (MEASURED canonical bytes)', () => {
  const ev = measureEvidence();
  it('a full settle block today is ~105 KB, not the ~50 KB its comment states', () => {
    expect(ev.receiptEnvelope).toBeGreaterThan(350);
    expect(ev.settleBlockFull).toBeGreaterThan(100_000);
  });
  it('reader personhood adds an open block (~1.3 KB) per reader unless amortised on the provider chain', () => {
    expect(ev.openBlock2Attesters).toBeGreaterThan(1_000);
    const full = settleBlockBytes('personhood-only', ev, { readers: 256, chainLen: 64 });
    const amort = settleBlockBytes('personhood-only', ev, { readers: 256, chainLen: 64, amortisedOpens: true });
    expect(full / amort).toBeGreaterThan(2);
  });
});

describe('Principle 1: an honest newcomer still reaches a payable settlement', () => {
  // ASSUMED volumes from DEFAULT_FLEET (laptop 5 GB/period, phone 200 MB) at 20 MB/read.
  const laptop = { readsPerDay: 8.5, bytesPerRead: 20 * MB };
  const phone = { readsPerDay: 1 / 3, bytesPerRead: 20 * MB };
  it('today: a laptop within one period; the 64 MB threshold, not the reader floor, decides it', () => {
    const f1 = newcomerStats({ ...laptop, floor: 1, mode: 'receipts' });
    const f3 = newcomerStats({ ...laptop, floor: 3, mode: 'receipts' });
    expect(f1.unpaid).toBe(0);
    expect(f3.max).toBeLessThanOrEqual(31);
    expect(f3.mean).toBeCloseTo(f1.mean, 5);
  });
  it('the floor DOES bind for large reads (200 MB): 3 readers wait longer than 1', () => {
    const big = { readsPerDay: 0.2, bytesPerRead: 200 * MB };
    const f1 = newcomerStats({ ...big, floor: 1, mode: 'receipts' });
    const f3 = newcomerStats({ ...big, floor: 3, mode: 'receipts' });
    expect(f3.mean).toBeGreaterThan(f1.mean + 5);
  });
  it('reader-chain credit costs about one extra period of latency, and nobody is locked out', () => {
    const today = newcomerStats({ ...laptop, floor: 1, mode: 'receipts' });
    const credit = newcomerStats({ ...laptop, floor: 1, mode: 'reader-credit' });
    expect(credit.unpaid).toBe(0);
    expect(credit.mean - today.mean).toBeGreaterThan(10);
    expect(credit.max).toBeLessThanOrEqual(62);
    const phoneCredit = newcomerStats({ ...phone, floor: 1, mode: 'reader-credit' });
    expect(phoneCredit.unpaid).toBe(0);
    expect(phoneCredit.max).toBeLessThan(100);
  });
});
