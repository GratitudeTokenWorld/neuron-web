/**
 * An account's storage lock as its own chain states it (content/escrow.ts): what is left of it, until when it pays for what is
 * stored, and which checkpoint would be worth writing. Read from the chain alone, so the owner, its holders and a relay find the same.
 */
import { dayFee, drained, GRACE_DAYS, PERIOD_DAYS, type Lock } from '../content/escrow.js';
import { dayOf } from '../content/checker-draw.js';
import { STORAGE_EPOCH_MS } from '../content/provider-ledger.js';
import { storedBytesOf } from '../content/storage-charge.js';
import { FREE_TIER_BYTES, GB_BYTES } from '../content/storage-settlement.js';
import { anchorBefore } from './checkpoint.js';
import type { Block } from './block.js';

export interface StorageLock {
  /** What the latest checkpoint left. */
  lock: Lock;
  /** What the account states now. */
  stored: number;
  /** The day of the first commit after that checkpoint that stated more than it pays for: its grace runs from there. */
  overSince?: number;
}

export function storageLockOf(chain: readonly Block[]): StorageLock | undefined {
  const head = chain[chain.length - 1], anchor = anchorBefore(chain, Infinity);
  if (!head || !anchor) return undefined;
  const paid = Math.max(anchor.lock.bytes, FREE_TIER_BYTES);
  let over: Block | undefined;
  for (let i = chain.length - 1; i >= 0 && chain[i]!.hash !== anchor.hash; i--) {
    if (chain[i]!.type === 'storage-commit' && storedBytesOf(chain[i]!) > paid) over = chain[i];
  }
  return { lock: anchor.lock, stored: storedBytesOf(head), ...(over ? { overSince: dayOf(over.timestamp) } : {}) };
}

/** milli-UNIT still in escrow on `day`. */
export const lockLeft = (l: Lock, day: number): bigint => l.locked - drained(l, day);

/** The instant from which what is stored is no longer paid for; null within the free gigabyte. What was added since the last checkpoint has its days of grace. */
export function coveredUntil({ lock, stored, overSince }: StorageLock): number | null {
  if (stored <= FREE_TIER_BYTES) return null;
  const fee = dayFee(lock.bytes), grace = overSince === undefined ? undefined : overSince + GRACE_DAYS;
  // The day of the checkpoint itself is paid or not by the one before it.
  const paid = fee > 0n ? Math.min(Number.MAX_SAFE_INTEGER / STORAGE_EPOCH_MS - 1, lock.day + 1 + Number(lock.locked / fee)) : undefined;
  const until = stored > Math.max(lock.bytes, FREE_TIER_BYTES) ? Math.min(grace ?? 0, paid ?? Infinity) : paid ?? 0;
  return Math.floor(until) * STORAGE_EPOCH_MS;
}

/** What a storer asks its next checkpoint to say. */
export interface LockWish { reserved: number; locked: bigint }

/** Days a storer locks when it writes a checkpoint for it, and the days left at which it writes the next: six blocks a year for one that does not grow. ASSUMED. */
export const LOCK_DAYS = 90;
export const REFILL_DAYS = PERIOD_DAYS;
/** Room reserved beyond what is stored, so that it writes a checkpoint per quarter it grows, not per upload. What is not used comes back at the close. */
const ROOM = 1.25;

/**
 * What a checkpoint written now should say, and whether it is worth a block of its own (`due`). Undefined: nothing to pay for and nothing to take back.
 * `spendable`: the balance less what is pending. With little to spend it locks fewer days, and without a day's fee it changes nothing.
 */
export function lockPlan(s: StorageLock, day: number, spendable: bigint): { wish: LockWish; due: boolean } | undefined {
  const left = lockLeft(s.lock, day), funds = left + (spendable > 0n ? spendable : 0n);
  if (s.stored <= FREE_TIER_BYTES) return left > 0n || s.lock.bytes > 0 ? { wish: { reserved: 0, locked: 0n }, due: false } : undefined;
  const short = s.stored > s.lock.bytes;
  const roomy = Math.ceil((s.stored * ROOM) / GB_BYTES) * GB_BYTES;
  // Keeps what is reserved while it fits and is not far too much; no room when there is not even a period to pay for it.
  let reserved = short || s.lock.bytes > 2 * roomy ? roomy : s.lock.bytes;
  if (funds < BigInt(PERIOD_DAYS) * dayFee(reserved)) reserved = s.stored;
  const fee = dayFee(reserved), days = funds / fee;
  if (days < 1n) return undefined;
  const target = fee * (days < BigInt(LOCK_DAYS) ? days : BigInt(LOCK_DAYS));
  // Never takes back on its own what still pays: only a smaller store does.
  const locked = target > left || (reserved < s.lock.bytes && days >= BigInt(PERIOD_DAYS)) ? target : left;
  const lasts = s.lock.bytes > 0 && !short ? left / dayFee(s.lock.bytes) : 0n;
  return { wish: { reserved, locked }, due: short || (lasts < BigInt(REFILL_DAYS) && locked >= left + fee) };
}
