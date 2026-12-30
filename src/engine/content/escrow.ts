/**
 * The storer's lock and what a closed day pays, as pure arithmetic (docs/research/2026-12-29/check-to-payment.md §1, §2, §5.2). The lock is a field of
 * the account's checkpoints (core/checkpoint.ts); the closes are not built yet. milli-UNIT throughout. Every rule reads only the account's own
 * chain: the block, its parent and the checkpoint before, so every node finds the same.
 *
 * What leaves a lock is, to the milli, what the closes hand out, burn or give back: a day's fee is fixed by the checkpoint
 * BEFORE it and nothing later changes it. Bytes added since are not in it and earn no holder anything: holders keep them for the
 * days of grace, and the commit that adds them pays those days at once ({@link raiseFee}).
 */

import { FREE_TIER_BYTES, GB_BYTES } from './storage-price.js';
import { STORAGE_CHARGE_MILLI_PER_GB_PERIOD } from './storage-charge.js';

/** Days in a period: what must stay locked for what is stored, and what one close covers. */
export const PERIOD_DAYS = 30;
/** Copies the fee is divided by. */
export const PAID_COPIES = 10;
/** Of what a person earns beyond what its own storing paid others, in hundredths (DECISIONS 2026-12-29). */
export const BURN_PERCENT = 10;
/** Days a holder keeps what is stored beyond the last checkpoint, the day it was added being the first: copies must not wait for a checkpoint. */
export const GRACE_DAYS = 3;
/**
 * Closed periods one can still collect: three years, for somebody may run only servers and seldom open the account they earn for. An older row is dropped and
 * its UNIT is gone: the fee left the storer's lock long ago, so nothing is written or counted for it (DECISIONS 2026-12-29).
 */
export const COLLECT_PERIODS = 36;
/** What a person may store for a period against space kept for others before anything is burned: 10 GB. More, and a group could pass its made-up files round for nothing (engine/sim/self-made.ts). */
export const SWAP_MILLI = 10n * BigInt(STORAGE_CHARGE_MILLI_PER_GB_PERIOD);
/** Days of a period on which a device was shown not to have what it signed for, that cost it the period's pay (DECISIONS 2026-12-29). */
export const FAILED_DAYS = 7;

/**
 * What a checkpoint leaves: in escrow, the bytes it pays for, and its day. Those may be more than is stored: what no holder's line covers goes back
 * at the close, so a storer that reserves a little more writes no checkpoint for every small upload.
 */
export interface Lock { locked: bigint; bytes: number; day: number }

/** The pay period a storage day falls in. */
export const payPeriodOf = (day: number): number => Math.floor(day / PERIOD_DAYS);

/**
 * The fee rises while space is short, in hundredths of the plain one, on how full the person in the middle is (day-pay.ts `fullOf`, in hundredths). A lock always drains at the
 * highest, and the close gives back what the day did not cost: a rate written into a checkpoint could be kept for years by whoever locks early, and
 * would be one more field. Gentle and at most double: at three times from 80 % on, a group that keeps a tenth of all files gains by filling
 * the network with its own (DERIVED, engine/sim/price-push.ts); so it must keep more than a third.
 */
export const RATE_PLAIN = 100, RATE_TOP = 200, RATE_FROM = 60, RATE_TO = 90;
/** Whole hundredths. No number: the plain fee. */
export const rateOf = (full: number | undefined): number =>
  full === undefined || full <= RATE_FROM ? RATE_PLAIN : RATE_PLAIN + Math.floor(((RATE_TOP - RATE_PLAIN) * (Math.min(full, RATE_TO) - RATE_FROM)) / (RATE_TO - RATE_FROM));
/** Of what a lock paid for a day, what the day costs at this rate; the rest goes back. */
export const chargedAt = (paid: bigint, rate: number): bigint => (paid * BigInt(Math.min(RATE_TOP, Math.max(RATE_PLAIN, rate))) + BigInt(RATE_TOP) - 1n) / BigInt(RATE_TOP);

const max0 = (n: bigint): bigint => (n > 0n ? n : 0n);
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** One day of `bytes` at the plain rate, rounded up. */
export function dayFee(bytes: number): bigint {
  const den = BigInt(GB_BYTES) * BigInt(PERIOD_DAYS);
  return (BigInt(Math.max(0, bytes - FREE_TIER_BYTES)) * BigInt(STORAGE_CHARGE_MILLI_PER_GB_PERIOD) + den - 1n) / den;
}

/** What a day takes out of the lock: the fee at the highest rate. */
export const dayLock = (bytes: number): bigint => (dayFee(bytes) * BigInt(RATE_TOP)) / BigInt(RATE_PLAIN);

/** What the lock pays for `day`, which must come after the checkpoint that left it; the last piece of a day drains with it. */
export const paidOn = (l: Lock, day: number): bigint => (day <= l.day ? 0n : min(dayLock(l.bytes), max0(l.locked - BigInt(day - l.day - 1) * dayLock(l.bytes))));

/**
 * What a close pays for `day`: the least of what the chain's checkpoint pays and what each one pays that referees cosigned over the
 * chain's head and nobody has shown yet (`unseen`). Whichever of them turns up later, no more has left it than it says: an account
 * could else hide a checkpoint that takes everything back until the closes have paid the same days from the lock it empties.
 */
export const closedOn = (l: Lock, unseen: readonly Lock[], day: number): bigint =>
  unseen.reduce((least, u) => (u.day < day ? min(least, paidOn(u, day)) : least), paidOn(l, day));

/** What its days have taken from it by the next checkpoint. */
export const drained = (l: Lock, day: number): bigint => min(l.locked, BigInt(Math.max(0, day - l.day)) * dayLock(l.bytes));

/** Most bytes of one account that lines, shares and turns are counted over (512 TB): ten times it is still an exact number. */
const MAX_COUNTED = 2 ** 49;
/**
 * The bytes a lock still pays for on `day`: what bounds an owner's lines. Never what the last checkpoint reserved by itself: that stays when the lock has run
 * dry, and nobody would be paid for what is listed under it.
 */
export function paysFor(l: Lock, day: number): number {
  const fee = dayLock(l.bytes);
  return fee > 0n && (paidOn(l, day) === fee || l.locked - drained(l, day) >= fee) ? Math.min(l.bytes, MAX_COUNTED) : 0;
}

/**
 * What a commit burns from the balance for stating more than its parent did: the days of grace of what came on top, or one could store for
 * them, delete, and begin again. At the commit, not at the next checkpoint: an empty lock could not pay there, and somebody who
 * never writes one would not. A commit whose balance does not cover it is not valid.
 */
export const raiseFee = (before: number, now: number): bigint => BigInt(GRACE_DAYS) * max0(dayFee(now) - dayFee(before));

/**
 * Does a holder count all it keeps for this owner on `day`? (If not, only the free first gigabyte, as today.) `l`: the last checkpoint of a day before; `bytes`: what the owner states now; `overSince`: the day of
 * the first commit after `l` that stated more than it. No grace for a lock run dry: a day locked in four would keep everything.
 */
export function keptOn(l: Lock, day: number, bytes: number, overSince?: number): boolean {
  return paidOn(l, day) === dayLock(l.bytes) && (bytes <= Math.max(l.bytes, FREE_TIER_BYTES) || (overSince !== undefined && day - overSince < GRACE_DAYS));
}

/**
 * May the next checkpoint say this? Null, or why not. `spendable`: the balance before it, less its pending credit (D16), which could else be paid out as good.
 * `stored`: what the account states. It may reserve that much with nothing to pay for it, or it could write no checkpoint at all; more only with a period's fee.
 */
export function lockError(before: Lock, next: Lock, spendable: bigint, stored: number): string | null {
  if (next.day < before.day || next.locked < 0n) return 'malformed';
  if (next.bytes > Math.max(before.bytes, stored) && next.locked < BigInt(PERIOD_DAYS) * dayLock(next.bytes)) return 'reserves more than it locks a fee for';
  const left = before.locked - drained(before, next.day);
  if (next.locked > left) return next.locked - left <= max0(spendable) ? null : 'locks more than there is to spend';
  return next.locked === left || next.locked >= BigInt(PERIOD_DAYS) * dayLock(next.bytes) ? null : 'takes back what is stored for';
}

export interface Share { holder: string; bytes: number }
/** `earned`: before the burn, which is taken from a person's whole period ({@link closeRow}). */
export interface DaySplit { earned: Map<string, bigint>; back: bigint }

/**
 * One storer's day: `paid` by its lock, for the `storedBytes` of its last checkpoint, among that commit's lines whose holder passed. A holder's part
 * does not depend on another's; what nobody earned goes back, unless a stand-in did: they are paid from the rest, in order.
 * Throws on lines over ten times what is stored: the first in the list would be paid with the others' money.
 */
export function splitDay(paid: bigint, storedBytes: number | bigint, lines: readonly Share[], standIns: readonly Share[] = []): DaySplit {
  const earned = new Map<string, bigint>();
  const stored = BigInt(storedBytes);
  let left = paid;
  if (lines.reduce((s, l) => s + BigInt(l.bytes), 0n) > BigInt(PAID_COPIES) * stored) throw new RangeError('more lines than the fee is for');
  if (stored > 0n) {
    for (const { holder, bytes } of [...lines, ...standIns]) {
      const part = min(left, (paid * BigInt(Math.max(0, bytes))) / (stored * BigInt(PAID_COPIES)));
      left -= part;
      if (part > 0n) earned.set(holder, (earned.get(holder) ?? 0n) + part);
    }
  }
  return { earned, back: left };
}

/** One person's row of a closed period, all their devices together. */
export interface Row { earned: bigint; back: bigint }

/**
 * A person's period, closed. `gross`: what their devices earned; `spent`: what their own storing paid others in it. Space pays for space 1:10, so only what
 * was earned beyond that is burned from: 10 GB held pay for 1 GB stored, not 11.1. Up to {@link SWAP_MILLI}.
 */
export function closeRow(gross: bigint, spent: bigint, back: bigint): { row: Row; burned: bigint } {
  const burned = (max0(gross - min(spent, SWAP_MILLI)) * BigInt(BURN_PERCENT) + 99n) / 100n;
  return { row: { earned: gross - burned, back }, burned };
}

/**
 * What a checkpoint may collect: every closed period after `through`, `within` back at most, and none past one that is not closed
 * yet. `now`: the checkpoint's period; `rowOf`: undefined while that period's root is unsigned.
 */
export function collectable(through: number, now: number, rowOf: (period: number) => Row | undefined, within = COLLECT_PERIODS): { paid: bigint; through: number } {
  let paid = 0n;
  for (let p = Math.max(through + 1, now - within); p < now; p++) {
    const row = rowOf(p);
    if (!row) break;
    paid += row.earned + row.back;
    through = p;
  }
  return { paid, through };
}
