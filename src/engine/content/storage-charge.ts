/**
 * What storing costs, and what follows from it (DECISIONS 2026-12-19 D2, changed 2026-12-27 to 29). Bytes beyond the free gigabyte are paid from the
 * storer's own chain: every linked block carries `storedBytes`, the total its latest `storage-commit` declared; the fee is locked and
 * drained by checkpoints (escrow.ts, core/storage-lock.ts), so time passing writes no block. Not debt: what runs out is COVERAGE. Past it only
 * the files in the free prefix are kept at full redundancy (`coveredFiles`).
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

export function chargeableBytes(storedBytes: number, freeBytes = FREE_TIER_BYTES): number {
  return Math.max(0, storedBytes - freeBytes);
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
