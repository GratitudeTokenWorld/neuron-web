/**
 * The checkpoint clock (ARCHITECTURE §4.6): which period of its own chain a
 * block falls in, and which checkpoints are PERMANENT — the first of each
 * period, kept forever (D20). A leaf module: the accumulator restarts at a
 * permanent checkpoint, and everything above it reads the accumulator.
 */
import { STORAGE_EPOCH_MS, storageTiming } from '../content/provider-ledger.js';
import type { Hex } from './hash.js';

/**
 * One checkpoint period: a year (365 storage epochs = 365 days) in production,
 * one hour under `STORAGE_TIMING=fast` so a dev run can cross a boundary.
 * Measured on the account's OWN timestamps from its open (T3: a period orders
 * only its signer's records), which also spreads checkpoints over the year
 * instead of every account at one calendar instant.
 */
export function checkpointPeriodMs(): number {
  return storageTiming().name === 'fast' ? 60 * 60 * 1000 : 365 * STORAGE_EPOCH_MS;
}

/** The period a timestamp falls in, counted from the account's open. */
export function periodOf(ts: number, openTs: number, periodMs = checkpointPeriodMs()): number {
  return Math.floor(Math.max(0, ts - openTs) / periodMs);
}

/** A checkpoint kept forever: the first of its period on its chain. */
export interface PermanentCheckpoint { index: number; timestamp: number; hash: Hex }

/**
 * Is a checkpoint dated `timestamp`, joining a chain opened at `openTs` whose
 * latest permanent checkpoint is `last`, itself permanent? Periods run on the
 * chain's own open; timestamps are T1-monotone, so "first of its period" is
 * "in a later period than the last permanent one".
 */
export function isPermanentCheckpoint(
  timestamp: number, openTs: number, last: Pick<PermanentCheckpoint, 'timestamp'> | undefined, periodMs: number,
): boolean {
  return !last || periodOf(timestamp, openTs, periodMs) > periodOf(last.timestamp, openTs, periodMs);
}
