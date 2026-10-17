/**
 * Storage settlement: one `storage-settle` block per account per period,
 * carrying the roots of two off-chain records — `publishRoot` (own file index:
 * what it stores, so what it burns) and `serviceRoot` (what it served, so what
 * it is owed). Two roots because the authors differ: the publish record is
 * self-authored, the service record is credible only from receipts OTHER
 * people signed; one signature must never cover both.
 *
 * The provider signs the block but cannot choose the amount: consensus
 * (`ProviderLedger.validate`) re-derives credit from the reader-signed
 * receipts the block carries and converts it with `settlementOutcome`
 * (ARCHITECTURE.md §9). ⚠ The roots and `storedBytes` are not checked at
 * consensus (`StoragePayload.storedBytes` in core/block.ts).
 */

import type { ReceiptLedger } from './read-receipts.js';
import { MIN_DISTINCT_READERS } from './read-receipts.js';
import { hashJson } from '../core/hash.js';

/** Account fields the settlement replaces. Both are hashes of off-chain records. */
export interface StorageRoots {
  /** Commits to the uploader's file index — what it stores, and so what it burns. */
  publishRoot?: string;
  /** Commits to the provider's service record — what it served, and so what it is owed. */
  serviceRoot?: string;
}

/**
 * What a settlement block claims — each number a calculation any node can
 * repeat from evidence, so the payee may sign it.
 */
export interface SettlementClaim extends StorageRoots {
  /** Credited bytes served since the previous settlement, after taper and caps. */
  creditedBytes: number;
  /** Distinct readers who attested (per HUMAN only where a `rootOf` collapse was applied). */
  distinctReaders: number;
  /** Logical bytes the account stores, from its own publish record. */
  storedBytes: number;
  /** The settlement period this covers. */
  periodIndex: number;
}

export interface SettlementOutcome {
  /**
   * Milli-UNIT minted for service. An INTEGER: every node recomputes it, and a
   * float could make two correct nodes reject each other's block mid-chain.
   */
  minted: number;
  /** Milli-UNIT burned for storage. Integer, same reason. */
  burned: number;
  net: number;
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
  storedBytes: number;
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
    storedBytes: args.storedBytes,
    periodIndex: args.periodIndex,
  };
}

/**
 * Re-derive the claim from a `ReceiptLedger` and reject any disagreement.
 * Returns why, or null (SCREENING.md §2). ⚠ Not on the consensus path —
 * `ProviderLedger.validate` does not call it, so its `storedBytes` check is
 * not enforced anywhere.
 */
export function validateSettlement(args: {
  claim: SettlementClaim;
  provider: string;
  receipts: ReceiptLedger;
  /** The stored figure the validator computes from the account's publish record. */
  expectedStoredBytes: number;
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
  if (claim.storedBytes !== args.expectedStoredBytes) {
    // Storage is what gets BURNED, so under-reporting it is the profitable lie.
    return `claimed ${claim.storedBytes} stored bytes, publish record shows ${args.expectedStoredBytes}`;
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
 * stored byte occupies ten bytes of fleet (DECISIONS.md #35).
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
 * Mint and burn for one settlement, derived together so they cannot drift; a
 * provider storing more than it serves settles negative.
 */
export function settlementOutcome(args: {
  claim: SettlementClaim;
  /** Milli-UNIT minted per GB served. Defaults to the network rate. */
  mintMilliPerGB?: number;
  costRatio?: number;
  /** Bytes the account stores for free, not charged. Defaults to the free tier. */
  freeBytes?: number;
}): SettlementOutcome {
  const rate = args.mintMilliPerGB ?? MINT_MILLI_PER_GB_SERVED;
  const ratio = args.costRatio ?? STORE_SERVE_RATIO;
  const free = args.freeBytes ?? FREE_TIER_BYTES;

  // Mint rounds DOWN, burn rounds UP: dust never favours the claimant — at 10B
  // accounts one quantum each is 10M UNITS a period from nothing.
  const minted = Math.floor((args.claim.creditedBytes * rate) / GB_BYTES);
  const chargeable = Math.max(0, args.claim.storedBytes - free);
  const burned = Math.ceil((chargeable * rate * ratio) / GB_BYTES);
  return { minted, burned, net: minted - burned };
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
 * Root of the publish record (what this account has put on the network).
 * Sorted by CID so the root is independent of iteration order.
 */
export function publishRecordRoot(files: ReadonlyArray<{ cid: string; sizeBytes: number }>): string {
  const sorted = [...files].sort((a, b) => (a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0));
  return hashJson({
    v: 1,
    files: sorted.map(f => [f.cid, f.sizeBytes]),
    totalBytes: sorted.reduce((sum, f) => sum + f.sizeBytes, 0),
  });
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

export function storedBytesOf(files: ReadonlyArray<{ sizeBytes: number }>): number {
  return files.reduce((sum, f) => sum + f.sizeBytes, 0);
}
