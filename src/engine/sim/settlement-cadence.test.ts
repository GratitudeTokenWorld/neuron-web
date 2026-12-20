import { describe, it, expect } from 'vitest';
import {
  MiB, GiB, CADENCES, PROVIDER_PROFILES, SERVER_FEW_LARGE, PENDING_CAP,
  measureSettleSizes, settleBytes, measureValidate, measureReceiptVerifyUs, liveEarnings, couplingAt, selfDealMarginMilli,
  readsPerHeldGiBYear, utilisation, simulateProviderYear, packetAfterSettles, projectNetwork,
  type Cadence, type ProviderProfile, type ProviderYear,
} from './settlement-cadence.js';
import { MAX_RECEIPTS_PER_SETTLEMENT, MIN_DISTINCT_READERS } from '../content/read-receipts.js';
import { MIN_SETTLE_BYTES, STORE_SERVE_RATIO, settlementPeriodMs } from '../content/storage-settlement.js';
import { storageChargePeriodMs } from '../content/storage-charge.js';
import { readCreditWindowMs } from '../content/read-credit.js';
import { STORAGE_EPOCH_MS } from '../content/provider-ledger.js';
import { CHECKPOINT_SOFT_BLOCKS } from '../core/checkpoint.js';
import { DEFAULT_NUM_SHARDS } from '../core/partition.js';
import { measureBlockSizes, measureBuiltCheckpoint, yearlyCost, mixPerYear, sizeOf, PROFILES, MIXES } from './chain-retention.js';

/* eslint-disable no-console */

/**
 * D23 — settlement cadence. Hypotheses H-23a…g are stated in
 * settlement-cadence.ts. Run with --reporter=verbose for the tables
 * (docs/research/2026-12-21/D23-streaming-settlement.md quotes them).
 */

const sizes = measureSettleSizes();
const fmt = (b: number): string => {
  const a = Math.abs(b);
  if (a >= 1024 ** 5) return `${(b / 1024 ** 5).toFixed(2)} PB`;
  if (a >= 1024 ** 4) return `${(b / 1024 ** 4).toFixed(1)} TB`;
  if (a >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`;
  if (a >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  if (a >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${Math.round(b)} B`;
};
// One seeded run per (profile, cadence): the simulation is deterministic, so every test reads the same year.
const memo = new Map<string, ProviderYear>();
const sim = (p: ProviderProfile, c: Cadence): ProviderYear => {
  const key = `${p.name}|${c.name}`;
  let y = memo.get(key);
  if (!y) memo.set(key, (y = simulateProviderYear(p, c, sizes)));
  return y;
};
const year = (profile: string, cadence: string) =>
  sim([...PROVIDER_PROFILES, SERVER_FEW_LARGE].find((x) => x.name === profile)!, CADENCES.find((c) => c.name === cadence)!);
const TODAY = 'today: one per 30 d';
const WEEKLY = 'when earned, ≥ 7 d apart';
const DAILY = 'when earned, ≥ 1 d apart';
const FIXED_DAILY = 'fixed daily period';
const DAILY_1UNIT = '≥ 1 d apart, ≥ 1 UNIT';
const MONTHLY_FULL = 'one per 30 d, or a full block';
const WEEKLY_FULL = '≥ 7 d apart, or a full block';
const WEEKLY_FULL_RIPE = '≥ 7 d or full; receipts ≥ ¼ UNIT';

describe('H-23a — the settle block, MEASURED through the shipping codec and validator', () => {
  it('is linear in its receipts', () => {
    console.log('\n  receipts   binary   relay record   device row   gossip');
    for (const [n, m] of sizes.measured) {
      console.log(`  ${String(n).padStart(8)} ${String(m.binary).padStart(8)} ${String(m.relayRow).padStart(14)} ${String(m.idbRow).padStart(12)} ${String(m.gossip).padStart(8)}`);
    }
    console.log(`  fit: ${sizes.base.binary.toFixed(0)} B + ${sizes.perReceipt.binary.toFixed(1)} B per receipt (worst miss ${(sizes.worstFit * 100).toFixed(2)} %)`);
    expect(sizes.worstFit).toBeLessThan(0.01);
    // A receipt is a 33-byte key, a 64-byte signature and its counters: a bit over 100 B.
    expect(sizes.perReceipt.binary).toBeGreaterThan(97);
    expect(sizes.perReceipt.binary).toBeLessThan(200);
    expect(settleBytes(sizes, MAX_RECEIPTS_PER_SETTLEMENT)).toBeCloseTo(sizes.measured.get(256)!.binary, 0);
  });

  it('costs one signature check per receipt to validate (this machine)', () => {
    const sigUs = measureReceiptVerifyUs();
    const rows = [3, 64, 256].map((n) => measureValidate(n, n === 256 ? 3 : 5));
    console.log(`\n  one P-256 verification: ${sigUs.toFixed(0)} µs (MEASURED, this machine)`);
    for (const r of rows) console.log(`  ProviderLedger.validate, ${String(r.receipts).padStart(3)} receipts: ${(r.validateUs / 1000).toFixed(1)} ms (${(r.validateUs / r.receipts).toFixed(0)} µs per receipt)`);
    const big = rows[2]!, small = rows[0]!;
    // Dominated by the signatures: per-receipt time at 256 within 3× of one bare verification.
    expect(big.validateUs / big.receipts).toBeGreaterThan(sigUs / 3);
    expect(big.validateUs / big.receipts).toBeLessThan(sigUs * 3);
    expect(big.validateUs).toBeGreaterThan(small.validateUs * 20);
  });
});

describe('H-23b — live earnings from receipts in hand', () => {
  it('equal what the next settle mints, to the milli, for no chain bytes', () => {
    const e = liveEarnings(5, 300 * MiB);
    console.log(`\n  5 receipts × 300 MiB: live ${e.liveMilli} milli-UNIT, settle accepted ${e.settledMilli}, one milli more refused: ${e.overclaimRefused}, chain bytes for the display: ${e.chainBytes}`);
    expect(e.liveMilli).toBe(1464);                 // floor(1,500 MiB × 1000 / 1,024 MiB)
    expect(e.settledMilli).toBe(e.liveMilli);
    expect(e.overclaimRefused).toBe(true);
    expect(e.chainBytes).toBe(0);
  });

  it('shows nothing a settle would not pay: under 3 readers the live figure is 0', () => {
    const e = liveEarnings(MIN_DISTINCT_READERS - 1, GiB);
    expect(e.liveMilli).toBe(0);
    expect(e.settledMilli).toBe(0);
  });
});

describe('H-23d — the one constant', () => {
  it('today sets the settle period, the price period and the read window together (CODE)', () => {
    const period = settlementPeriodMs(STORAGE_EPOCH_MS);
    expect(storageChargePeriodMs()).toBe(period);
    expect(readCreditWindowMs(period, STORE_SERVE_RATIO)).toBe(period / 10);
  });

  it('shortening it multiplies the price and the paid re-reads', () => {
    console.log('\n  period   read window   1 GiB for 30 days   paid reads of one file in 30 d   self-dealing per GiB per 30 d');
    for (const d of [30, 7, 1]) {
      const c = couplingAt(d);
      console.log(`  ${(d + ' d').padStart(6)} ${(c.readWindowHours.toFixed(1) + ' h').padStart(13)} ${((Number(c.chargePer30dMilli) / 1000).toFixed(0) + ' UNIT').padStart(19)} ${String(c.paidReadsPer30d).padStart(32)} ${((Number(c.selfDealPer30dMilli) / 1000).toFixed(0) + ' UNIT').padStart(30)}`);
    }
    const month = couplingAt(30), week = couplingAt(7), day = couplingAt(1);
    expect(month.readWindowHours).toBe(72);
    expect(month.chargePer30dMilli).toBe(10_000n);
    expect(month.paidReadsPer30d).toBe(10);
    expect(day.readWindowHours).toBeCloseTo(2.4, 9);
    expect(day.chargePer30dMilli).toBe(300_000n);          // 30× the price
    expect(day.paidReadsPer30d).toBe(300);                 // 30× the paid re-reads
    expect(Number(week.chargePer30dMilli)).toBeGreaterThan(42_000);
    // The RATIO survives (windows per period stays 10), so self-dealing still breaks even — at 30× the stakes.
    expect(month.selfDealPer30dMilli).toBe(0n);
    expect(day.selfDealPer30dMilli).toBe(0n);
  });

  it('decoupled, the settle spacing is in neither side of the self-dealing bound', () => {
    const base = selfDealMarginMilli({ chargePeriodDays: 30, readWindowDays: 3, settleSpacingDays: 30 });
    for (const s of [30, 7, 1, 1 / 24]) {
      expect(selfDealMarginMilli({ chargePeriodDays: 30, readWindowDays: 3, settleSpacingDays: s })).toBe(base);
    }
    // What does move it: a read window shorter than chargePeriod ÷ STORE_SERVE_RATIO.
    expect(selfDealMarginMilli({ chargePeriodDays: 30, readWindowDays: 1, settleSpacingDays: 30 })).toBeGreaterThan(0n);
  });
});

describe('H-23c / H-23e / H-23f — one provider, one year, by cadence (ASSUMED profiles)', () => {
  it('prints the table', () => {
    console.log(`\n  reads: ${readsPerHeldGiBYear().toFixed(3)} GiB credited per GiB held per year (DERIVED from SUPPLY_MIX); offered disk ${(utilisation() * 100).toFixed(1)} % used.`);
    console.log(`  a settle needs ≥ ${MIN_DISTINCT_READERS} readers and ≥ ${MIN_SETTLE_BYTES / MiB} MiB, carries ≤ ${MAX_RECEIPTS_PER_SETTLEMENT} receipts; ≤ ${PENDING_CAP} pending receipts are kept.`);
    console.log('  provider                readers  earns/yr   cadence                             settles  receipts   chain/yr   relay/yr  device/yr   B/UNIT   paid   read→mint');
    for (const p of [...PROVIDER_PROFILES, SERVER_FEW_LARGE]) {
      for (const c of CADENCES) {
        const y = sim(p, c);
        console.log(`  ${p.name.padEnd(22)} ${String(y.readerPool).padStart(8)} ${((y.earnedBytes / GiB).toFixed(1) + ' U').padStart(9)}   ${c.name.padEnd(34)} ${String(y.settles).padStart(8)} ${String(y.receiptsCarried).padStart(9)} ${fmt(y.chainBytes).padStart(10)} ${fmt(y.relayBytes).padStart(10)} ${fmt(y.deviceBytes).padStart(10)} ${(Number.isFinite(y.bytesPerUnit) ? y.bytesPerUnit.toFixed(0) : '—').padStart(8)} ${((y.settledShare * 100).toFixed(0) + ' %').padStart(6)} ${(Number.isFinite(y.meanDelayDays) ? y.meanDelayDays.toFixed(1) + ' d' : '—').padStart(10)}`);
      }
    }
    expect(utilisation()).toBeGreaterThan(0.8);
    expect(readsPerHeldGiBYear()).toBeCloseTo(126 / 350.3, 3);
  });

  it('H-23c: a faster cadence never mints more per byte settled', () => {
    for (const p of PROVIDER_PROFILES) {
      for (const c of CADENCES) {
        const y = sim(p, c);
        const settledBytes = y.earnedBytes * y.settledShare;
        // 1 UNIT per GiB, each settle rounded down: never above, and short by under one milli per settle.
        expect(y.mintedMilli).toBeLessThanOrEqual((settledBytes * 1000) / GiB + 1e-6);
        expect(y.mintedMilli).toBeGreaterThanOrEqual((settledBytes * 1000) / GiB - y.settles - 1e-6);
      }
    }
  });

  it('H-23e: a phone-class holder is paced by the thresholds, not by the spacing', () => {
    const month = year('phone', TODAY), week = year('phone', WEEKLY), day = year('phone', DAILY);
    expect(day.settles).toBeLessThanOrEqual(week.settles * 2);
    expect(day.settles).toBeLessThan(120);                  // nowhere near 365
    expect(day.chainBytes).toBeLessThan(200 * 1024);        // under 200 KB a year at any cadence
    expect(month.settles).toBeLessThanOrEqual(13);          // 365 days touch 13 thirty-day periods
    // What the faster cadence buys: weeks off the wait.
    expect(day.meanDelayDays).toBeLessThan(month.meanDelayDays);
  });

  it('the fixed daily period writes what "≥ 1 day apart" writes; the difference is what else the period drags (H-23d)', () => {
    for (const p of PROVIDER_PROFILES) {
      const a = year(p.name, DAILY);
      const b = year(p.name, FIXED_DAILY);
      expect(Math.abs(a.settles - b.settles)).toBeLessThanOrEqual(Math.max(2, a.settles * 0.05));
    }
  });

  it('H-23f: past 256 paying readers a month, the receipt cap — not the cadence — decides what is paid', () => {
    const month = year('server', TODAY), day = year('server', DAILY);
    console.log(`\n  server, 32 MiB readers: paid ${(month.settledShare * 100).toFixed(0)} % of earned under today's rule, ${(day.settledShare * 100).toFixed(0)} % at ≥ 1 d apart; few large readers: ${(year('server, 1 GiB readers', TODAY).settledShare * 100).toFixed(0)} % / ${(year('server, 1 GiB readers', DAILY).settledShare * 100).toFixed(0)} %`);
    expect(month.readerPool).toBeGreaterThan(MAX_RECEIPTS_PER_SETTLEMENT * 10);
    expect(month.settledShare).toBeLessThan(0.5);
    expect(month.receiptsCarried).toBeLessThanOrEqual(13 * MAX_RECEIPTS_PER_SETTLEMENT);
    expect(day.settledShare).toBeGreaterThan(month.settledShare);
    // Cumulative receipts make the backlog a WAIT, not a loss, for readers who keep returning: over five years
    // the share paid climbs, and the mean wait is counted in hundreds of days.
    const server = PROVIDER_PROFILES.find((p) => p.name === 'server')!;
    const five = simulateProviderYear(server, CADENCES.find((c) => c.name === TODAY)!, sizes, 23, 5 * 365);
    console.log(`  the same server over 5 years under today's rule: paid ${(five.settledShare * 100).toFixed(0)} %, mean wait ${five.meanDelayDays.toFixed(0)} d (readers who never return are not modelled: their credit is lost)`);
    expect(five.settledShare).toBeGreaterThan(month.settledShare);
    expect(five.meanDelayDays).toBeGreaterThan(180);
    // A full block allowed early lifts the cap without touching anyone else's cadence.
    const full = year('server', MONTHLY_FULL);
    expect(full.settledShare).toBeGreaterThan(0.95);
    expect(year('phone', MONTHLY_FULL).settles).toBe(year('phone', TODAY).settles);
    expect(year('laptop', WEEKLY_FULL).settles).toBe(year('laptop', WEEKLY).settles);
    // The laptop class fits a monthly settle entirely.
    expect(year('laptop', TODAY).settledShare).toBeGreaterThan(0.85);
    // Fewer, larger readers fit far better at the same volume.
    expect(year('server, 1 GiB readers', TODAY).settledShare).toBeGreaterThan(month.settledShare);
  });

  it('H-23h: bytes per UNIT follow the credit a carried receipt holds', () => {
    const plain = year('laptop', DAILY), thresh = year('laptop', DAILY_1UNIT);
    expect(thresh.bytesPerUnit).toBeLessThan(plain.bytesPerUnit);
    expect(thresh.settles).toBeLessThan(plain.settles);
    for (const p of PROVIDER_PROFILES) {
      const full = year(p.name, WEEKLY_FULL), ripe = year(p.name, WEEKLY_FULL_RIPE);
      // 144 B ÷ ¼ UNIT, plus the block's own 248 B spread over what it pays.
      expect(ripe.bytesPerUnit).toBeLessThan(full.bytesPerUnit);
      expect(ripe.bytesPerUnit).toBeLessThan(sizes.perReceipt.binary * 4 + sizes.base.binary / 0.75);
      // The price of ripening is the wait.
      expect(ripe.meanDelayDays).toBeGreaterThan(full.meanDelayDays);
    }
  });
});

describe('H-23g — what a settle drags: G2 packets and checkpoints', () => {
  it('every settle since the anchor rides in the packet of the next send, and its mint is unshown until a checkpoint', () => {
    const m = measureBlockSizes();
    const cp = measureBuiltCheckpoint(m);
    console.log(`\n  checkpoint block: ${cp.block.binary} B; an honest client checkpoints every ${CHECKPOINT_SOFT_BLOCKS} blocks, yearly, or before spending credit the anchor did not vouch for.`);
    console.log('  settles since anchor   receipts each   packet (JSON)   packet (binary)   fresh mint spendable to a light verifier');
    const rows = [[1, 3], [1, 16], [12, 16], [30, 16], [30, 64], [4, 256]].map(([s, r]) => packetAfterSettles(s!, r!));
    for (const r of rows) {
      console.log(`  ${String(r.settlesSinceAnchor).padStart(20)} ${String(r.receiptsEach).padStart(15)} ${fmt(r.packetJsonBytes).padStart(15)} ${fmt(r.packetBinaryBytes).padStart(17)}   ${r.freshCreditSendBacked ? 'yes' : 'no — needs a checkpoint'}`);
    }
    for (const r of rows) {
      expect(r.unshownMilli).toBeGreaterThan(0n);
      expect(r.oldCreditSendBacked).toBe(true);
      expect(r.freshCreditSendBacked).toBe(false);
    }
    // Thirty daily settles of 16 receipts make the next send's packet tens of kilobytes; a checkpoint resets it.
    const thirty = rows[3]!, one = rows[1]!;
    expect(thirty.packetBinaryBytes).toBeGreaterThan(one.packetBinaryBytes + 29 * settleBytes(sizes, 16) * 0.95);
    expect(cp.block.binary).toBeLessThan(settleBytes(sizes, 16));
    expect(sizeOf(m.sizes, 'send').binary).toBeLessThan(cp.block.binary);
  });
});

describe('the 10^10 projection (ASSUMED shares)', () => {
  it('prints settle bytes per year against today\'s whole chain', () => {
    const m = measureBlockSizes();
    const costs = {
      idle: yearlyCost(PROFILES.idle, m.sizes), typical: yearlyCost(PROFILES.typical, m.sizes),
      heavy: yearlyCost(PROFILES.heavy, m.sizes), machine: yearlyCost(PROFILES.machine, m.sizes),
    };
    const accounts = 1e10;
    const baseline = mixPerYear(MIXES.humans, costs, (c) => c.binary) * accounts;
    const sigUs = measureReceiptVerifyUs();
    console.log(`\n  10^10 accounts, 50 % provide (HOLDER_MIX); today's payments chain, one copy, per year: ${fmt(baseline)} (chain-retention human mix)`);
    console.log(`  per shard = 1/${DEFAULT_NUM_SHARDS} of it: what a client subscribed to one shard receives and checks today (chain-retention §shard subscription).`);
    console.log('  cadence                             settle blocks/yr   settle bytes/yr   vs payments   receipt checks/yr   cores busy, one full copy   per shard: bytes/yr   cores busy   paid');
    const rows = CADENCES.map((c) => projectNetwork(c, sizes, accounts, sim));
    const cores = (verifs: number) => (verifs * sigUs) / 1e6 / (365 * 24 * 3600);
    for (const r of rows) {
      console.log(`  ${r.cadence.padEnd(34)} ${r.blocks.toExponential(2).padStart(17)} ${fmt(r.chainBytes).padStart(17)} ${('+' + ((100 * r.chainBytes) / baseline).toFixed(0) + ' %').padStart(13)} ${r.receiptVerifications.toExponential(2).padStart(19)} ${cores(r.receiptVerifications).toFixed(0).padStart(27)} ${fmt(r.chainBytes / DEFAULT_NUM_SHARDS).padStart(21)} ${cores(r.receiptVerifications / DEFAULT_NUM_SHARDS).toFixed(2).padStart(12)} ${((r.settledShare * 100).toFixed(0) + ' %').padStart(6)}`);
    }
    const today = rows.find((r) => r.cadence === TODAY)!;
    const weekly = rows.find((r) => r.cadence === WEEKLY)!;
    const daily = rows.find((r) => r.cadence === DAILY)!;
    const dailyUnit = rows.find((r) => r.cadence === DAILY_1UNIT)!;
    expect(weekly.chainBytes).toBeGreaterThan(today.chainBytes);
    expect(daily.chainBytes).toBeGreaterThan(weekly.chainBytes);
    expect(dailyUnit.chainBytes).toBeLessThan(daily.chainBytes);
    // H-23h: paying EVERY reader as it comes (a full block allowed early) is the heaviest row — more receipts, more bytes…
    const monthlyFull = rows.find((r) => r.cadence === MONTHLY_FULL)!;
    expect(monthlyFull.settledShare).toBeGreaterThan(0.95);
    expect(monthlyFull.receiptVerifications).toBeGreaterThan(daily.receiptVerifications);
    expect(monthlyFull.chainBytes).toBeGreaterThan(daily.chainBytes);
    // …and letting a receipt ripen to ¼ UNIT is what brings it back down.
    const ripe = rows.find((r) => r.cadence === WEEKLY_FULL_RIPE)!;
    expect(ripe.chainBytes).toBeLessThan(weekly.chainBytes);
    expect(ripe.settledShare).toBeGreaterThan(0.8);
    for (const r of rows) {
      const law = sizes.base.binary * r.blocks + sizes.perReceipt.binary * r.receiptVerifications;
      expect(Math.abs(r.chainBytes - law) / r.chainBytes).toBeLessThan(0.001);
    }
    // Verdict numbers pinned loosely: settles are already a visible share of the chain today.
    expect(today.chainBytes / baseline).toBeGreaterThan(0.01);
    expect(daily.chainBytes).toBeGreaterThan(today.chainBytes * 2);
  });
});
