/**
 * How much a person's devices were given to keep lately: a count that halves every week. It puts the picking of holders in line (Lucian, 2026-12-28:
 * first in, first out, under even spread and free space): of those far enough apart, the one that got least for its free space is next. A plain "last got a
 * file on" would let one byte send a device to the back, and would send a phone and a server there for the same file.
 *
 * Counted by the relays from the owners' paid lines (relay/day-pay.ts), never from the device's word: a device that hides what it got would be first for ever,
 * and 5 % of them would take 70 % of the copies (sim/placement.ts → ringCapture).
 */
import { hashHex, utf8ToBytes } from '../core/hash.js';
import { STORAGE_EPOCH_MS } from './provider-ledger.js';

export interface Intake { bytes: number; at: number }

/** What a referee says the people behind the accounts it was asked about got lately; who is not in it got nothing. Signed: anybody may run a relay, and one that adds to it sends whom it likes to the back. */
export interface GotAnswer { by: string; ts: number; of: Array<[string, number]>; sig: string }
export const gotPayload = (network: string, asked: readonly string[], ts: number, of: ReadonlyArray<readonly [string, number]>): string =>
  `got-lately-v1|${network}|${ts}|${hashHex(utf8ToBytes(JSON.stringify([asked, of])))}`;

/** ASSUMED: long enough that a night without new files changes nothing, short enough that a month without them clears it. */
const HALF_LIFE_MS = 7 * STORAGE_EPOCH_MS;
/** Less than this is nothing, and the entry goes. */
const NOTHING_BYTES = 1024 ** 2;

export function intakeAt(i: Intake | undefined, now: number): number {
  const left = i ? i.bytes * 0.5 ** (Math.max(0, now - i.at) / HALF_LIFE_MS) : 0;
  return left < NOTHING_BYTES ? 0 : left;
}

export const intakeAfter = (i: Intake | undefined, bytes: number, now: number): Intake => ({ bytes: raw(i, now) + bytes, at: now });
const raw = (i: Intake | undefined, now: number): number => (i ? i.bytes * 0.5 ** (Math.max(0, now - i.at) / HALF_LIFE_MS) : 0);
