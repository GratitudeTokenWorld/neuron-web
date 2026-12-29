/**
 * D22 — paying providers for HOLDING (research, 2026-12-21; nothing decided).
 * Write-up: docs/research/2026-12-21/D22-paying-for-holding.md.
 *
 * The options Lucian and the coordinator went through, as one exact-integer
 * ledger: today's rule (storing burns, holding earns nothing), a mint per GB
 * held, a quota in kind, and a transfer of the storer's fee to its holders
 * with any burn share. Every amount is integer milli-UNIT (bigint), charged by
 * the SHIPPING `accruedStorageCharge` / `storageChargeAt` and minted by the
 * shipping `settlementOutcome`; holder shares round down and the dust is
 * destroyed, as the ledger rounds everywhere else.
 *
 * ## Hypotheses and falsifiers
 *
 * - **H-22a** — a transfer (the storer's realised charge split among its
 *   holders, any burn share) lets no coalition of 1–30 humans end with more
 *   UNIT than it started from holding alone. *Falsified if* `holdingNetMilli`
 *   is positive for any k, size, placement or free-tier setting.
 * - **H-22b** — a mint per GB held is unsound once `payable holders × rate`
 *   exceeds the storer's price, and on free-tier bytes at any rate.
 *   *Falsified if* the first profitable k is not `⌊price / rate⌋ + 2`, or a
 *   2-human ring on free bytes nets ≤ 0.
 * - **H-22c** — a quota in kind creates storage on honest disks from junk
 *   unless `holdPerStore ≥` the holders a file may count. *Falsified if* the
 *   surplus is zero at a ratio below the counted holders.
 * - **H-22d** — moving the fee from burn to transfer raises what a
 *   wash-reading ring keeps by exactly the share no longer burned (the burn is
 *   the offset `readCreditWindowMs` was derived from). *Falsified if* the
 *   difference is not `fee × transferShare`.
 * - **H-22e** — under an ASSUMED population, a small burn share already
 *   destroys more than reads create. *Falsified if* the break-even burn share
 *   is above 50 %.
 * - **H-22f** — a claim on a charge the owner's chain has not yet realised can
 *   pay out more than is paid in. *Falsified if* the gap is zero when the
 *   owner's next block reuses its parent's timestamp (T1 allows it).
 *
 * ## Inputs
 *
 * MEASURED/CODE — the charge, mint, window and free-tier rules are the
 * shipping functions and constants. ASSUMED — `SUPPLY_MIX` (who stores what),
 * `HOLDER_MIX` (who offers what disk), the idle-balance charge's parameters
 * (DECISIONS 2026-12-21: "NOT decided, needs more work"; not built), yearly
 * UBI claims by everyone. DERIVED — every table.
 */

import { chargeableBytes } from '../content/storage-charge.js';
import { accruedStorageCharge, coveredUntil, storageChargeAt } from './accrued-charge.js';
import {
  FREE_TIER_BYTES, GB_BYTES, MINT_MILLI_PER_GB_SERVED, STORE_SERVE_RATIO, settlementOutcome, settlementPeriodMs,
} from '../content/storage-settlement.js';
import { MIN_DISTINCT_READERS } from '../content/read-receipts.js';
import { readCreditWindowMs } from '../content/read-credit.js';
import { MAX_REPLICA_TARGET, REDUNDANCY_TARGET } from '../content/custody.js';
import { STORAGE_TIMING_PROFILES } from '../content/provider-ledger.js';
import { MINT_AMOUNT } from '../core/block.js';
import { claimFor, potTable } from '../core/ubi.js';
import { SUPPLY_MIX } from './storage-burn.js';

export const GB = GB_BYTES;
/** The production settlement / charge period: 30 days. */
export const PERIOD_MS = settlementPeriodMs(STORAGE_TIMING_PROFILES.normal!.epochMs);
/** Paid reads of one file by one reader per charge period (`readCreditWindowMs`): 10. */
export const WINDOWS_PER_PERIOD = Math.round(PERIOD_MS / readCreditWindowMs(PERIOD_MS, STORE_SERVE_RATIO));
/** Today's price in milli-UNIT per GiB per period, read back from the shipping charge. */
export const PRICE_MILLI_PER_GB_PERIOD = Number(accruedStorageCharge({ storedBytes: GB, fromTs: 0, toTs: PERIOD_MS, freeBytes: 0, periodMs: PERIOD_MS }));

// ── 1. The options ───────────────────────────────────────────────────────────

export type HoldingRule =
  /** Storing burns; holding earns nothing (DECISIONS #33, #34, D2). */
  | { kind: 'today' }
  /** Option 1: every holder mints per GiB held; the storer still burns. */
  | { kind: 'mint'; milliPerGBHolderPeriod: number; payFreeBytes: boolean }
  /** Option 3: hold `holdPerStore` GiB to store 1 GiB without the fee; no UNIT for holding. */
  | { kind: 'quota'; holdPerStore: number; countedHolders: number }
  /**
   * Option 4: the storer's realised charge goes to its holders; `burnPermille`
   * of it is still destroyed. `freeTier: 'minted'` also mints, at the same
   * holder rate, for the bytes inside each human's free gigabyte.
   */
  | { kind: 'transfer'; burnPermille: number; freeTier: 'unpaid' | 'minted' };

export interface CoalitionArgs {
  rule: HoldingRule;
  /** Colluding humans (one account each: sub-accounts collapse to their human). */
  k: number;
  /** Junk each member uploads. */
  storedBytesEach: number;
  /** false = the same ledger with no free gigabyte. */
  freeTier: boolean;
  /** Copies the network keeps per file. */
  copies?: number;
  /**
   * 'attacker': every paid holder slot the rule allows is a coalition member
   * (the owner writes its own holder list). 'honest': `copies` holders, as
   * many inside the coalition as it has other members.
   */
  placement: 'attacker' | 'honest';
  /**
   * Reads among the members: none; one paid read per file per reader per
   * window credited to ONE provider (#69, the honest client); or one per
   * provider (the reader-side rule skipped — ARCHITECTURE §13 S4).
   */
  reads: 'none' | 'rule-following' | 'modified-client';
  /** Real outside readers, each reading every coalition file once per window. */
  externalReadersPerWindow?: number;
  /** The charge period: 10 UNIT per chargeable GiB per this long (default 30 days). */
  chargePeriodMs?: number;
}

export interface CoalitionResult {
  insideHolders: number;
  outsideHolders: number;
  /** Storage fee the coalition's members paid, per period. */
  feeMilli: bigint;
  /** Destroyed per period (burn share + rounding dust). */
  burnedMilli: bigint;
  /** Holding pay that reached coalition members / honest outsiders. */
  holdingPayInMilli: bigint;
  holdingPayOutMilli: bigint;
  /** Created by the holding rule itself (a mint rule, or the minted free tier). */
  holdingMintedMilli: bigint;
  /** THE soundness figure: what holding alone leaves the coalition, per period. > 0 = unsound. */
  holdingNetMilli: bigint;
  /** Read mints from the members reading each other. */
  washMintMilli: bigint;
  /** Read mints from real outside readers — service, not an exploit. */
  externalReadMintMilli: bigint;
  /** Everything together, per period. */
  netMilli: bigint;
  /** Created − destroyed network-wide by this activity, per period. */
  supplyDeltaMilli: bigint;
  /** Quota rule only: bytes of honest disk the coalition's surplus quota lets it occupy. */
  honestDiskTakenBytes: number;
  /** Bytes of its own disk the coalition fills to get there. */
  ownDiskUsedBytes: number;
}

function mintFor(creditedBytes: number): bigint {
  return BigInt(settlementOutcome({ claim: { creditedBytes, distinctReaders: MIN_DISTINCT_READERS, periodIndex: 1 } }).minted);
}

function feeFor(storedBytes: number, freeBytes: number, periodMs: number): bigint {
  // 10 UNIT per GiB per `periodMs`: the shipping accrual over one period of that length.
  return accruedStorageCharge({ storedBytes, fromTs: 0, toTs: periodMs, freeBytes, periodMs });
}

/**
 * One period of a k-human coalition, each storing `storedBytesEach` of junk
 * and holding it for the others. Symmetric, so one member's flows × k.
 */
export function coalitionPeriod(args: CoalitionArgs): CoalitionResult {
  const { rule, k, storedBytesEach: S } = args;
  const copies = args.copies ?? REDUNDANCY_TARGET;
  const periodMs = args.chargePeriodMs ?? PERIOD_MS;
  const free = args.freeTier ? FREE_TIER_BYTES : 0;
  const others = Math.max(0, k - 1);
  const K = BigInt(k);

  // Who holds each member's junk.
  let inside: number, outside: number;
  if (args.placement === 'honest') {
    inside = Math.min(others, copies);
    outside = copies - inside;
  } else if (rule.kind === 'mint') {
    inside = Math.min(others, MAX_REPLICA_TARGET);   // the target is attacker-written, capped at 30
    outside = 0;
  } else if (rule.kind === 'quota') {
    inside = Math.min(others, rule.countedHolders);
    outside = 0;
  } else {
    inside = Math.min(others, copies);
    // A lone human cannot list itself: its payees, if any, are outsiders.
    outside = others === 0 ? copies : 0;
  }

  let fee = feeFor(S, free, periodMs);
  let burned = fee, payIn = 0n, payOut = 0n, holdingMinted = 0n;
  let honestDiskTaken = 0;

  if (rule.kind === 'mint') {
    const eligible = rule.payFreeBytes ? S : chargeableBytes(S, free);
    const perHolder = BigInt(Math.floor((eligible * rule.milliPerGBHolderPeriod) / GB));
    payIn = perHolder * BigInt(inside);
    payOut = perHolder * BigInt(outside);
    holdingMinted = payIn + payOut;
  } else if (rule.kind === 'transfer') {
    const share = BigInt(1000 - rule.burnPermille);
    const payout = (fee * share) / 1000n;
    // The minted free tier: the same holder rate on the bytes inside the free gigabyte.
    const freeMint = rule.freeTier === 'minted' && free > 0
      ? (feeFor(Math.min(S, free), 0, periodMs) * share) / 1000n : 0n;
    const pot = payout + freeMint;
    const holders = BigInt(inside + outside);
    const perHolder = holders > 0n ? pot / holders : 0n;
    payIn = perHolder * BigInt(inside);
    payOut = perHolder * BigInt(outside);
    holdingMinted = freeMint;
    burned = fee + freeMint - payIn - payOut;        // burn share + dust; nothing else leaves
  } else if (rule.kind === 'quota') {
    const quota = Math.floor((inside * S) / rule.holdPerStore);
    const owed = chargeableBytes(S, free);
    fee = feeFor(Math.max(0, owed - quota), 0, periodMs);
    burned = fee;
    // Quota left after its own junk is storage on honest disks, at `copies` copies.
    honestDiskTaken = Math.max(0, quota - owed) * copies;
  }

  // Reads among the members: needs the distinct-reader floor (counted in humans).
  let wash = 0n;
  if (args.reads !== 'none' && inside > 0 && others >= MIN_DISTINCT_READERS) {
    const providers = args.reads === 'modified-client' ? inside : 1;
    wash = mintFor(others * WINDOWS_PER_PERIOD * S) * BigInt(providers);
  }
  // Real readers: each credits one provider per window; the coalition earns its holders' share.
  const R = args.externalReadersPerWindow ?? 0;
  const holdersTotal = inside + outside;
  let external = 0n, externalOut = 0n;
  if (R >= MIN_DISTINCT_READERS && holdersTotal > 0) {
    const all = mintFor(R * WINDOWS_PER_PERIOD * S);
    external = (all * BigInt(inside)) / BigInt(holdersTotal);
    externalOut = all - external;
  }

  const holdingNet = payIn - fee;
  return {
    insideHolders: inside,
    outsideHolders: outside,
    feeMilli: fee * K,
    burnedMilli: burned * K,
    holdingPayInMilli: payIn * K,
    holdingPayOutMilli: payOut * K,
    holdingMintedMilli: holdingMinted * K,
    holdingNetMilli: holdingNet * K,
    washMintMilli: wash * K,
    externalReadMintMilli: external * K,
    netMilli: (holdingNet + wash + external) * K,
    supplyDeltaMilli: (holdingMinted + wash + external + externalOut - burned) * K,
    honestDiskTakenBytes: honestDiskTaken * k,
    ownDiskUsedBytes: inside * S * k,
  };
}

/** The rules compared, with the labels the tables use. */
export const RULES: ReadonlyArray<{ label: string; rule: HoldingRule }> = [
  { label: 'today (burn 100 %)', rule: { kind: 'today' } },
  { label: 'mint 1/GiB held, paid bytes', rule: { kind: 'mint', milliPerGBHolderPeriod: 1_000, payFreeBytes: false } },
  { label: 'mint 1/GiB held, all bytes', rule: { kind: 'mint', milliPerGBHolderPeriod: 1_000, payFreeBytes: true } },
  { label: 'mint 1/3 per GiB held, paid bytes', rule: { kind: 'mint', milliPerGBHolderPeriod: 333, payFreeBytes: false } },
  { label: 'quota: hold 10, store 1', rule: { kind: 'quota', holdPerStore: 10, countedHolders: REDUNDANCY_TARGET } },
  { label: 'quota: hold 2, store 1', rule: { kind: 'quota', holdPerStore: 2, countedHolders: REDUNDANCY_TARGET } },
  { label: 'transfer 100 %', rule: { kind: 'transfer', burnPermille: 0, freeTier: 'unpaid' } },
  { label: 'transfer 75 / burn 25', rule: { kind: 'transfer', burnPermille: 250, freeTier: 'unpaid' } },
  { label: 'transfer 50 / burn 50', rule: { kind: 'transfer', burnPermille: 500, freeTier: 'unpaid' } },
  { label: 'transfer 25 / burn 75', rule: { kind: 'transfer', burnPermille: 750, freeTier: 'unpaid' } },
  { label: 'transfer 100 % + minted free tier', rule: { kind: 'transfer', burnPermille: 0, freeTier: 'minted' } },
];

export interface SoundnessRow {
  label: string;
  /** Worst (largest) holding-only net over k = 1…30, per MEMBER per period, and where. */
  worstHoldingNetPerMemberMilli: bigint;
  worstAt: { k: number; storedGiB: number; freeTier: boolean; placement: 'attacker' | 'honest' };
  /** Smallest k with a positive holding-only net, or null: sound. */
  firstProfitableK: number | null;
  sound: boolean;
}

/** Sizes swept: inside the free tier, at it, just over, typical, large (GiB). */
export const SWEEP_GIB = [0.5, 1, 2, 5, 100, 2048] as const;

/**
 * The soundness table: for each rule, the best a coalition of 1–30 humans can
 * do from holding alone, over sizes, both placements, with and without the
 * free tier. Exact integers throughout.
 */
export function soundnessTable(rules: ReadonlyArray<{ label: string; rule: HoldingRule }> = RULES): SoundnessRow[] {
  return rules.map(({ label, rule }) => {
    let worst = -(1n << 100n);
    let worstAt: SoundnessRow['worstAt'] = { k: 1, storedGiB: 0, freeTier: true, placement: 'attacker' };
    let firstK: number | null = null;
    for (let k = 1; k <= 30; k++) {
      for (const g of SWEEP_GIB) {
        for (const freeTier of [true, false]) {
          for (const placement of ['attacker', 'honest'] as const) {
            const r = coalitionPeriod({ rule, k, storedBytesEach: g * GB, freeTier, placement, reads: 'none' });
            const perMember = r.holdingNetMilli / BigInt(k);
            if (perMember > worst) { worst = perMember; worstAt = { k, storedGiB: g, freeTier, placement }; }
            if (perMember > 0n && firstK === null) firstK = k;
          }
        }
      }
    }
    return { label, worstHoldingNetPerMemberMilli: worst, worstAt, firstProfitableK: firstK, sound: firstK === null };
  });
}

// ── 2. Supply: created vs destroyed, with the idle charge and the UBI pot ────

/**
 * ASSUMED: who offers how much disk. No population exists to measure. Chosen
 * so the fleet (382.8 GiB per human) covers `SUPPLY_MIX`'s demand at ten
 * copies (350.3 GiB per human); every output of `holdingSupplyFlow` inherits
 * the label.
 */
export const HOLDER_MIX: ReadonlyArray<{ name: string; share: number; offeredGiB: number }> = [
  { name: 'none', share: 0.50, offeredGiB: 0 },
  { name: 'phone', share: 0.30, offeredGiB: 16 },
  { name: 'laptop', share: 0.14, offeredGiB: 200 },
  { name: 'desktop', share: 0.05, offeredGiB: 2_000 },
  { name: 'server', share: 0.01, offeredGiB: 25_000 },
];

/**
 * ASSUMED (a simplification of Lucian's draft — DECISIONS 2026-12-21: "NOT
 * decided, needs more work"; not built): once a year, 50 % of a human's
 * balance above 2M UNIT goes to the UBI pot. His draft charges at each
 * crossing and shares to every main account directly.
 */
export const IDLE_CHARGE = { thresholdMilli: 2n * MINT_AMOUNT, permille: 500, everyPeriods: 12 } as const;

export interface SupplyArgs {
  humans: number;
  years: number;
  burnPermille: number;
  freeTier: 'unpaid' | 'minted';
  idleCharge: boolean;
  /** The charge period (price): default 30 days; 1 day = Lucian's "10 per GB per day". */
  chargePeriodMs?: number;
}

export interface SupplyYear {
  year: number;
  grantsMilli: bigint;
  readMintMilli: bigint;
  freeTierMintMilli: bigint;
  burnedMilli: bigint;
  transferredMilli: bigint;
  idleChargedMilli: bigint;
  ubiPaidMilli: bigint;
  supplyMilli: bigint;
  /** Largest and median balance among humans at the year's end (milli-UNIT). */
  maxBalanceMilli: bigint;
  medianBalanceMilli: bigint;
}

export interface SupplyResult {
  years: SupplyYear[];
  /** Σ balances + what the pot still holds. Must equal created − destroyed. */
  heldMilli: bigint;
  createdMilli: bigint;
  destroyedMilli: bigint;
}

/**
 * Created vs destroyed over `years` for `humans` humans who all join at the
 * start (so grants are year 1 only and the later years show the steady flow).
 * One representative chain per (storing class × holder class), driven through
 * the shipping charge rule; charges and read mints are pooled and paid to the
 * holder classes in proportion to the disk they offer. The UBI share is the
 * shipping `potTable` / `claimFor`.
 */
export function holdingSupplyFlow(args: SupplyArgs): SupplyResult {
  const periodMs = args.chargePeriodMs ?? PERIOD_MS;
  const share = BigInt(1000 - args.burnPermille);
  const chains = SUPPLY_MIX.flatMap((s, i) => HOLDER_MIX.map((h, j) => ({
    i, j, n: Math.round(args.humans * s.share * h.share), storedBytes: s.storedBytes,
    creditedPerPeriod: s.creditedPerPeriod, offered: h.offeredGiB, balance: MINT_AMOUNT, ts: 0,
  }))).filter((c) => c.n > 0);
  const humans = chains.reduce((a, c) => a + c.n, 0);
  const fleet = chains.reduce((a, c) => a + BigInt(c.offered) * BigInt(c.n), 0n);

  const grants = MINT_AMOUNT * BigInt(humans);
  let created = grants, destroyed = 0n, potHeld = 0n;
  const pooled = new Map<number, bigint>();
  const claimers = new Map<number, number>();
  const opens = new Map([[0, humans]]);
  const UBI_WINDOW = 10;
  const out: SupplyYear[] = [];
  let yr: SupplyYear | undefined;
  // One charge period is one step; the year is `everyPeriods` of the 30-day period.
  const stepsPerYear = Math.round((IDLE_CHARGE.everyPeriods * PERIOD_MS) / periodMs);

  for (let step = 1; step <= args.years * stepsPerYear; step++) {
    const year = Math.ceil(step / stepsPerYear);
    if (!yr || yr.year !== year) {
      yr = {
        year, grantsMilli: year === 1 ? grants : 0n, readMintMilli: 0n, freeTierMintMilli: 0n, burnedMilli: 0n,
        transferredMilli: 0n, idleChargedMilli: 0n, ubiPaidMilli: 0n, supplyMilli: 0n, maxBalanceMilli: 0n, medianBalanceMilli: 0n,
      };
      out.push(yr);
    }
    let pool = 0n;
    for (const c of chains) {
      const ts = c.ts + periodMs;
      // The shipping rule, at this model's price: storageChargeAt reads the 30-day
      // period, so a shorter charge period is the same accrual over a scaled interval.
      const charge = storageChargeAt(
        { type: 'update', timestamp: 0, balance: c.balance, storedBytes: c.storedBytes }, PERIOD_MS,
      );
      const payout = (charge * share) / 1000n;
      const freeMint = args.freeTier === 'minted'
        ? (feeFor(Math.min(c.storedBytes, FREE_TIER_BYTES), 0, PERIOD_MS) * share) / 1000n : 0n;
      // Reads are per 30 days in SUPPLY_MIX; scale to the step.
      const mint = mintFor(Math.floor((c.creditedPerPeriod * periodMs) / PERIOD_MS));
      const n = BigInt(c.n);
      c.balance -= charge;
      c.ts = ts;
      pool += (payout + freeMint + mint) * n;
      created += (freeMint + mint) * n;
      destroyed += (charge - payout) * n;
      yr.readMintMilli += mint * n;
      yr.freeTierMintMilli += freeMint * n;
      yr.burnedMilli += (charge - payout) * n;
      yr.transferredMilli += payout * n;
    }
    // Holders are paid in proportion to the disk they offer (ASSUMED filled pro rata).
    let paid = 0n;
    for (const c of chains) {
      const income = fleet > 0n ? (pool * BigInt(c.offered)) / fleet : 0n;
      c.balance += income;
      paid += income * BigInt(c.n);
    }
    destroyed += pool - paid;                          // rounding dust
    yr.burnedMilli += pool - paid;

    if (step % stepsPerYear === 0) {
      // Year end: everyone checkpoints — claims the UBI share of closed years, then the idle charge.
      const table = potTable({ opens, pooled, claimers }, year - 1, UBI_WINDOW);
      const claim = claimFor(table, 0, year - 2, year, UBI_WINDOW);   // exactly the year just closed
      if (claim.ubi > 0n) {
        for (const c of chains) c.balance += claim.ubi;
        claimers.set(year - 1, humans);
        const total = claim.ubi * BigInt(humans);
        potHeld -= total;
        yr.ubiPaidMilli += total;
      }
      if (args.idleCharge) {
        let taken = 0n;
        for (const c of chains) {
          if (c.balance <= IDLE_CHARGE.thresholdMilli) continue;
          const take = ((c.balance - IDLE_CHARGE.thresholdMilli) * BigInt(IDLE_CHARGE.permille)) / 1000n;
          c.balance -= take;
          taken += take * BigInt(c.n);
        }
        if (taken > 0n) pooled.set(year, (pooled.get(year) ?? 0n) + taken);
        potHeld += taken;
        yr.idleChargedMilli += taken;
      }
      const sorted = chains.flatMap((c) => [{ b: c.balance, n: c.n }]).sort((a, b) => (a.b < b.b ? -1 : a.b > b.b ? 1 : 0));
      yr.maxBalanceMilli = sorted[sorted.length - 1]!.b;
      let seen = 0;
      for (const s of sorted) { seen += s.n; if (seen * 2 >= humans) { yr.medianBalanceMilli = s.b; break; } }
      yr.supplyMilli = created - destroyed;
    }
  }
  const held = chains.reduce((a, c) => a + c.balance * BigInt(c.n), 0n) + potHeld;
  return { years: out, heldMilli: held, createdMilli: created, destroyedMilli: destroyed };
}

/**
 * The burn share (permille) at which the steady flow destroys exactly what
 * reads create, under the ASSUMED mix while every storer is still covered:
 * read mints ÷ charges, from the first period.
 */
export function breakEvenBurnPermille(): number {
  let charges = 0n, mints = 0n;
  for (const s of SUPPLY_MIX) {
    const n = BigInt(Math.round(s.share * 1_000_000));
    charges += feeFor(s.storedBytes, FREE_TIER_BYTES, PERIOD_MS) * n;
    mints += mintFor(s.creditedPerPeriod) * n;
  }
  return Number((mints * 1_000_000n) / charges) / 1000;
}

// ── 3. Free-tier files: what a holder is paid per GiB, and who gets the last disk ──

/** milli-UNIT a holder earns per GiB held per period from an owner storing `storedBytes` (10 copies). */
export function holderRateMilliPerGB(storedBytes: number, burnPermille: number, freeTier: 'unpaid' | 'minted'): number {
  if (storedBytes <= 0) return 0;
  const share = BigInt(1000 - burnPermille);
  const payout = (feeFor(storedBytes, FREE_TIER_BYTES, PERIOD_MS) * share) / 1000n;
  const freeMint = freeTier === 'minted' ? (feeFor(Math.min(storedBytes, FREE_TIER_BYTES), 0, PERIOD_MS) * share) / 1000n : 0n;
  // Per held GiB: the pot over (10 copies × the owner's GiB).
  return Number(((payout + freeMint) * BigInt(GB)) / BigInt(REDUNDANCY_TARGET) / BigInt(Math.floor(storedBytes)));
}

export type AdmissionRule =
  /** Holders take what they are asked to, whoever owns it (the shipping client). */
  | 'neutral'
  /** Holders fill with the best-paying owners first (a modified client). */
  | 'rational'
  /** Rational, but paid bytes count only while free-only bytes are carried in the network's proportion. */
  | 'carry-in-proportion';

export interface PlacementRow {
  /** Demand ÷ fleet capacity. */
  utilisation: number;
  rule: AdmissionRule;
  freeTier: 'unpaid' | 'minted';
  /** Mean copies a free-only account's files get (of 10). */
  freeOnlyCopies: number;
  /** Mean copies over the paying accounts, weighted by bytes. */
  payingCopies: number;
  /** Share of humans whose files sit below the target on average. */
  humansBelowTarget: number;
}

/**
 * Who gets the last disk. `SUPPLY_MIX` accounts ask for ten copies each on a
 * fleet of `demand / utilisation`; holders admit by `rule`. A class that the
 * remaining disk cannot fill gets it spread evenly (mean copies), so the
 * result is not an artefact of whole-class rounding. Per 1,000,000 humans,
 * DERIVED from the ASSUMED mix.
 */
export function freeTierPlacement(utilisation: number, rule: AdmissionRule, freeTier: 'unpaid' | 'minted', burnPermille = 0): PlacementRow {
  const N = 1_000_000;
  const classes = SUPPLY_MIX.map((s) => ({
    n: Math.round(s.share * N), bytes: s.storedBytes, want: Math.round(s.share * N) * s.storedBytes * REDUNDANCY_TARGET,
    rate: holderRateMilliPerGB(s.storedBytes, burnPermille, freeTier), copies: 0,
  }));
  const demand = classes.reduce((a, c) => a + c.want, 0);
  let capacity = demand / utilisation;
  const fill = (c: typeof classes[number]) => {
    const got = Math.min(c.want, Math.max(0, capacity));
    c.copies = (REDUNDANCY_TARGET * got) / c.want;
    capacity -= got;
  };
  const uniform = classes.every((c) => c.rate === classes[0]!.rate);
  if (rule === 'neutral' || uniform) {
    // No owner is preferred: every file is as likely as any other to miss a copy.
    for (const c of classes) c.copies = Math.min(REDUNDANCY_TARGET, REDUNDANCY_TARGET / utilisation);
  } else {
    const order = [...classes].sort((a, b) => b.rate - a.rate);
    // Carry-in-proportion: paid bytes count only beside the holder's share of unpaid ones, so those go first.
    if (rule === 'carry-in-proportion') for (const c of order.filter((x) => x.rate === 0)) fill(c);
    for (const c of order) if (!(rule === 'carry-in-proportion' && c.rate === 0)) fill(c);
  }
  const freeOnly = classes.find((c) => c.bytes <= FREE_TIER_BYTES)!;
  const paying = classes.filter((c) => c.bytes > FREE_TIER_BYTES);
  const payingCopies = paying.reduce((a, c) => a + c.copies * c.want, 0) / paying.reduce((a, c) => a + c.want, 0);
  const below = classes.filter((c) => c.copies < REDUNDANCY_TARGET - 1e-9).reduce((a, c) => a + c.n, 0);
  return { utilisation, rule, freeTier, freeOnlyCopies: freeOnly.copies, payingCopies, humansBelowTarget: below / N };
}

/** Share of all stored bytes that belong to accounts inside the free tier (ASSUMED mix). */
export function freeOnlyByteShare(): { bytes: number; humans: number } {
  let free = 0, all = 0, humans = 0;
  for (const s of SUPPLY_MIX) {
    all += s.share * s.storedBytes;
    if (s.storedBytes <= FREE_TIER_BYTES) { free += s.share * s.storedBytes; humans += s.share; }
  }
  return { bytes: free / all, humans };
}

// ── 4. Absent owners ─────────────────────────────────────────────────────────

export interface AbsentOwner {
  /** What the owner's first block after the absence realises (shipping `storageChargeAt`). */
  realisedMilli: bigint;
  /** What the time alone would have accrued — the difference is dropped, never owed. */
  accruedMilli: bigint;
  /** Days of the absence the balance covered (`coveredUntil`). */
  coveredDays: number;
  /** Paid to each of the ten holders at that block under the transfer. */
  perHolderMilli: bigint;
  /** GiB-months each holder carried before anything was payable. */
  holderGiBMonthsUnpaidUntilReturn: number;
}

/** An owner storing `storedBytes` with `balanceMilli` writes nothing for `daysAbsent`, then one block. */
export function absentOwner(args: { storedBytes: number; balanceMilli: bigint; daysAbsent: number; burnPermille: number }): AbsentOwner {
  const DAY = 24 * 3600 * 1000;
  const toTs = args.daysAbsent * DAY;
  const parent = { type: 'update', timestamp: 0, balance: args.balanceMilli, storedBytes: args.storedBytes };
  const realised = storageChargeAt(parent, toTs);
  const accrued = accruedStorageCharge({ storedBytes: args.storedBytes, fromTs: 0, toTs, periodMs: PERIOD_MS });
  const until = coveredUntil({ balance: args.balanceMilli, ts: 0, storedBytes: args.storedBytes });
  const payout = (realised * BigInt(1000 - args.burnPermille)) / 1000n;
  return {
    realisedMilli: realised,
    accruedMilli: accrued,
    coveredDays: until === null ? args.daysAbsent : Math.min(args.daysAbsent, Math.floor(until / DAY)),
    perHolderMilli: payout / BigInt(REDUNDANCY_TARGET),
    holderGiBMonthsUnpaidUntilReturn: (args.storedBytes / GB) * (args.daysAbsent / 30),
  };
}

/**
 * H-22f: holders claim their share of the accrual at `claimTs` BEFORE the
 * owner's next block; the owner then writes that block with its parent's
 * timestamp (T1 only asks for monotone; nothing at consensus knows "now" —
 * ARCHITECTURE §13 S37). Returns paid out − paid in.
 */
export function earlyClaimGap(args: { storedBytes: number; balanceMilli: bigint; claimDays: number }): { paidOutMilli: bigint; paidInMilli: bigint; gapMilli: bigint } {
  const parent = { type: 'update', timestamp: 0, balance: args.balanceMilli, storedBytes: args.storedBytes };
  const paidOut = storageChargeAt(parent, args.claimDays * 24 * 3600 * 1000);
  const paidIn = storageChargeAt(parent, 0);          // the owner's next block, back-dated to its parent
  return { paidOutMilli: paidOut, paidInMilli: paidIn, gapMilli: paidOut - paidIn };
}

/** The mint a wash-reading ring keeps per GiB per period, and the fee that offsets it. */
export function ringYield(k: number, burnPermille: number, reads: 'rule-following' | 'modified-client'): { perMemberNetMilli: bigint; feeMilli: bigint; washMilli: bigint } {
  const S = 2 * GB;                                   // one chargeable GiB each
  const r = coalitionPeriod({
    rule: burnPermille === 1000 ? { kind: 'today' } : { kind: 'transfer', burnPermille, freeTier: 'unpaid' },
    k, storedBytesEach: S, freeTier: true, placement: 'attacker', reads,
  });
  const K = BigInt(k);
  return { perMemberNetMilli: r.netMilli / K, feeMilli: r.feeMilli / K, washMilli: r.washMintMilli / K };
}

export { MINT_MILLI_PER_GB_SERVED, FREE_TIER_BYTES, REDUNDANCY_TARGET, MAX_REPLICA_TARGET };
