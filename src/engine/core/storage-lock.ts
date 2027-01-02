/**
 * An account's storage lock as its own chain states it (content/escrow.ts): what is left of it, until when it pays for what is
 * stored, and which checkpoint would be worth writing. Read from the chain alone, so the owner, its holders and a relay find the same.
 */
import { dayFee, drained, GRACE_DAYS, PERIOD_DAYS, type Lock } from '../content/escrow.js';
import { dayOf } from '../content/checker-draw.js';
import { STORAGE_EPOCH_MS } from '../content/provider-ledger.js';
import { storedBytesOf } from '../content/storage-charge.js';
import { FREE_TIER_BYTES, GB_BYTES } from '../content/storage-price.js';
import { anchorBefore, checkpointFromHex, riseOf } from './checkpoint.js';
import type { Block } from './block.js';

export interface StorageLock {
  /** What the latest checkpoint left. */
  lock: Lock;
  /** What the account states now. */
  stored: number;
  /**
   * The day of the first commit after that checkpoint that stated more than it pays for: its grace runs from there. Absent too when a commit since then paid for
   * its grace with credit no checkpoint has vouched for: that may be forged (D16), and three days bought with it, again and again, are storage for nothing.
   */
  overSince?: number;
  /** Bytes in `stored` that nobody keeps ({@link whenFree}). */
  extra?: number;
}

/**
 * The same account when only `free` bytes are free for it (content/gives.ts; its person's other accounts may have used them too). The chain takes no fee for the first
 * {@link FREE_TIER_BYTES}, so it pays for the rest by reserving that much more than it stores.
 */
export function whenFree(s: StorageLock, free: number): StorageLock {
  const extra = s.stored > free ? Math.max(0, FREE_TIER_BYTES - free) : 0;
  return extra > 0 ? { ...s, stored: s.stored + extra, extra } : s;
}

export function storageLockOf(chain: readonly Block[]): StorageLock | undefined {
  const head = chain[chain.length - 1], anchor = anchorBefore(chain, Infinity);
  if (!head || !anchor) return undefined;
  const paid = Math.max(anchor.lock.bytes, FREE_TIER_BYTES), since = chain.slice(chain.findIndex(b => b.hash === anchor.hash));
  const over = since.find((b, i) => i > 0 && b.type === 'storage-commit' && storedBytesOf(b) > paid);
  // `lightBackingError` at every paying commit, in one pass: anybody can write thousands of them, and each holder reads them.
  let unshown = over ? pendingAt(since[0]!) : 0n;
  const backed = !over || since.every((b, i) => { if (i > 0) unshown += riseOf(b, since[i - 1]!); return i === 0 || !b.storageCharge || b.balance >= unshown; });
  return { lock: anchor.lock, stored: storedBytesOf(head), ...(over && backed ? { overSince: dayOf(over.timestamp) } : {}) };
}
const pendingAt = (anchor: Block): bigint => (anchor.type === 'checkpoint' ? checkpointFromHex(anchor.checkpoint).statement.pending : 0n);

/** The lock that pays for `day`: the one left by the last checkpoint of a day before (escrow.ts). */
export function lockOn(chain: readonly Block[], day: number): Lock | undefined {
  for (let i = chain.length - 1; i >= 0; i--) {
    if (chain[i]!.type !== 'checkpoint' && chain[i]!.index !== 0) continue;
    const a = anchorBefore(chain, chain[i]!.index + 1);
    if (a && a.lock.day < day) return a.lock;
  }
  return undefined;
}

/** milli-UNIT still in escrow on `day`. */
export const lockLeft = (l: Lock, day: number): bigint => l.locked - drained(l, day);

/** The instant from which what is stored is no longer paid for; null within the free tier. What was added since the last checkpoint has its days of grace. */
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
/** A device that did not write the account's last commit refills only then: two that do it at the same time fork the chain, and that freezes the account. */
export const OTHERS_REFILL_DAYS = PERIOD_DAYS / 2;
/** Room reserved beyond what is stored, so that it writes a checkpoint per quarter it grows, not per upload. What is not used comes back at the close. */
const ROOM = 1.25, ROOM_STEP = 10 * GB_BYTES;

/**
 * What a checkpoint written now should say, and whether it is worth a block of its own (`due`). Undefined: nothing to pay for and nothing to take back.
 * `spendable`: the balance less what is pending. With little to spend it locks fewer days, and without a day's fee it changes nothing.
 * `mine`: this device wrote the account's last commit; another one waits, for the one that did. When less became free for it all its devices learn that at once, and no
 * commit says since when: then the others leave it to that one.
 */
export function lockPlan(s: StorageLock, day: number, spendable: bigint, mine = true): { wish: LockWish; due: boolean } | undefined {
  const left = lockLeft(s.lock, day), funds = left + (spendable > 0n ? spendable : 0n);
  if (s.stored <= FREE_TIER_BYTES) return left > 0n || s.lock.bytes > 0 ? { wish: { reserved: 0, locked: 0n }, due: false } : undefined;
  let short = s.stored > s.lock.bytes;
  const roomy = Math.ceil((s.stored * ROOM) / ROOM_STEP) * ROOM_STEP;
  // Keeps what is reserved while it fits and is not far too much, as it is once the files went over to slices; no room when there is not even a period to pay for it.
  let reserved = short || s.lock.bytes > 1.5 * roomy ? roomy : s.lock.bytes;
  if (funds < BigInt(PERIOD_DAYS) * dayFee(reserved)) reserved = s.stored;
  // More than is stored can be reserved with a period's fee only (escrow.ts `lockError`). Without it, what was paid for so far still is, and nothing of it is taken back.
  if (s.extra && short && funds < BigInt(PERIOD_DAYS) * dayFee(reserved)) {
    reserved = Math.max(s.lock.bytes, s.stored - s.extra);
    if (reserved <= FREE_TIER_BYTES) return undefined;
    short = reserved > s.lock.bytes;
  }
  const fee = dayFee(reserved), days = funds / fee;
  if (days < 1n) return undefined;
  const target = fee * (days < BigInt(LOCK_DAYS) ? days : BigInt(LOCK_DAYS));
  // Never takes back on its own what still pays: only a smaller store does.
  const locked = target > left || (reserved < s.lock.bytes && days >= BigInt(PERIOD_DAYS)) ? target : left;
  const lasts = s.lock.bytes > 0 && !short ? left / dayFee(s.lock.bytes) : 0n;
  return { wish: { reserved, locked }, due: short ? mine || (s.overSince === undefined ? !s.extra : day > s.overSince) : lasts < BigInt(mine ? REFILL_DAYS : OTHERS_REFILL_DAYS) && locked >= left + fee };
}
