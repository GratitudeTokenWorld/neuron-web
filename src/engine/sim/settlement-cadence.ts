/**
 * Settlement cadence (D23) — what paying providers sooner than once per 30
 * days costs the chain, the relays and a small device, and what it buys.
 * (Lucian, 2026-12-20: "as fast as possible (like streaming payments) … if it
 * slows the blockchain in considerable ways maybe not worth it?") Write-up:
 * docs/research/2026-12-21/D23-streaming-settlement.md. NOTHING HERE IS
 * DECIDED and no production path is changed.
 *
 * ## Hypotheses and falsifiers
 *
 * - **H-23a** — a settle block is linear in its receipts: `base + r × per`.
 *   *Falsified if* the two-point fit misses any measured size by > 1 %.
 * - **H-23b** — showing earnings live costs no chain bytes and no new message:
 *   the provider already holds the reader-signed receipts, and the figure the
 *   validator's own functions derive from them IS what the next settle mints.
 *   *Falsified if* the live figure differs from the amount the shipping
 *   `ProviderLedger.validate` accepts, or accepts one milli more.
 * - **H-23c** — cadence carries no soundness: receipts are cumulative and
 *   baselines only rise, so n settles over the same reads mint at most what one
 *   does (each rounds DOWN). *Falsified if* a faster cadence mints more per
 *   byte settled than a slower one.
 * - **H-23d** — shortening `settlementPeriodMs` is not a cadence change: the
 *   same constant sets the price period and the read-credit window, so a 1-day
 *   period is a 30× price and 30× paid re-reads. *Falsified if* the charge for
 *   30 days and the paid reads of one file in 30 days are unchanged at 1 day.
 * - **H-23e** — for a small provider the thresholds bind, not the spacing: a
 *   phone-class holder writes the same settles under a 1-day and a 7-day
 *   minimum spacing to within 2×. *Falsified if* daily writes > 2× weekly.
 * - **H-23f** — the 256-receipt cap per settle, with one settle per 30 days,
 *   binds a popular provider long before the cadence does: with more than 256
 *   paying readers a month most of its credit is never settled. *Falsified if*
 *   the server profile settles ≥ 90 % of what it earned under the monthly rule.
 * - **H-23h** — what the chain weighs is the receipts carried, not the settles:
 *   bytes = 248 × settles + 144 × receipts, so bytes per UNIT is 144 B ÷ the
 *   credit one carried receipt holds, and letting a receipt ripen is the lever.
 *   *Falsified if* a rule that carries more receipts for the same reads writes
 *   fewer bytes, or a per-receipt minimum does not cut bytes per UNIT.
 * - **H-23g** — a mint is not spendable to a light verifier until a checkpoint
 *   vouches for it (`lightBackingError`), so cadence alone does not shorten
 *   read → spend. *Falsified if* a send of freshly settled credit passes the
 *   light backing rule without a checkpoint.
 *
 * ## Inputs
 *
 * MEASURED — settle, send and checkpoint block sizes (real signed blocks, the
 * shipping codec, `sim/chain-retention.ts`), `ProviderLedger.validate` time per
 * settle and one P-256 verification on this machine, G2 packet bytes built by
 * the shipping `buildPacketFromChain`. CODE — the three uses of the one period
 * constant, the receipt cap, the reader floor, the settle threshold, the
 * pending cap, the light backing rule. ASSUMED — every provider profile (disk
 * offered, readers, how often a reader returns), reads per human
 * (`SUPPLY_MIX`), the holder mix, gossip fan-out, population. DERIVED — every
 * per-year and 10¹⁰ figure.
 */

import { generateKeyPair, sign, verify, type KeyPair } from '../core/keys.js';
import { createBlock, encodeBlock, type Block, type BlockContent } from '../core/block.js';
import type { AccountAccumulator } from '../core/accumulator.js';
import { buildPacketFromChain } from '../core/counterparty-proof.js';
import { lightBackingError } from '../core/checkpoint.js';
import { ProviderLedger, STORAGE_TIMING_PROFILES } from '../content/provider-ledger.js';
import { creditFromSignedReceipts, receiptPayload, MAX_RECEIPTS_PER_SETTLEMENT, MIN_DISTINCT_READERS, type ReadReceipt } from '../content/read-receipts.js';
import {
  GB_BYTES, MIN_SETTLE_BYTES, STORE_SERVE_RATIO, settlementOutcome, settlementPeriodMs,
} from '../content/storage-settlement.js';
import { accruedStorageCharge } from '../content/storage-charge.js';
import { readCreditWindowMs } from '../content/read-credit.js';
import { REDUNDANCY_TARGET } from '../content/custody.js';
import { buildSettleChain, measureBlock, type BlockSize } from './chain-retention.js';
import { wireBytes, FILLER_RECIPIENT } from './counterparty.js';
import { SUPPLY_MIX } from './storage-burn.js';
import { HOLDER_MIX } from './holding-pay.js';

export const MiB = 1024 * 1024;
export const GiB = 1024 * MiB;
export const DAY_MS = 24 * 3600 * 1000;
/** Production epoch (one day); the fast dev clock is not what is being priced. */
const EPOCH_MS = STORAGE_TIMING_PROFILES.normal!.epochMs;
/** `network/storage/economy.ts` MAX_PENDING_RECEIPTS_PER_PROVIDER (app layer, so mirrored): 4 settles' worth. */
export const PENDING_CAP = 4 * MAX_RECEIPTS_PER_SETTLEMENT;

// ── 1. Settle block size (MEASURED) ────────────────────────────────────────────

export interface SettleSizes {
  /** Measured blocks, by receipt count. */
  measured: Map<number, BlockSize>;
  /** Two-point fit (fewest and most receipts) for each stored form. */
  base: { binary: number; relayRow: number; idbRow: number; gossip: number };
  perReceipt: { binary: number; relayRow: number; idbRow: number; gossip: number };
  /** Largest relative miss of the binary fit at a measured count. */
  worstFit: number;
}

type Form = 'binary' | 'relayRow' | 'idbRow' | 'gossip';
const FORMS: readonly Form[] = ['binary', 'relayRow', 'idbRow', 'gossip'];

/** Real provider chains whose settle the shipping `ProviderLedger` accepted, at each receipt count. */
export function measureSettleSizes(counts: readonly number[] = [3, 8, 16, 64, 128, 256], ts = Date.UTC(2026, 11, 21)): SettleSizes {
  const attesters = [generateKeyPair(), generateKeyPair()];
  const measured = new Map<number, BlockSize>();
  for (const n of counts) {
    const c = buildSettleChain(n, attesters, ts);
    measured.set(n, measureBlock(c.blocks[c.blocks.length - 1]!, `storage-settle (${n} receipts)`));
  }
  const lo = Math.min(...counts), hi = Math.max(...counts);
  const a = measured.get(lo)!, b = measured.get(hi)!;
  const per = Object.fromEntries(FORMS.map((f) => [f, (b[f] - a[f]) / (hi - lo)])) as SettleSizes['perReceipt'];
  const base = Object.fromEntries(FORMS.map((f) => [f, a[f] - per[f] * lo])) as SettleSizes['base'];
  let worstFit = 0;
  for (const [n, m] of measured) worstFit = Math.max(worstFit, Math.abs(base.binary + per.binary * n - m.binary) / m.binary);
  return { measured, base, perReceipt: per, worstFit };
}

export function settleBytes(sizes: SettleSizes, receipts: number, form: Form = 'binary'): number {
  return sizes.base[form] + sizes.perReceipt[form] * receipts;
}

// ── 2. Validation time (MEASURED on this machine) ──────────────────────────────

export interface ValidateCost {
  receipts: number;
  /** `ProviderLedger.validate` on the settle, µs (median of `reps`). */
  validateUs: number;
}

/** Time the shipping validator on a real settle with `receipts` receipts. */
export function measureValidate(receipts: number, reps = 5): ValidateCost {
  const c = buildSettleChain(receipts, [generateKeyPair(), generateKeyPair()], Date.UTC(2026, 11, 21));
  const ledger = new ProviderLedger();
  ledger.apply(c.blocks[1]!);                       // the storage-register
  const settle = c.blocks[2]!;
  const times: number[] = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    if (ledger.validate(settle) !== null) throw new Error('settle refused');
    times.push((performance.now() - t0) * 1000);
  }
  times.sort((x, y) => x - y);
  return { receipts, validateUs: times[times.length >> 1]! };
}

/** One P-256 verification of a real receipt payload, µs. */
export function measureReceiptVerifyUs(reps = 30): number {
  const reader = generateKeyPair();
  const r: ReadReceipt = { reader: reader.pub, provider: generateKeyPair().pub, counter: 1, bytesTotal: GiB, readsTotal: 1, lastLatencyMs: 42, ts: 1 };
  const payload = receiptPayload(r);
  const sig = sign(payload, reader.priv);
  const t0 = performance.now();
  for (let i = 0; i < reps; i++) if (!verify(sig, payload, reader.pub)) throw new Error('receipt did not verify');
  return ((performance.now() - t0) / reps) * 1000;
}

// ── 3. Live earnings (H-23b) ───────────────────────────────────────────────────

export interface LiveEarnings {
  /** What the provider can show now, from receipts it holds: milli-UNIT. */
  liveMilli: number;
  /** The amount the shipping validator accepts for a settle over the same receipts. */
  settledMilli: number;
  /** One milli more is refused. */
  overclaimRefused: boolean;
  /** Bytes written to any chain to show the live figure. */
  chainBytes: 0;
}

/**
 * The live figure and the settled one, from the same receipts through the same
 * shipping functions (`creditFromSignedReceipts` → `settlementOutcome`).
 */
export function liveEarnings(receipts: number, bytesEach: number): LiveEarnings {
  const ts = Date.UTC(2026, 11, 21);
  const provider = generateKeyPair();
  const env = Array.from({ length: receipts }, () => {
    const reader = generateKeyPair();
    const receipt: ReadReceipt = { reader: reader.pub, provider: provider.pub, counter: 1, bytesTotal: bytesEach, readsTotal: 1, lastLatencyMs: 42, ts };
    return { receipt, signature: sign(receiptPayload(receipt), reader.priv) };
  });
  // The display: no block, no message — receipts in hand against the chain's baselines (none yet).
  const credit = creditFromSignedReceipts({
    provider: provider.pub, receipts: env, verify: (p, s, k) => verify(s, p, k), settledBytes: new Map(),
  });
  const liveMilli = settlementOutcome({ claim: { creditedBytes: credit.payableBytes, distinctReaders: credit.distinctReaders, periodIndex: 0 } }).minted;

  // The settle, judged by the consensus rule.
  const ledger = new ProviderLedger();
  const periodIndex = Math.floor(ts / settlementPeriodMs(EPOCH_MS));
  const reg = { type: 'storage-register', accountId: provider.pub, timestamp: ts, storage: { capacityGB: 100, deviceId: 'd' } } as unknown as Block;
  ledger.apply(reg);
  const settle = (amount: number) => ({
    type: 'storage-settle', accountId: provider.pub, timestamp: ts, amount: BigInt(amount),
    storage: { periodIndex, receipts: env, serviceRoot: '00' },
  }) as unknown as Block;
  let settledMilli = 0;
  if (liveMilli > 0 && ledger.validate(settle(liveMilli)) === null) settledMilli = liveMilli;
  return { liveMilli, settledMilli, overclaimRefused: ledger.validate(settle(liveMilli + 1)) !== null, chainBytes: 0 };
}

// ── 4. The coupling (H-23d) — CODE constants, DERIVED consequences ─────────────

export interface CouplingRow {
  /** The value `settlementPeriodMs` would return, in days. */
  periodDays: number;
  /** Read-credit window that follows (`readCreditWindowMs`), hours. */
  readWindowHours: number;
  /** What 1 GiB past the free tier costs over 30 real days, milli-UNIT (`accruedStorageCharge` at that period). */
  chargePer30dMilli: bigint;
  /** Paid reads of one file by one reader in 30 real days. */
  paidReadsPer30d: number;
  /** Self-dealing margin per GiB per 30 days: mint − burn, milli-UNIT (negative = loses). */
  selfDealPer30dMilli: bigint;
}

/**
 * What follows if the ONE period constant is shortened (the naive way to a
 * daily settle). Uses the shipping charge and window functions with the period
 * passed in — production constants are not touched.
 */
export function couplingAt(periodDays: number): CouplingRow {
  const periodMs = periodDays * DAY_MS;
  const windowMs = readCreditWindowMs(periodMs, STORE_SERVE_RATIO);
  const thirty = 30 * DAY_MS;
  const charge = accruedStorageCharge({ storedBytes: 2 * GB_BYTES, fromTs: 0, toTs: thirty, periodMs });
  const paidReads = thirty / windowMs;
  const mint = BigInt(Math.floor(paidReads)) * BigInt(settlementOutcome({ claim: { creditedBytes: GB_BYTES, distinctReaders: MIN_DISTINCT_READERS, periodIndex: 0 } }).minted);
  return {
    periodDays, readWindowHours: windowMs / 3_600_000, chargePer30dMilli: charge, paidReadsPer30d: paidReads,
    selfDealPer30dMilli: mint - charge,
  };
}

/**
 * The decoupled form: three named numbers instead of one. Only the first two
 * carry the self-dealing bound (`chargePeriod ÷ readWindow ≤ STORE_SERVE_RATIO`);
 * the settle spacing appears in neither side of it.
 */
export function selfDealMarginMilli(args: { chargePeriodDays: number; readWindowDays: number; settleSpacingDays: number }): bigint {
  void args.settleSpacingDays;   // by construction: what mints is the receipts' total, not how often it is written down
  const thirty = 30 * DAY_MS;
  const charge = accruedStorageCharge({ storedBytes: 2 * GB_BYTES, fromTs: 0, toTs: thirty, periodMs: args.chargePeriodDays * DAY_MS });
  const paidReads = Math.floor(30 / args.readWindowDays);
  return BigInt(paidReads) * 1000n - charge;
}

// ── 5. Provider profiles (ASSUMED) and one simulated year ──────────────────────

/** DERIVED from `SUPPLY_MIX`: credited GiB read per GiB HELD per year (reads spread over the 10 copies). */
export function readsPerHeldGiBYear(): number {
  const readPerPeriod = SUPPLY_MIX.reduce((s, m) => s + m.share * m.creditedPerPeriod, 0);
  const stored = SUPPLY_MIX.reduce((s, m) => s + m.share * m.storedBytes, 0);
  return (readPerPeriod * 12) / (stored * REDUNDANCY_TARGET);
}

/** DERIVED: share of offered disk in use (demand × 10 copies ÷ offered, `SUPPLY_MIX` and `HOLDER_MIX`). */
export function utilisation(): number {
  const demand = SUPPLY_MIX.reduce((s, m) => s + m.share * m.storedBytes, 0) * REDUNDANCY_TARGET;
  const offered = HOLDER_MIX.reduce((s, h) => s + h.share * h.offeredGiB * GiB, 0);
  return Math.min(1, demand / offered);
}

export interface ProviderProfile {
  name: string;
  /** ASSUMED (HOLDER_MIX). */
  offeredGiB: number;
  /** ASSUMED: mean credited bytes one reader takes from this provider on a day it reads from it. */
  bytesPerReaderDay: number;
  /** ASSUMED: chance a reader that uses this provider reads from it on a given day. */
  dailyReturn: number;
  /** Share of all humans in this class (HOLDER_MIX). */
  share: number;
}

const classShare = (name: string): number => HOLDER_MIX.find((h) => h.name === name)?.share ?? 0;
const classGiB = (name: string): number => HOLDER_MIX.find((h) => h.name === name)?.offeredGiB ?? 0;

/**
 * ASSUMED. `bytesPerReaderDay` 32 MiB ≈ ten photos or a short clip; a reader
 * returns to the same provider one day in ten. The busy server is also run
 * with 1 GiB per reader-day (few large readers) as a sensitivity row.
 */
export const PROVIDER_PROFILES: readonly ProviderProfile[] = [
  { name: 'phone', offeredGiB: classGiB('phone'), bytesPerReaderDay: 32 * MiB, dailyReturn: 0.1, share: classShare('phone') },
  { name: 'laptop', offeredGiB: classGiB('laptop'), bytesPerReaderDay: 32 * MiB, dailyReturn: 0.1, share: classShare('laptop') },
  { name: 'desktop', offeredGiB: classGiB('desktop'), bytesPerReaderDay: 32 * MiB, dailyReturn: 0.1, share: classShare('desktop') },
  { name: 'server', offeredGiB: classGiB('server'), bytesPerReaderDay: 32 * MiB, dailyReturn: 0.1, share: classShare('server') },
];
export const SERVER_FEW_LARGE: ProviderProfile = { name: 'server, 1 GiB readers', offeredGiB: classGiB('server'), bytesPerReaderDay: GiB, dailyReturn: 0.1, share: 0 };

export interface Cadence {
  name: string;
  /** 'period': one settle per calendar period of `days` (today's rule shape). 'spacing': at least `days` after the provider's own previous settle. */
  kind: 'period' | 'spacing';
  days: number;
  /** Credited bytes a settle must carry (default `MIN_SETTLE_BYTES`). */
  minBytes?: number;
  /** Receipts one settle may carry (default the shipping cap). */
  maxReceipts?: number;
  /** Also allowed, whatever the spacing, while a FULL block of receipts is waiting — a rule a validator can check on the block itself. */
  whenFull?: boolean;
  /** A receipt is carried only once it holds this much unsettled credit (default 1 byte). */
  minReceiptBytes?: number;
}

export const CADENCES: readonly Cadence[] = [
  { name: 'today: one per 30 d', kind: 'period', days: 30 },
  { name: 'when earned, ≥ 7 d apart', kind: 'spacing', days: 7 },
  { name: 'when earned, ≥ 1 d apart', kind: 'spacing', days: 1 },
  { name: 'fixed daily period', kind: 'period', days: 1 },
  { name: '≥ 1 d apart, ≥ 1 UNIT', kind: 'spacing', days: 1, minBytes: GiB },
  { name: 'one per 30 d, or a full block', kind: 'period', days: 30, whenFull: true },
  { name: '≥ 7 d apart, or a full block', kind: 'spacing', days: 7, whenFull: true },
  { name: '≥ 7 d or full; receipts ≥ ¼ UNIT', kind: 'spacing', days: 7, whenFull: true, minReceiptBytes: 256 * MiB },
];

export interface ProviderYear {
  profile: string;
  cadence: string;
  /** Readers that use this provider (DERIVED from the profile). */
  readerPool: number;
  earnedBytes: number;
  settles: number;
  receiptsCarried: number;
  /** Milli-UNIT minted in the year (each settle rounds down). */
  mintedMilli: number;
  /** Credited bytes settled ÷ earned. */
  settledShare: number;
  /** Mean days from a read to the settle that pays it (settled bytes only). */
  meanDelayDays: number;
  /** Own chain, binary. */
  chainBytes: number;
  /** Relay archive records. */
  relayBytes: number;
  /** Device rows (IndexedDB). */
  deviceBytes: number;
  /** Gossip bytes the provider publishes (one message per settle, before fan-out). */
  gossipBytes: number;
  /** Chain bytes per UNIT minted. */
  bytesPerUnit: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One provider, `days` days (totals are for the whole run), a seeded reader pool
 * whose members keep returning — a reader that never comes back is not modelled,
 * nor is the sweep of quiet receipts owing under a settle's worth. Each day every pool reader
 * reads with probability `dailyReturn`, an exponential amount; its cumulative
 * receipt replaces the one held (evicting the cheapest pending receipt past
 * `PENDING_CAP`, as `ReadEconomy.acceptReadReceipt` does). A settle carries the
 * receipts with most unsettled credit, up to the cap (`settlementReceipts`),
 * needs `MIN_DISTINCT_READERS` and `minBytes`, and moves those baselines.
 */
export function simulateProviderYear(profile: ProviderProfile, cadence: Cadence, sizes: SettleSizes, seed = 23, days = 365): ProviderYear {
  const rnd = mulberry32(seed);
  const heldBytes = profile.offeredGiB * GiB * utilisation();
  const servedPerDay = (heldBytes * readsPerHeldGiBYear()) / 365;
  const pool = Math.max(MIN_DISTINCT_READERS, Math.round(servedPerDay / profile.bytesPerReaderDay / profile.dailyReturn));
  // Keep the served volume the profile derives, whatever the pool rounded to.
  const meanRead = servedPerDay / (pool * profile.dailyReturn);
  const minBytes = cadence.minBytes ?? MIN_SETTLE_BYTES;
  const maxReceipts = cadence.maxReceipts ?? MAX_RECEIPTS_PER_SETTLEMENT;
  // The account's slot inside a period ("a floor": it settles on or after it), from the seed.
  const slot = cadence.kind === 'period' ? Math.floor(rnd() * cadence.days) : 0;

  const unsettled = new Float64Array(pool);     // reader-side: cumulative total − chain baseline
  const weighted = new Float64Array(pool);      // Σ bytes × day earned, of the unsettled part
  const inPending = new Uint8Array(pool);
  const pending: number[] = [];
  let earned = 0, settledBytes = 0, ageSum = 0, settles = 0, receiptsCarried = 0, minted = 0;
  let chain = 0, relay = 0, device = 0, gossip = 0;
  let lastSettleDay = -Infinity, lastPeriod = -1;

  const minReceipt = cadence.minReceiptBytes ?? 1;
  const ripe = (): number[] => (minReceipt > 1 ? pending.filter((i) => unsettled[i]! >= minReceipt) : pending);
  const settleOnce = (day: number): boolean => {
    const ready = ripe();
    if (ready.length < MIN_DISTINCT_READERS) return false;
    const chosen = ready.slice().sort((x, y) => unsettled[y]! - unsettled[x]!).slice(0, maxReceipts);
    let payable = 0;
    for (const i of chosen) payable += unsettled[i]!;
    if (payable < minBytes) return false;
    settles++;
    receiptsCarried += chosen.length;
    minted += settlementOutcome({ claim: { creditedBytes: payable, distinctReaders: chosen.length, periodIndex: 0 } }).minted;
    settledBytes += payable;
    chain += settleBytes(sizes, chosen.length, 'binary');
    relay += settleBytes(sizes, chosen.length, 'relayRow');
    device += settleBytes(sizes, chosen.length, 'idbRow');
    gossip += settleBytes(sizes, chosen.length, 'gossip');
    const taken = new Set(chosen);
    for (const i of chosen) {
      ageSum += unsettled[i]! * day - weighted[i]!;
      unsettled[i] = 0; weighted[i] = 0; inPending[i] = 0;
    }
    for (let k = pending.length - 1; k >= 0; k--) if (taken.has(pending[k]!)) pending.splice(k, 1);
    return true;
  };

  for (let day = 0; day < days; day++) {
    for (let i = 0; i < pool; i++) {
      if (rnd() >= profile.dailyReturn) continue;
      const bytes = Math.max(1, Math.round(-Math.log(1 - rnd()) * meanRead));
      earned += bytes;
      unsettled[i] = unsettled[i]! + bytes;
      weighted[i] = weighted[i]! + bytes * day;
      if (inPending[i]) continue;
      if (pending.length < PENDING_CAP) { pending.push(i); inPending[i] = 1; continue; }
      let victim = -1, cheapest = Infinity;
      for (let k = 0; k < pending.length; k++) {
        const c = unsettled[pending[k]!]!;
        if (c < cheapest) { cheapest = c; victim = k; }
      }
      if (unsettled[i]! > cheapest && victim >= 0) {
        inPending[pending[victim]!] = 0;
        pending[victim] = i; inPending[i] = 1;
      }
    }

    const spaced = cadence.kind === 'period'
      ? Math.floor(day / cadence.days) > lastPeriod && day % cadence.days >= slot
      : day - lastSettleDay >= cadence.days;
    if (spaced && settleOnce(day)) {
      lastSettleDay = day;
      lastPeriod = Math.floor(day / cadence.days);
    }
    // `pending` holds only readers with unsettled credit: a full block is `maxReceipts` of them ripe.
    if (cadence.whenFull) for (let n = 0; n < 64 && ripe().length >= maxReceipts && settleOnce(day); n++);
  }

  return {
    profile: profile.name, cadence: cadence.name, readerPool: pool, earnedBytes: earned, settles, receiptsCarried,
    mintedMilli: minted, settledShare: earned > 0 ? settledBytes / earned : 0,
    meanDelayDays: settledBytes > 0 ? ageSum / settledBytes : NaN,
    chainBytes: chain, relayBytes: relay, deviceBytes: device, gossipBytes: gossip,
    bytesPerUnit: minted > 0 ? chain / (minted / 1000) : Infinity,
  };
}

// ── 6. What a settle drags behind it: G2 packets and checkpoints ───────────────

interface BuiltChain { keys: KeyPair; blocks: Block[]; acc: AccountAccumulator }

function append(c: BuiltChain, patch: Omit<BlockContent, 'accountId' | 'index' | 'previousHash' | 'shard'>): Block {
  const h = c.blocks[c.blocks.length - 1]!;
  const b = createBlock({ accountId: c.keys.pub, index: h.index + 1, previousHash: h.hash, shard: h.shard, ...patch }, c.keys.priv, c.acc);
  c.blocks.push(b);
  return b;
}

export interface PacketCost {
  settlesSinceAnchor: number;
  receiptsEach: number;
  /** The G2 packet a recipient is served for one send (canonical JSON, as `sim/counterparty.ts` measures). */
  packetJsonBytes: number;
  /** The same blocks in the binary codec. */
  packetBinaryBytes: number;
  /** Freshly minted credit a light verifier counts as unshown (milli-UNIT). */
  unshownMilli: bigint;
  /** Spending only credit the anchor vouched for passes the light rule. */
  oldCreditSendBacked: boolean;
  /** Spending the fresh mint does not, until a checkpoint. */
  freshCreditSendBacked: boolean;
}

/**
 * A provider that has settled `settles` times since its anchor (here its open)
 * and then sends. Sizes only: the first settle is the validated one, the rest
 * repeat its payload at later timestamps (a light verifier does not re-judge
 * receipts — `chainStepError` + `lightBackingError`).
 */
export function packetAfterSettles(settles: number, receiptsEach: number): PacketCost {
  const ts = Date.UTC(2026, 11, 21);
  const c = buildSettleChain(receiptsEach, [generateKeyPair(), generateKeyPair()], ts) as BuiltChain;
  const first = c.blocks[c.blocks.length - 1]!;
  const mint = first.amount ?? 0n;
  for (let i = 1; i < settles; i++) {
    const h = c.blocks[c.blocks.length - 1]!;
    append(c, { type: 'storage-settle', timestamp: ts + i * DAY_MS, balance: h.balance + mint, storage: first.storage, amount: mint });
  }
  const head = c.blocks[c.blocks.length - 1]!;
  const open = c.blocks[0]!;
  const minted = head.balance - open.balance;
  const probe = (amount: bigint): BlockContent => ({ ...head, index: head.index + 1, type: 'send', balance: head.balance - amount } as BlockContent);
  // Backed iff the balance left still covers every rise since the anchor: all of the anchor's balance, none of the mint.
  const oldCreditSendBacked = lightBackingError([...c.blocks, probe(open.balance)], 0n) === undefined;
  const freshCreditSendBacked = lightBackingError([...c.blocks, probe(open.balance + 1n)], 0n) === undefined;

  const send = append(c, {
    type: 'send', timestamp: ts + settles * DAY_MS, balance: head.balance - 1_000n, recipient: FILLER_RECIPIENT, amount: 1_000n,
  });
  const packet = buildPacketFromChain(c.blocks, send.hash)!;
  const binary = [packet.openBlock, packet.headBlock, packet.sendBlock, ...packet.history]
    .reduce((s, b) => s + encodeBlock(b).length, 0);
  return {
    settlesSinceAnchor: settles, receiptsEach, packetJsonBytes: wireBytes(packet), packetBinaryBytes: binary,
    unshownMilli: minted, oldCreditSendBacked, freshCreditSendBacked,
  };
}

// ── 7. The 10¹⁰ projection (ASSUMED shares, DERIVED totals) ────────────────────

export interface NetworkYear {
  cadence: string;
  /** Settle blocks written per year, all providers. */
  blocks: number;
  /** One copy of them, binary. */
  chainBytes: number;
  /** Relay archive records, one copy. */
  relayBytes: number;
  /** Receipt signatures every validating holder of those chains checks per year. */
  receiptVerifications: number;
  /** UNIT minted per year. */
  mintedUnits: number;
  /** Credited bytes settled ÷ earned, network-wide. */
  settledShare: number;
}

/** Every provider class at its `HOLDER_MIX` share of `accounts`, under one cadence. */
export function projectNetwork(
  cadence: Cadence, sizes: SettleSizes, accounts = 1e10,
  simulate: (p: ProviderProfile, c: Cadence, s: SettleSizes) => ProviderYear = simulateProviderYear,
): NetworkYear {
  let blocks = 0, chainBytes = 0, relayBytes = 0, verifs = 0, minted = 0, earned = 0, settled = 0;
  for (const p of PROVIDER_PROFILES) {
    const y = simulate(p, cadence, sizes);
    const n = accounts * p.share;
    blocks += n * y.settles;
    chainBytes += n * y.chainBytes;
    relayBytes += n * y.relayBytes;
    verifs += n * y.receiptsCarried;
    minted += (n * y.mintedMilli) / 1000;
    earned += n * y.earnedBytes;
    settled += n * y.earnedBytes * y.settledShare;
  }
  return { cadence: cadence.name, blocks, chainBytes, relayBytes, receiptVerifications: verifs, mintedUnits: minted, settledShare: earned > 0 ? settled / earned : 0 };
}
