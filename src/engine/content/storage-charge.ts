/**
 * The storage charge (DECISIONS.md 2026-12-19 D2): storing bytes beyond the
 * free tier is paid from the storer's OWN balance, on its OWN chain, and the
 * charge is burned — nobody receives it.
 *
 * Storage is account state. Every linked block carries `storedBytes`, the
 * total the account's latest `storage-commit` declared; only a commit changes
 * it. Every linked block also carries `storageCharge`: what holding the
 * parent's `storedBytes` cost from the parent's timestamp to its own, capped
 * at the parent's balance. Time passing writes no block — the charge for it is
 * realised by the account's next own block (lazy accrual), and a skipped month
 * is still charged because the charge counts time, not blocks.
 *
 * Both are decided from the block and its parent alone (`chainStepError`), so
 * a held chain and a light (G2) claim apply the same rule, and the charge is
 * the same on every replay order: it reads only the account's own chain.
 *
 * Not debt: a charge is capped at the balance and the remainder is dropped.
 * What runs out is COVERAGE (`coveredUntil`): past it only the files in the
 * free prefix are kept at full redundancy (`coveredFiles`).
 */

import { FREE_TIER_BYTES, GB_BYTES, MINT_MILLI_PER_GB_SERVED, STORE_SERVE_RATIO, settlementPeriodMs } from './storage-settlement.js';
import { STORAGE_EPOCH_MS } from './provider-ledger.js';

/**
 * Milli-UNIT per GiB beyond the free tier per settlement period (10 UNIT per
 * GiB per 30 days at production timing): storing a byte costs what serving ten
 * earns (DECISIONS.md #35, `STORE_SERVE_RATIO`).
 */
export const STORAGE_CHARGE_MILLI_PER_GB_PERIOD = MINT_MILLI_PER_GB_SERVED * STORE_SERVE_RATIO;

/** The charge period: the settlement period of the active timing profile (consensus-visible). */
export function storageChargePeriodMs(): number {
  return settlementPeriodMs(STORAGE_EPOCH_MS);
}

/** The storage state a block leaves its account in. An open block carries none. */
export function storedBytesOf(block: { type: string; storedBytes?: number }): number {
  return block.type === 'open' || block.type === 'sub-open' ? 0 : (block.storedBytes ?? 0);
}

/** The charge a block realised (absent = 0). */
export function storageChargeOf(block: { storageCharge?: bigint }): bigint {
  return block.storageCharge ?? 0n;
}

export function chargeableBytes(storedBytes: number, freeBytes = FREE_TIER_BYTES): number {
  return Math.max(0, storedBytes - freeBytes);
}

/**
 * Milli-UNIT accrued holding `storedBytes` from `fromTs` to `toTs`: exact
 * integer arithmetic (bytes × rate × ms overflows 2⁵³ at a few terabytes), and
 * rounded UP — dust never resolves in the payer's favour, so splitting time
 * into many blocks can only overcharge (by < 1 milli per block).
 */
export function accruedStorageCharge(args: {
  storedBytes: number; fromTs: number; toTs: number; freeBytes?: number; periodMs?: number;
}): bigint {
  const chargeable = BigInt(chargeableBytes(Math.floor(args.storedBytes), args.freeBytes));
  const dt = BigInt(Math.max(0, Math.floor(args.toTs - args.fromTs)));
  if (chargeable === 0n || dt === 0n) return 0n;
  const num = chargeable * BigInt(STORAGE_CHARGE_MILLI_PER_GB_PERIOD) * dt;
  const den = BigInt(GB_BYTES) * BigInt(args.periodMs ?? storageChargePeriodMs());
  return (num + den - 1n) / den;
}

/** The parent fields the charge reads. */
export interface ChargeParent { type: string; timestamp: number; balance: bigint; storedBytes?: number }

/**
 * THE charge a block at `ts` must carry over `parent`: accrual since the
 * parent, capped at the parent's written balance. Capped at the WRITTEN
 * balance, never at a node's spendable view (D16 pending credit): what is
 * pending differs between nodes and replay orders, and validity must not.
 */
export function storageChargeAt(parent: ChargeParent, ts: number): bigint {
  const accrued = accruedStorageCharge({ storedBytes: storedBytesOf(parent), fromTs: parent.timestamp, toTs: ts });
  const cap = parent.balance > 0n ? parent.balance : 0n;
  return accrued < cap ? accrued : cap;
}

/**
 * The last instant `balance` (spendable at `ts`) pays for `storedBytes`; null
 * when nothing is charged (within the free tier). Exact: the largest dt with
 * `accruedStorageCharge(dt) ≤ balance`.
 */
export function coveredUntil(args: { balance: bigint; ts: number; storedBytes: number; freeBytes?: number }): number | null {
  const chargeable = BigInt(chargeableBytes(args.storedBytes, args.freeBytes));
  if (chargeable === 0n) return null;
  const bal = args.balance > 0n ? args.balance : 0n;
  const dt = (bal * BigInt(GB_BYTES) * BigInt(storageChargePeriodMs()))
    / (chargeable * BigInt(STORAGE_CHARGE_MILLI_PER_GB_PERIOD));
  // Past 2⁵³ ms (285,000 years) the date is not representable; it is "never" in practice.
  return dt > BigInt(Number.MAX_SAFE_INTEGER - args.ts) ? Number.MAX_SAFE_INTEGER : args.ts + Number(dt);
}

/**
 * Custody follows coverage: which of the owner's files are kept at full
 * redundancy. While covered, all of them; once lapsed, only the free prefix —
 * the files, in priority order, whose cumulative size fits the free tier. The
 * rest are not deleted: holders keep them as uncounted spares and the owner
 * stops repairing them (ARCHITECTURE.md §8.7).
 */
export function coveredFiles(
  ordered: ReadonlyArray<{ cid: string; sizeBytes: number }>, lapsed: boolean, freeBytes = FREE_TIER_BYTES,
): Set<string> {
  const out = new Set<string>();
  let offset = 0;
  for (const f of ordered) {
    if (!lapsed || offset + f.sizeBytes <= freeBytes) out.add(f.cid);
    offset += f.sizeBytes;
  }
  return out;
}
