/**
 * How much a person's devices were given to keep lately: a count that halves every week. It puts the picking of holders in line (Lucian, 2026-12-28:
 * first in, first out, under even spread and free space): of those far enough apart, the one that got least for its free space is next. A plain "last got a
 * file on" would let one byte send a device to the back, and would send a phone and a server there for the same file.
 *
 * Counted by the relays from the owners' paid lines (relay/day-pay.ts), never from the device's word: a device that hides what it got would be first for ever,
 * and 5 % of them would take 70 % of the copies (sim/placement.ts → ringCapture).
 */
import { STORAGE_EPOCH_MS } from './provider-ledger.js';

export interface Intake { bytes: number; at: number }

/** ASSUMED: long enough that a night without new files changes nothing, short enough that a month without them clears it. */
const HALF_LIFE_MS = 7 * STORAGE_EPOCH_MS;
/** Less than this is nothing, and the entry goes. */
const NOTHING_BYTES = 1024 ** 2;

export function intakeAt(i: Intake | undefined, now: number): number {
  const left = i ? i.bytes * 0.5 ** (Math.max(0, now - i.at) / HALF_LIFE_MS) : 0;
  return left < NOTHING_BYTES ? 0 : left;
}

/** `bytes` more, or what another counted if that is more: both only halve with time, so the larger is the one that missed nothing. */
export const intakeAfter = (i: Intake | undefined, bytes: number, now: number): Intake => ({ bytes: raw(i, now) + bytes, at: now });
export const intakeAtLeast = (i: Intake | undefined, bytes: number, now: number): Intake => ({ bytes: Math.max(raw(i, now), bytes), at: now });
const raw = (i: Intake | undefined, now: number): number => (i ? i.bytes * 0.5 ** (Math.max(0, now - i.at) / HALF_LIFE_MS) : 0);
