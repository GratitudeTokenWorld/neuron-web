/**
 * Who checks whom on a day (docs/research/2026-12-29/check-to-payment.md §3). Each referee signs a list of the devices that were
 * there 16 hours of the day before and asked to be a checker; once every referee holds every list, each gives its one VRF
 * value for them, and the values together are the day's number. So no list can be shaped to a number already known, and a
 * referee can only withhold its value: then the day has none. From the number follow three people for each holder.
 */

import { bytesToHex, hashHex, hexToBytes, utf8ToBytes, type Hex } from '../core/hash.js';
import { sign, verify } from '../core/keys.js';
import { vrfProve, vrfVerify } from '../consensus/vrf.js';
import { STORAGE_EPOCH_MS } from './provider-ledger.js';

export const SEATS = 3;
/** Parts of a day in which a device is heard or not: one per presence beacon (presence.ts). 32 of them are 16 hours (DECISIONS 2026-12-27). */
export const DAY_SLOTS = 48, SLOTS_NEEDED = 32;
/** Entries on one list; ASSUMED. Past it a network needs lists per group of accounts. */
export const MAX_ATTENDANCE = 10_000;

export const dayOf = (ts: number): number => Math.floor(ts / STORAGE_EPOCH_MS);
export const slotOf = (ts: number): number => Math.floor(((ts % STORAGE_EPOCH_MS) * DAY_SLOTS) / STORAGE_EPOCH_MS);

/** Signed by a device the day before: "I will check on this day". Without it a referee could list people who never do. */
export const checkMePayload = (network: string, day: number, pub: Hex): string => `check-me-v1|${network}|${day}|${pub}`;

/** `person`: the account the device belongs to, itself or its main. */
export interface Attendant { pub: Hex; person: Hex; sig: string }
export interface Attendance { network: string; day: number; referee: Hex; here: Attendant[]; signature: string }

const listHash = (a: Omit<Attendance, 'signature'>): Hex =>
  hashHex(utf8ToBytes(`attendance-v1|${a.network}|${a.day}|${a.referee}|${a.here.map(h => `${h.pub},${h.person},${h.sig}`).join('|')}`));

export function signAttendance(network: string, day: number, referee: { pub: Hex; priv: Hex }, here: readonly Attendant[]): Attendance {
  const list = { network, day, referee: referee.pub, here: [...here].sort((a, b) => (a.pub < b.pub ? -1 : 1)) };
  return { ...list, signature: sign(listHash(list), referee.priv) };
}

const KEY = /^0[23][0-9a-f]{64}$/, SIG = /^[0-9a-f]{128}$/;

/** A referee's list in its one form, its signature right. The devices' own signatures are for {@link attendantError}. */
export function parseAttendance(raw: unknown, network: string, day: number, referees: readonly Hex[]): Attendance | undefined {
  const a = raw as Attendance | null;
  if (!a || a.network !== network || a.day !== day || !referees.includes(a.referee) || typeof a.signature !== 'string') return undefined;
  if (!Array.isArray(a.here) || a.here.length > MAX_ATTENDANCE) return undefined;
  const here: Attendant[] = [];
  for (const h of a.here) {
    if (!h || !KEY.test(h.pub) || !KEY.test(h.person) || !SIG.test(h.sig) || (here.length > 0 && here.at(-1)!.pub >= h.pub)) return undefined;
    here.push({ pub: h.pub, person: h.person, sig: h.sig });
  }
  const list = { network, day, referee: a.referee, here };
  return verify(a.signature, listHash(list), a.referee) ? { ...list, signature: a.signature } : undefined;
}

export const attendantError = (network: string, day: number, h: Attendant): boolean => !verify(h.sig, checkMePayload(network, day, h.pub), h.pub);

/** What the referees' values are for: every list, so a second version of one gives other values. Undefined: a list is missing. */
export function dayInput(lists: ReadonlyMap<Hex, Attendance>, network: string, day: number, referees: readonly Hex[]): Hex | undefined {
  const all = [...referees].sort().map(r => lists.get(r));
  if (all.length === 0 || all.some(l => !l || l.network !== network || l.day !== day)) return undefined;
  return hashHex(utf8ToBytes(`day-input-v1|${network}|${day}|${all.map(l => listHash(l!)).join('|')}`));
}

export const dayValue = (priv: Hex, input: Hex): Hex => vrfProve(priv, hexToBytes(input)).pi;

/** The day's number, from every referee's value; undefined when one is missing or false. */
export function dayNumber(input: Hex, values: ReadonlyMap<Hex, Hex>, referees: readonly Hex[]): Hex | undefined {
  const betas: Hex[] = [];
  for (const r of [...referees].sort()) {
    const pi = values.get(r), beta = pi === undefined ? null : vrfVerify(r, hexToBytes(input), pi);
    if (!beta) return undefined;
    betas.push(beta);
  }
  return betas.length > 0 ? hashHex(utf8ToBytes(`day-number-v1|${input}|${betas.join('|')}`)) : undefined;
}

/**
 * Is this the day of the week on which a holder is asked about the files nobody pays it for? Drawn from the day's number, so it is known that morning and not before:
 * a fixed weekday would let it fetch them for that day.
 */
export const FREE_EVERY = 7;
export const isFreeDay = (number: Hex, holder: Hex): boolean => parseInt(hashHex(utf8ToBytes(`free-day-v1|${number}|${holder}`)).slice(0, 12), 16) % FREE_EVERY === 0;

/** The day's people on a ring; the next {@link SEATS} after a holder's own place check it. On any list is enough. */
export class CheckerRing {
  private readonly ring: Array<{ at: Hex; person: Hex }>;
  constructor(private readonly number: Hex, lists: Iterable<Attendance>) {
    const people = new Set<Hex>();
    for (const l of lists) for (const h of l.here) people.add(h.person);
    this.ring = [...people].map(person => ({ at: this.place('person', person), person })).sort((a, b) => (a.at < b.at ? -1 : 1));
  }

  get size(): number { return this.ring.length; }
  private place(what: string, id: Hex): Hex { return hashHex(utf8ToBytes(`seat-v1|${this.number}|${what}|${id}`)); }

  /** By holder account, so one person's hundred servers do not all fall to the same three; never the holder's own person. */
  seatsOf(holder: Hex, person: Hex): Hex[] {
    const at = this.place('holder', holder), n = this.ring.length, out: Hex[] = [];
    let lo = 0, hi = n;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.ring[mid]!.at < at) lo = mid + 1; else hi = mid; }
    for (let i = 0; i < n && out.length < SEATS; i++) {
      const p = this.ring[(lo + i) % n]!.person;
      if (p !== person) out.push(p);
    }
    return out;
  }
}
