/**
 * SUPERSEDED 2026-12-29, simulations only: the storage charge of D2 as it was, taken by every block for the time since its parent and burned.
 * `storage-burn.ts` and `holding-pay.ts` measured it; the chain now locks the fee instead (content/escrow.ts).
 */
import { GB_BYTES } from '../content/storage-settlement.js';
import { chargeableBytes, STORAGE_CHARGE_MILLI_PER_GB_PERIOD, storageChargePeriodMs, storedBytesOf } from '../content/storage-charge.js';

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
