/**
 * How much a person's devices were given to keep lately: a count that halves every week. It puts the picking of holders in line (Lucian, 2026-12-28:
 * first in, first out, under even spread and free space): of those far enough apart, the one that got least for its free space is next. A plain "last got a
 * file on" would let one byte send a device to the back, and would send a phone and a server there for the same file.
 *
 * Counted by the relays from what newly appears on the shelves holders sign (relay/day-pay.ts), never from the device's word: a device that hides what it got would be first for ever,
 * and 5 % of them would take 70 % of the copies (sim/placement.ts → ringCapture).
 */
import { hashHex, utf8ToBytes } from '../core/hash.js';
import { STORAGE_EPOCH_MS } from './provider-ledger.js';
import { GB_BYTES } from './storage-price.js';

export interface Intake { bytes: number; at: number }

/**
 * What a referee says the people behind the accounts it was asked about got lately; who is not in it got nothing. `out`: those of them who are to get nothing new,
 * for one of their devices was there and did not pass on {@link MISSED_DAYS} of the last thirty days, whatever the reason. `kept`: what the person was lately SHOWN to keep for
 * others, in bytes (relay/day-pay.ts → shownIn); who is not in it, nothing. `steady`: how many people have a device that was on for {@link STEADY_PART} of the last week, and which of the accounts asked
 * about are such devices; null while the relay has not watched for a week. Signed: anybody may run a relay, and one that adds to it sends whom it likes to the back.
 */
export interface GotAnswer { by: string; ts: number; of: Array<[string, number]>; out: string[]; kept: Array<[string, number]>; steady: { people: number; of: string[] } | null; sig: string }
export const gotPayload = (network: string, asked: readonly string[], { ts, of, out, kept, steady }: Omit<GotAnswer, 'by' | 'sig'>): string =>
  `got-lately-v4|${network}|${ts}|${hashHex(utf8ToBytes(JSON.stringify([asked, of, out, kept, steady && [steady.people, steady.of]])))}`;
/**
 * Files can be kept in slices only where enough people are on most of the time (docs/research/2027-01-01/pieces.md §9): with fewer, lost ones are made again all day. DERIVED in
 * sim/slices-network.ts: given to those who were on for 60 % of the last week, it takes some 80 of them.
 */
export const STEADY_PART = 0.6, STEADY_DAYS = 7, STEADY_PEOPLE = 80;
/**
 * An offer of space is only a word, and free space cannot be proven from afar. So where new files go, a person is believed to have room for this much (GB) at first, and then
 * so many times what they were shown to keep besides (D36.4). DERIVED in sim/space-steps.ts: with twice, a server of 1 TB waits over half a year; with nine times, liars take too much.
 */
export const BELIEVED_GB = 12.5, BELIEVED_TIMES = 4;
export const believedBytes = (shown: number): number => BELIEVED_GB * GB_BYTES + BELIEVED_TIMES * Math.max(0, shown);
/**
 * A device that knows what it lacks hangs up instead of answering wrong, and nobody can prove that: so it is not its pay for other days that it loses, but new
 * files, as one shown to have lied does (DECISIONS 2026-12-29). ASSUMED: seven, as for proven failures.
 */
export const MISSED_DAYS = 7, MISSED_OF_DAYS = 30;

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
