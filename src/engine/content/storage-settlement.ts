/**
 * Storage settlement: one `storage-settle` block per provider per period,
 * carrying reader-signed receipts and the root of its service record
 * (`serviceRoot`: what it served, so what it is owed).
 *
 * A settle only MINTS. Since D2 (DECISIONS.md 2026-12-19) storing is paid on
 * the storer's own chain by every block it writes (`storage-charge.ts`), so a
 * provider no longer pays a burn it cannot control, a settle never nets
 * negative, and a period is never refused for storing more than serving.
 *
 * The provider signs the block but cannot choose the amount: consensus
 * (`ProviderLedger.validate`) re-derives credit from the receipts the block
 * carries and converts it with `settlementOutcome` (ARCHITECTURE.md §9).
 */

import type { ReceiptLedger } from './read-receipts.js';
import { MIN_DISTINCT_READERS } from './read-receipts.js';
import { hashJson } from '../core/hash.js';

/** Account fields the settlement replaces: a hash of the off-chain service record. */
export interface StorageRoots {
  /** Commits to the provider's service record — what it served, and so what it is owed. */
  serviceRoot?: string;
}

/**
 * What a settlement block claims — each number a calculation any node can
 * repeat from evidence, so the payee may sign it.
 */
export interface SettlementClaim extends StorageRoots {
  /** Credited bytes served since the previous settlement, after the per-file repeat rule and caps. */
  creditedBytes: number;
  /** Distinct readers who attested (per HUMAN only where a `rootOf` collapse was applied). */
  distinctReaders: number;
  /** The settlement period this covers. */
  periodIndex: number;
}

export interface SettlementOutcome {
  /**
   * Milli-UNIT minted for service. An INTEGER: every node recomputes it, and a
   * float could make two correct nodes reject each other's block mid-chain.
   */
  minted: number;
}

/**
 * Build a claim from a `ReceiptLedger` (which applies the per-reader cap and
 * distinct-reader floor). No production caller — the live path is
 * `EngineLedger` → `ProviderLedger.settlementCredit`. `rootOf` is accepted but
 * unused.
 */
export function settlementFromReceipts(args: {
  provider: string;
  receipts: ReceiptLedger;
  periodIndex: number;
  roots: StorageRoots;
  /** Collapses sub-account keys to their human. */
  rootOf?: (id: string) => string;
}): SettlementClaim {
  const e = args.receipts.earnings(args.provider);
  return {
    ...args.roots,
    creditedBytes: e.payableBytes,
    distinctReaders: e.distinctReaders,
    periodIndex: args.periodIndex,
  };
}

/**
 * Re-derive the claim from a `ReceiptLedger` and reject any disagreement.
 * Returns why, or null (SCREENING.md §2). Not on the consensus path —
 * `ProviderLedger.validate` re-derives from the receipts in the block.
 */
export function validateSettlement(args: {
  claim: SettlementClaim;
  provider: string;
  receipts: ReceiptLedger;
  previousPeriodIndex: number;
}): string | null {
  const { claim } = args;
  if (!Number.isFinite(claim.creditedBytes) || claim.creditedBytes < 0) {
    return 'creditedBytes must be a finite, non-negative number';
  }
  if (claim.periodIndex <= args.previousPeriodIndex) {
    // Baselines have moved; replaying a period would pay twice.
    return `period ${claim.periodIndex} is not after ${args.previousPeriodIndex}`;
  }

  const derived = args.receipts.earnings(args.provider);
  if (claim.creditedBytes > derived.payableBytes) {
    return `claimed ${claim.creditedBytes} credited bytes, receipts support ${derived.payableBytes}`;
  }
  if (claim.distinctReaders !== derived.distinctReaders) {
    return `claimed ${claim.distinctReaders} distinct readers, receipts show ${derived.distinctReaders}`;
  }
  if (derived.distinctReaders < MIN_DISTINCT_READERS && claim.creditedBytes > 0) {
    return `only ${derived.distinctReaders} distinct reader(s) — below the floor of ${MIN_DISTINCT_READERS}`;
  }
  return null;
}

/** Bytes in a gigabyte (binary). */
export const GB_BYTES = 1024 * 1024 * 1024;

/**
 * Milli-UNIT minted per GB **served** (1 UNIT/GB; amounts are integer
 * milli-UNIT). Pure denomination — scaling it changes nothing real
 * (`sim/token-economy.ts`); only `STORE_SERVE_RATIO` matters. ARCHITECTURE.md §9.
 */
export const MINT_MILLI_PER_GB_SERVED = 1_000;

/**
 * Storing one byte beyond the free tier costs what serving ten earns. Mirrors
 * `sim/token-economy.ts` → `COST_RATIO` and equals `REDUNDANCY_TARGET`: a
 * stored byte occupies ten bytes of fleet (DECISIONS.md #35). Charged on the
 * storer's chain (`storage-charge.ts`).
 */
export const STORE_SERVE_RATIO = 10;

/**
 * Lifetime free storage per human: 1 GB, decided by fleet footprint (~1.1% of
 * world storage at 10B humans, vs ~11.4% for 10 GB). NOT justified by
 * wash-reading (DECISIONS.md D3). Raising a floor later is safe; lowering one
 * bills people for data they were told was free.
 */
export const FREE_TIER_BYTES = 1 * GB_BYTES;

/**
 * What one settlement mints: 1 UNIT per credited GB, rounded DOWN — dust never
 * favours the claimant (at 10B accounts one quantum each is 10M UNIT a period
 * from nothing). Storage is not charged here (D2: `storage-charge.ts`).
 */
export function settlementOutcome(args: {
  claim: SettlementClaim;
  /** Milli-UNIT minted per GB served. Defaults to the network rate. */
  mintMilliPerGB?: number;
}): SettlementOutcome {
  const rate = args.mintMilliPerGB ?? MINT_MILLI_PER_GB_SERVED;
  return { minted: Math.floor((args.claim.creditedBytes * rate) / GB_BYTES) };
}

/** Settlement period: 30 epochs (30 days at production timing). */
export function settlementPeriodMs(epochMs: number): number {
  return epochMs * 30;
}

/**
 * This account's settlement slot within the period, hashed from its id so
 * settlement spreads with no coordination (DECISIONS.md #32). Callers use
 * minute slots, not days, so load is a trickle rather than a daily spike.
 */
export function settlementSlot(accountId: string, slotsInPeriod: number): number {
  let h = 2166136261;
  for (let i = 0; i < accountId.length; i++) {
    h ^= accountId.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  h ^= h >>> 15;
  h = Math.imul(h, 2246822507) >>> 0;
  // `>>> 0` before the modulo, or the slot can come out negative.
  h = (h ^ (h >>> 13)) >>> 0;
  return h % Math.max(1, slotsInPeriod);
}

export function periodIndexAt(now: number, periodMs: number): number {
  return Math.floor(now / periodMs);
}

/**
 * Minimum credited bytes before settling is worth a block. Below it credit
 * accrues for free (receipts are cumulative); measured to cut claim volume
 * ~65× in `sim/reward-formula.ts`.
 */
export const MIN_SETTLE_BYTES = 64 * 1024 * 1024;

/**
 * Due when the period is unsettled, enough is pending, and the clock has
 * reached this account's slot — a floor, not an exact match, so a node
 * offline at its slot still settles on return.
 */
export function settlementDue(args: {
  accountId: string;
  now: number;
  periodMs: number;
  lastSettledPeriod: number;
  pendingBytes: number;
  minBytes?: number;
}): { due: boolean; periodIndex: number; reason: string } {
  const periodIndex = periodIndexAt(args.now, args.periodMs);
  const min = args.minBytes ?? MIN_SETTLE_BYTES;
  if (periodIndex <= args.lastSettledPeriod) {
    return { due: false, periodIndex, reason: `period ${periodIndex} already settled` };
  }
  if (args.pendingBytes < min) {
    return { due: false, periodIndex, reason: `only ${args.pendingBytes} byte(s) pending, below ${min}` };
  }
  const slots = Math.max(1, Math.floor(args.periodMs / 60_000));
  const slot = settlementSlot(args.accountId, slots);
  const elapsedSlots = Math.floor((args.now % args.periodMs) / 60_000);
  if (elapsedSlots < slot) {
    return { due: false, periodIndex, reason: `slot ${slot} not reached (at ${elapsedSlots})` };
  }
  return { due: true, periodIndex, reason: `due in slot ${slot}` };
}

/**
 * Root of the service record (served bytes per counterparty), built from
 * SETTLED baselines so it commits to what the chain already accepted.
 */
export function serviceRecordRoot(settled: ReadonlyMap<string, number>): string {
  const entries = [...settled.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return hashJson({
    v: 1,
    readers: entries,
    totalBytes: entries.reduce((sum, [, bytes]) => sum + bytes, 0),
  });
}
