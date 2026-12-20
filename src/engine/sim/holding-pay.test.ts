import { describe, it, expect } from 'vitest';
import {
  GB, PERIOD_MS, WINDOWS_PER_PERIOD, PRICE_MILLI_PER_GB_PERIOD, RULES, SWEEP_GIB, HOLDER_MIX, IDLE_CHARGE,
  coalitionPeriod, soundnessTable, holdingSupplyFlow, breakEvenBurnPermille, holderRateMilliPerGB,
  freeTierPlacement, freeOnlyByteShare, absentOwner, earlyClaimGap, ringYield,
  type HoldingRule, type AdmissionRule,
} from './holding-pay.js';
import { MINT_AMOUNT } from '../core/block.js';
import { SUPPLY_MIX } from './storage-burn.js';

/* eslint-disable no-console */

/**
 * D22 — paying for holding. Hypotheses H-22a…f are stated in holding-pay.ts;
 * each block below is one of them. Run with --reporter=verbose for the tables
 * (docs/research/2026-12-21/D22-paying-for-holding.md quotes them).
 */

const unit = (milli: bigint): string => {
  const neg = milli < 0n;
  const a = neg ? -milli : milli;
  return `${neg ? '-' : ''}${a / 1000n}.${String(a % 1000n).padStart(3, '0')}`;
};
const transfer = (burnPermille: number, freeTier: 'unpaid' | 'minted' = 'unpaid'): HoldingRule => ({ kind: 'transfer', burnPermille, freeTier });

describe('D22 denominations — independent of the code under test (DECISIONS D7)', () => {
  it('the price is 10 UNIT per GiB per 30 days and a file is paid 10 times a period', () => {
    expect(PRICE_MILLI_PER_GB_PERIOD).toBe(10_000);
    expect(PERIOD_MS).toBe(30 * 24 * 3600 * 1000);
    expect(WINDOWS_PER_PERIOD).toBe(10);
  });
});

describe('H-22a — a transfer is sound from holding alone, for every split', () => {
  it('no coalition of 1–30 humans nets a positive holding-only amount (any size, placement, free tier or not)', () => {
    for (const burn of [0, 100, 250, 500, 750, 900, 1000]) {
      for (let k = 1; k <= 30; k++) {
        for (const g of SWEEP_GIB) {
          for (const freeTier of [true, false]) {
            for (const placement of ['attacker', 'honest'] as const) {
              const r = coalitionPeriod({ rule: transfer(burn), k, storedBytesEach: g * GB, freeTier, placement, reads: 'none' });
              expect(r.holdingNetMilli <= 0n).toBe(true);
              // Nothing is created by the rule, and the fee is accounted for to the milli.
              expect(r.holdingMintedMilli).toBe(0n);
              expect(r.feeMilli).toBe(r.burnedMilli + r.holdingPayInMilli + r.holdingPayOutMilli);
            }
          }
        }
      }
    }
  });

  it('a coalition that keeps every slot gets back exactly the share not burned, less dust', () => {
    // 11 friends, 100 GiB each (99 chargeable): fee 990 UNIT each a period.
    const all = coalitionPeriod({ rule: transfer(0), k: 11, storedBytesEach: 100 * GB, freeTier: true, placement: 'attacker', reads: 'none' });
    expect(all.feeMilli).toBe(11n * 990_000n);
    expect(all.holdingNetMilli).toBe(0n);
    const half = coalitionPeriod({ rule: transfer(500), k: 11, storedBytesEach: 100 * GB, freeTier: true, placement: 'attacker', reads: 'none' });
    expect(half.holdingNetMilli).toBe(-11n * 495_000n);
  });

  it('a lone human pays the whole fee: it cannot be its own holder', () => {
    const r = coalitionPeriod({ rule: transfer(0), k: 1, storedBytesEach: 5 * GB, freeTier: true, placement: 'attacker', reads: 'none' });
    expect(r.holdingNetMilli).toBe(-40_000n);
    expect(r.holdingPayOutMilli).toBe(40_000n);
  });
});

describe('H-22b — a mint per GiB held is unsound past price ÷ rate holders, and on free bytes at any rate', () => {
  const paid: HoldingRule = { kind: 'mint', milliPerGBHolderPeriod: 1_000, payFreeBytes: false };
  const all: HoldingRule = { kind: 'mint', milliPerGBHolderPeriod: 1_000, payFreeBytes: true };

  it('at 1 UNIT per GiB held against a price of 10: break-even at 11 humans, profit from 12', () => {
    const net = (k: number) => coalitionPeriod({ rule: paid, k, storedBytesEach: 100 * GB, freeTier: false, placement: 'attacker', reads: 'none' }).holdingNetMilli;
    expect(net(11)).toBe(0n);
    expect(net(12) > 0n).toBe(true);
    expect(net(10) < 0n).toBe(true);
    // 31 humans: 30 holders × 1 − 10 = +20 UNIT per GiB per period, each.
    expect(net(31) / 31n).toBe(100n * 20_000n);
  });

  it('paying free-tier bytes: two friends holding 1 GiB of junk for each other already profit', () => {
    const r = coalitionPeriod({ rule: all, k: 2, storedBytesEach: 1 * GB, freeTier: true, placement: 'attacker', reads: 'none' });
    expect(r.feeMilli).toBe(0n);
    expect(r.holdingNetMilli).toBe(2n * 1_000n);
  });

  it('a rate of price ÷ 30 is sound on paid bytes — and is a transfer with a burn share by another name', () => {
    const capped: HoldingRule = { kind: 'mint', milliPerGBHolderPeriod: 333, payFreeBytes: false };
    for (let k = 1; k <= 31; k++) {
      const r = coalitionPeriod({ rule: capped, k, storedBytesEach: 100 * GB, freeTier: false, placement: 'attacker', reads: 'none' });
      expect(r.holdingNetMilli <= 0n).toBe(true);
    }
  });
});

describe('H-22c — a quota in kind moves no UNIT, and leaks disk below a 10 : 1 ratio', () => {
  it('hold 2, store 1: ten friends holding junk take 4 GiB of honest disk per GiB of their own', () => {
    const r = coalitionPeriod({ rule: { kind: 'quota', holdPerStore: 2, countedHolders: 10 }, k: 11, storedBytesEach: 100 * GB, freeTier: false, placement: 'attacker', reads: 'none' });
    expect(r.holdingNetMilli).toBe(0n);
    expect(r.honestDiskTakenBytes / r.ownDiskUsedBytes).toBe(4);
  });
  it('hold 10, store 1: nothing is left over', () => {
    const r = coalitionPeriod({ rule: { kind: 'quota', holdPerStore: 10, countedHolders: 10 }, k: 11, storedBytesEach: 100 * GB, freeTier: false, placement: 'attacker', reads: 'none' });
    expect(r.honestDiskTakenBytes).toBe(0);
  });
});

describe('H-22d — the burn was the offset to wash reading; a transfer removes its share of it', () => {
  it('a 4-human ring already profits today, and keeps exactly fee × transfer share more', () => {
    const today = ringYield(4, 1000, 'rule-following');
    const half = ringYield(4, 500, 'rule-following');
    const full = ringYield(4, 0, 'rule-following');
    // 2 GiB each, 1 chargeable: fee 10; 3 readers × 10 windows × 2 GiB = 60 UNIT minted.
    expect(today.feeMilli).toBe(10_000n);
    expect(today.washMilli).toBe(60_000n);
    expect(today.perMemberNetMilli).toBe(50_000n);
    // Split three ways, each share rounds down: the dust (< 3 milli) is destroyed.
    const gainHalf = half.perMemberNetMilli - today.perMemberNetMilli;
    const gainFull = full.perMemberNetMilli - today.perMemberNetMilli;
    expect(gainHalf <= 5_000n && gainHalf > 5_000n - 3n).toBe(true);
    expect(gainFull <= 10_000n && gainFull > 10_000n - 3n).toBe(true);
  });
  it('three humans cannot: the distinct-reader floor needs a fourth', () => {
    expect(ringYield(3, 1000, 'rule-following').washMilli).toBe(0n);
  });
});

describe('the soundness table (printed)', () => {
  it('lists which rules let a coalition end ahead from holding alone', () => {
    const rows = soundnessTable();
    console.log('\n  rule                                  sound   first k   worst per member / period   at');
    for (const r of rows) {
      console.log(`  ${r.label.padEnd(37)} ${(r.sound ? 'yes' : 'NO').padEnd(7)} ${String(r.firstProfitableK ?? '—').padStart(7)}   ${unit(r.worstHoldingNetPerMemberMilli).padStart(22)} UNIT   k=${r.worstAt.k}, ${r.worstAt.storedGiB} GiB, free tier ${r.worstAt.freeTier ? 'on' : 'off'}, ${r.worstAt.placement}`);
    }
    const by = new Map(rows.map((r) => [r.label, r]));
    expect(by.get('today (burn 100 %)')!.sound).toBe(true);
    expect(by.get('mint 1/GiB held, paid bytes')!.firstProfitableK).toBe(12);
    expect(by.get('mint 1/GiB held, all bytes')!.firstProfitableK).toBe(2);
    expect(by.get('mint 1/3 per GiB held, paid bytes')!.sound).toBe(true);
    for (const l of ['transfer 100 %', 'transfer 75 / burn 25', 'transfer 50 / burn 50', 'transfer 25 / burn 75']) expect(by.get(l)!.sound).toBe(true);
    // The minted free tier IS a mint for holding: bounded at 1 UNIT per held GiB, 10 GiB per human.
    const minted = by.get('transfer 100 % + minted free tier')!;
    expect(minted.firstProfitableK).toBe(2);
    expect(minted.worstHoldingNetPerMemberMilli).toBe(10_000n);
    expect(RULES.length).toBe(rows.length);
  });

  it('per-k detail for the rules that matter (2 GiB each, attacker placement, with and without reads)', () => {
    const pick = ['today (burn 100 %)', 'mint 1/GiB held, all bytes', 'transfer 100 %', 'transfer 50 / burn 50', 'transfer 100 % + minted free tier'];
    console.log('\n  per MEMBER per period, UNIT (2 GiB of junk each; holding only │ + rule-following ring reads │ + modified-client reads)');
    console.log(`  k    ${pick.map((p) => p.slice(0, 26).padEnd(40)).join('')}`);
    for (const k of [1, 2, 3, 4, 5, 10, 11, 12, 20, 30]) {
      const cells = pick.map((label) => {
        const rule = RULES.find((r) => r.label === label)!.rule;
        const f = (reads: 'none' | 'rule-following' | 'modified-client') =>
          unit(coalitionPeriod({ rule, k, storedBytesEach: 2 * GB, freeTier: true, placement: 'attacker', reads }).netMilli / BigInt(k));
        return `${f('none').padStart(9)} │${f('rule-following').padStart(10)} │${f('modified-client').padStart(11)}`.padEnd(40);
      });
      console.log(`  ${String(k).padEnd(4)} ${cells.join('')}`);
    }
    expect(true).toBe(true);
  });

  it('real readers pay a provider under every rule — that is service, and it is the same amount', () => {
    const a = coalitionPeriod({ rule: { kind: 'today' }, k: 11, storedBytesEach: 5 * GB, freeTier: true, placement: 'attacker', reads: 'none', externalReadersPerWindow: 3 });
    const b = coalitionPeriod({ rule: transfer(0), k: 11, storedBytesEach: 5 * GB, freeTier: true, placement: 'attacker', reads: 'none', externalReadersPerWindow: 3 });
    expect(a.externalReadMintMilli).toBe(b.externalReadMintMilli);
    expect(a.externalReadMintMilli).toBe(11n * 150_000n);          // 3 readers × 10 windows × 5 GiB
  });
});

describe('H-22e — supply: created vs destroyed, with the idle charge and the UBI pot', () => {
  const humans = 10_000;
  const run = (burnPermille: number, idleCharge: boolean, freeTier: 'unpaid' | 'minted' = 'unpaid', chargePeriodMs?: number) =>
    holdingSupplyFlow({ humans, years: 10, burnPermille, freeTier, idleCharge, chargePeriodMs });

  it('conserves to the milli: balances + pot = created − destroyed, for every variant', () => {
    for (const burn of [1000, 500, 100, 0]) {
      for (const idle of [false, true]) {
        const r = run(burn, idle, burn === 0 ? 'minted' : 'unpaid');
        expect(r.heldMilli).toBe(r.createdMilli - r.destroyedMilli);
      }
    }
  });

  it('the break-even burn share is a few percent under the assumed mix', () => {
    const p = breakEvenBurnPermille();
    console.log(`\n  break-even burn share (reads create = burn destroys, ASSUMED mix, all covered): ${p.toFixed(1)} ‰`);
    expect(p).toBeGreaterThan(10);
    expect(p).toBeLessThan(500);
  });

  it('prints created vs destroyed per year, per split', () => {
    console.log(`\n  ${humans} humans, all joining at the start (grants ${unit(MINT_AMOUNT * BigInt(humans))} UNIT in year 1). Per year, UNIT:`);
    console.log('  split                     yr    read mint   free mint       burned   transferred   idle→pot    UBI paid   destroyed/created   max balance   median');
    const variants: Array<[string, number, boolean, 'unpaid' | 'minted']> = [
      ['burn 100 % (today)', 1000, false, 'unpaid'],
      ['transfer 50 / burn 50', 500, false, 'unpaid'],
      ['transfer 90 / burn 10', 100, false, 'unpaid'],
      ['transfer 100 %', 0, false, 'unpaid'],
      ['transfer 100 % + idle charge', 0, true, 'unpaid'],
      ['transfer 100 % + free mint', 0, false, 'minted'],
    ];
    for (const [label, burn, idle, ft] of variants) {
      const r = run(burn, idle, ft);
      for (const y of r.years.filter((x) => [1, 2, 5, 10].includes(x.year))) {
        const created = y.readMintMilli + y.freeTierMintMilli;
        const ratio = created > 0n ? Number((y.burnedMilli * 1000n) / created) / 1000 : 0;
        console.log(`  ${label.padEnd(25)} ${String(y.year).padStart(2)} ${unit(y.readMintMilli).padStart(12)} ${unit(y.freeTierMintMilli).padStart(11)} ${unit(y.burnedMilli).padStart(12)} ${unit(y.transferredMilli).padStart(13)} ${unit(y.idleChargedMilli).padStart(10)} ${unit(y.ubiPaidMilli).padStart(11)} ${ratio.toFixed(2).padStart(13)}       ${unit(y.maxBalanceMilli).padStart(13)} ${unit(y.medianBalanceMilli).padStart(12)}`);
      }
    }
    const today = run(1000, false).years[1]!;
    const full = run(0, false).years[1]!;
    // Today the steady flow destroys far more than reads create; a full transfer destroys only dust.
    expect(today.burnedMilli > today.readMintMilli * 10n).toBe(true);
    expect(full.burnedMilli < full.readMintMilli).toBe(true);
    expect(full.transferredMilli > 0n && today.transferredMilli === 0n).toBe(true);
  });

  it('the idle charge caps the largest holder and pays everyone, without creating or destroying anything', () => {
    const off = run(0, false);
    const on = run(0, true);
    const last = (r: typeof off) => r.years[r.years.length - 1]!;
    expect(on.createdMilli).toBe(off.createdMilli);
    // With nothing burned, only rounding dust is destroyed either way: under 1,000 UNIT in ten years, of 10^10 granted.
    expect(on.destroyedMilli < 1_000_000n && off.destroyedMilli < 1_000_000n).toBe(true);
    expect(last(on).maxBalanceMilli < last(off).maxBalanceMilli).toBe(true);
    expect(last(on).medianBalanceMilli > last(off).medianBalanceMilli).toBe(true);
    const total = on.years.reduce((a, y) => a + y.idleChargedMilli, 0n);
    const paid = on.years.reduce((a, y) => a + y.ubiPaidMilli, 0n);
    expect(total > 0n).toBe(true);
    expect(paid <= total).toBe(true);
    expect(IDLE_CHARGE.thresholdMilli).toBe(2n * MINT_AMOUNT);
  });

  it('at "10 UNIT per GB per day" grants run out 30× sooner (printed)', () => {
    const DAY = 24 * 3600 * 1000;
    const r = holdingSupplyFlow({ humans: 1_000, years: 3, burnPermille: 0, freeTier: 'unpaid', idleCharge: true, chargePeriodMs: DAY });
    console.log('\n  price 10 UNIT per GiB per DAY, transfer 100 %, idle charge on (1,000 humans):');
    for (const y of r.years) console.log(`  yr ${y.year}: transferred ${unit(y.transferredMilli)} UNIT, idle→pot ${unit(y.idleChargedMilli)}, UBI paid ${unit(y.ubiPaidMilli)}, max balance ${unit(y.maxBalanceMilli)}, median ${unit(y.medianBalanceMilli)}`);
    expect(r.heldMilli).toBe(r.createdMilli - r.destroyedMilli);
    // The 2 TB class (20,470 UNIT a day) has spent its grant inside two months: year 2 moves less than year 1.
    expect(r.years[1]!.transferredMilli < r.years[0]!.transferredMilli).toBe(true);
  });

  it('the mixes are stated and add up', () => {
    expect(HOLDER_MIX.reduce((a, h) => a + h.share, 0)).toBeCloseTo(1, 9);
    const fleet = HOLDER_MIX.reduce((a, h) => a + h.share * h.offeredGiB, 0);
    const demand = SUPPLY_MIX.reduce((a, s) => a + s.share * s.storedBytes / GB, 0) * 10;
    expect(fleet).toBeGreaterThan(demand);
  });
});

describe('free-tier files — measured holder preference and the rules against it', () => {
  it('what a holder is paid per GiB held, by the owner\'s size', () => {
    console.log('\n  owner stores      holder earns per GiB held per period (transfer 100 %)   with the minted free tier');
    for (const g of [0.5, 1, 2, 5, 50, 2048]) {
      console.log(`  ${String(g).padStart(6)} GiB        ${(holderRateMilliPerGB(g * GB, 0, 'unpaid') / 1000).toFixed(3).padStart(8)} UNIT ${''.padEnd(36)} ${(holderRateMilliPerGB(g * GB, 0, 'minted') / 1000).toFixed(3)} UNIT`);
    }
    expect(holderRateMilliPerGB(0.5 * GB, 0, 'unpaid')).toBe(0);
    expect(holderRateMilliPerGB(2 * GB, 0, 'unpaid')).toBe(500);
    expect(holderRateMilliPerGB(2 * GB, 500, 'unpaid')).toBe(250);
    // Minted: every held GiB earns the same, whoever owns it.
    for (const g of [0.5, 1, 2, 5, 50, 2048]) expect(holderRateMilliPerGB(g * GB, 0, 'minted')).toBe(1_000);
  });

  it('the accounts inside the free tier are most of the humans and under 1 % of the bytes (ASSUMED mix)', () => {
    const s = freeOnlyByteShare();
    console.log(`\n  free-only accounts: ${(s.humans * 100).toFixed(0)} % of humans, ${(s.bytes * 100).toFixed(2)} % of stored bytes`);
    expect(s.humans).toBeCloseTo(0.6, 9);
    expect(s.bytes).toBeLessThan(0.01);
  });

  it('who gets the last disk: copies of a free-only account\'s files, by fleet utilisation and admission rule', () => {
    const rules: Array<[AdmissionRule, 'unpaid' | 'minted']> = [['neutral', 'unpaid'], ['rational', 'unpaid'], ['carry-in-proportion', 'unpaid'], ['rational', 'minted']];
    console.log('\n  demand ÷ capacity   ' + rules.map(([r, f]) => `${r}${f === 'minted' ? ' + minted' : ''}`.padEnd(26)).join(''));
    for (const u of [0.8, 0.99, 1.0, 1.005, 1.02, 1.25, 2]) {
      const cells = rules.map(([r, f]) => {
        const p = freeTierPlacement(u, r, f);
        return `${p.freeOnlyCopies.toFixed(1)} free, ${p.payingCopies.toFixed(1)} paying`.padEnd(26);
      });
      console.log(`  ${u.toFixed(3).padStart(8)}            ${cells.join('')}`);
    }
    // With spare disk nobody is refused, whatever the holders prefer.
    expect(freeTierPlacement(0.99, 'rational', 'unpaid').freeOnlyCopies).toBe(10);
    // A fleet 2 % short: rational holders drop the free-only files entirely; neutral ones shave everyone alike.
    const short = freeTierPlacement(1.02, 'rational', 'unpaid');
    expect(short.freeOnlyCopies).toBe(0);
    expect(short.payingCopies).toBeGreaterThan(9.8);
    expect(short.humansBelowTarget).toBeGreaterThanOrEqual(0.6);
    expect(freeTierPlacement(1.02, 'neutral', 'unpaid').freeOnlyCopies).toBeCloseTo(10 / 1.02, 9);
    // Even 0.5 % short they lose more than half their copies: they are 0.86 % of the bytes.
    expect(freeTierPlacement(1.005, 'rational', 'unpaid').freeOnlyCopies).toBeLessThan(5);
    // Both rules restore them: carry-in-proportion by order, the minted tier by making the rate uniform.
    expect(freeTierPlacement(1.02, 'carry-in-proportion', 'unpaid').freeOnlyCopies).toBe(10);
    expect(freeTierPlacement(1.02, 'rational', 'minted').freeOnlyCopies).toBeCloseTo(10 / 1.02, 9);
  });
});

describe('absent owners — the charge is realised by the owner\'s next block, never before', () => {
  it('a year away with a balance that covers it: one charge at return, split then', () => {
    const r = absentOwner({ storedBytes: 5 * GB, balanceMilli: MINT_AMOUNT, daysAbsent: 360, burnPermille: 0 });
    expect(r.realisedMilli).toBe(480_000n);                        // 4 GiB × 10 × 12 periods
    expect(r.perHolderMilli).toBe(48_000n);
    expect(r.coveredDays).toBe(360);
    expect(r.holderGiBMonthsUnpaidUntilReturn).toBe(60);
  });

  it('a balance that runs out: the charge is capped, the rest is never owed, and holders get only the cap', () => {
    const r = absentOwner({ storedBytes: 2048 * GB, balanceMilli: 100_000_000n, daysAbsent: 360, burnPermille: 500 });
    expect(r.accruedMilli).toBe(245_640_000n);
    expect(r.realisedMilli).toBe(100_000_000n);
    expect(r.coveredDays).toBe(146);
    expect(r.perHolderMilli).toBe(5_000_000n);
  });

  it('H-22f: paying holders before the owner writes is unsound — the owner back-dates its next block', () => {
    const g = earlyClaimGap({ storedBytes: 5 * GB, balanceMilli: MINT_AMOUNT, claimDays: 360 });
    expect(g.paidOutMilli).toBe(480_000n);
    expect(g.paidInMilli).toBe(0n);
    expect(g.gapMilli).toBe(480_000n);
  });
});
