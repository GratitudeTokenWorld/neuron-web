/**
 * The drawn people's checks, as a relay takes part in them (engine/content/day-check.ts): it tells a device which holders its person is
 * drawn for today, takes the signed results, and says once a day how many holders would have been paid. **Only logged**
 * (docs/research/2026-12-29/check-to-payment.md, order of building, 4).
 *
 * Kept: one result for each drawn person, holder and day, at most three a holder; once the day is counted only who passed over what, for LATE_DAYS. The first stands: a holder that
 * did badly before one of a person's devices gets no second try before another.
 */
import type { IncomingMessage, ServerResponse } from 'http';
import { dayOf, DAY_SLOTS, slotOf } from '../src/engine/content/checker-draw.js';
import { mySeatsPayload, parseResult, signSeat, type CheckResult, type Seat } from '../src/engine/content/day-check.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import type { Hex } from '../src/engine/core/hash.js';
import { verify } from '../src/engine/core/keys.js';
import { heardOn, isRevoked, personsOf, ringOf } from './attendance.js';
import { DAY_CHECKS_FILE } from './config.js';
import { networkHeader, networkParam, readJsonBody } from './http-util.js';
import { freeShelvesOn, noteFree, shelfOn } from './day-pay.js';
import { LATE_DAYS, ownFailed, ownPassed } from './own-checks.js';
import { durableSaver, readStored } from './persist.js';
import { checkAndRecordIp, DAY_CHECK_IP_MAX, getClientIp, ipDayCheckLog, PRESENCE_IP_WINDOW_MS } from './rate-limit.js';
import { forgetNetwork } from './network-keys.js';

/** Seats told at once; the next come as results do. ASSUMED. */
const MAX_SEATS_TOLD = 50;
/** How far from this clock a device's question may be. */
const CLOCK_MS = 10 * 60_000;
/** Who sits where is worked out again this often: a holder may come during the day. */
const SEATED_MS = 5 * 60_000;
/** A holder not heard for this many parts of a day is not at home: a seat for it would only take another's place. */
const HEARD_SLOTS = 3;
/** Results of a day are counted this long after it ended. */
const COUNT_AFTER_MS = STORAGE_EPOCH_MS / 24;

interface Day { /** seatKey → its result. */ results: Map<string, CheckResult>; counted: boolean; /** Of a counted day: holder → the shelf two people passed it over. */ passed?: Map<Hex, Hex>; /** Those two people caught at a wrong answer. */ failed?: Set<Hex> }
const days = new Map<string, Day>();                    // `${network} ${day}`
const seated = new Map<string, { at: number; day: number; byPerson: Map<Hex, Hex[]> }>();
const saver = durableSaver(DAY_CHECKS_FILE, () => JSON.stringify([...days].map(([k, d]) => [k, d.counted, [...d.results], [...d.passed ?? []], [...d.failed ?? []]])));

/** The one person behind a device that may act for it. */
function personOf(network: string, pub: Hex): Hex | undefined {
  const persons = personsOf(network, pub);
  return persons.length === 1 && !isRevoked(network, pub) ? persons[0] : undefined;
}

/** Person → the holders at home that it is drawn for today. */
function seats(network: string, now: number): Map<Hex, Hex[]> {
  const day = dayOf(now), known = seated.get(network), ring = ringOf(network, day);
  if (!ring) return new Map();
  if (known?.day === day && now - known.at < SEATED_MS && now >= known.at) return known.byPerson;
  const byPerson = new Map<Hex, Hex[]>(), slot = day * DAY_SLOTS + slotOf(now);
  for (const d of [day - 1, day]) for (const [holder, h] of heardOn(network, d)) {
    if (!h.sig || d * DAY_SLOTS + h.last < slot - HEARD_SLOTS || (d < day && heardOn(network, day).has(holder))) continue;
    const person = personOf(network, holder);
    if (person) for (const p of ring.seatsOf(holder, person)) { const l = byPerson.get(p); if (l) l.push(holder); else byPerson.set(p, [holder]); }
  }
  seated.set(network, { at: now, day, byPerson });
  return byPerson;
}

/** A holder has a second seat of each person on the day its free files are asked about. */
const seatKey = (holder: Hex, person: Hex, free: boolean | undefined): string => `${holder} ${person}${free ? ' free' : ''}`;

export function seatsFor(network: string, checker: Hex, attester: { pub: Hex; priv: Hex }, now = Date.now()): Seat[] {
  const person = personOf(network, checker), day = dayOf(now), done = days.get(`${network} ${day}`)?.results;
  if (!person) return [];
  const holders = seats(network, now).get(person) ?? [], free = holders.filter(h => shelfOn(network, h, day, true)).map(holder => ({ holder, free: true as const }));
  // What pays comes first: only so many are told at once.
  return [...holders.map((holder): { holder: Hex; free?: true } => ({ holder })), ...free].filter(s => !done?.has(seatKey(s.holder, person, s.free)))
    .slice(0, MAX_SEATS_TOLD).map(s => signSeat({ network, day, checker, person, ...s }, attester));
}

export type ResultAnswer = 'stored' | 'known' | 'malformed' | 'another-day' | 'not-drawn';
export function acceptResult(network: string, raw: unknown, now = Date.now()): ResultAnswer {
  const r = parseResult(raw, network), today = dayOf(now);
  if (!r) return 'malformed';
  if (r.day !== today && r.day !== today - 1) return 'another-day';
  const person = personOf(network, r.checker), holders = personsOf(network, r.holder);
  const heard = [r.day - 1, r.day].some(d => heardOn(network, d).has(r.holder));
  if (!person || !heard || holders.length !== 1 || !ringOf(network, r.day)?.seatsOf(r.holder, holders[0]!).includes(person)) return 'not-drawn';
  const key = `${network} ${r.day}`, day = days.get(key) ?? { results: new Map<string, CheckResult>(), counted: false }, id = seatKey(r.holder, person, r.free);
  if (day.counted) return 'another-day';
  if (day.results.has(id)) return 'known';
  day.results.set(id, r);
  days.set(key, day);
  saver.mark();
  return 'stored';
}

/** Below this many people in the network the relays check alone: three drawn ones would soon all be friends (DECISIONS 2026-12-29). */
export const DRAWN_FROM = 20;
/** Did this holder pass that day over this shelf: before two drawn people, or before this relay while there are few? */
export function dayPassed(network: string, day: number, holder: Hex, root: Hex, humans: number): boolean {
  // Its own check is of a day on which they were few: from there on it makes none.
  if (ownPassed(network, day, holder) === root) return true;
  if (humans < DRAWN_FROM) return false;
  const d = days.get(`${network} ${day}`);
  if (d?.passed) return d.passed.get(holder) === root;
  let n = 0;
  for (const r of d?.results.values() ?? []) if (r.holder === holder && !r.free && r.shelf === root && r.verdict === 'pass') n++;
  return n >= 2;
}

/**
 * Did this holder answer wrong that day, before two drawn people or this relay? Two people's word, not a proof: the holder signs its hash, not the pieces. Who is drawn is not
 * theirs to choose, and it takes FAILED_DAYS of a period to cost anything (engine/content/escrow.ts).
 */
export function dayFailed(network: string, day: number, holder: Hex): boolean {
  const d = days.get(`${network} ${day}`);
  return ownFailed(network, day, holder) || (d?.failed ?? failedOf(d?.results.values() ?? [])).has(holder);
}
function failedOf(results: Iterable<CheckResult>): Set<Hex> {
  const n = new Map<Hex, number>();
  for (const r of results) if (r.verdict === 'fail' && !r.free) n.set(r.holder, (n.get(r.holder) ?? 0) + 1);
  return new Set([...n].filter(([, k]) => k >= 2).map(([h]) => h));
}

/** Holder → the shelf two people passed it over. Three are drawn, so no two shelves have two. */
function passedOf(results: Iterable<CheckResult>, free = false): Map<Hex, Hex> {
  const n = new Map<string, number>(), out = new Map<Hex, Hex>();
  for (const r of results) if (r.verdict === 'pass' && !!r.free === free) { const k = `${r.holder} ${r.shelf}`; n.set(k, (n.get(k) ?? 0) + 1); if (n.get(k) === 2) out.set(r.holder, r.shelf); }
  return out;
}

/** What the day would have paid: a holder that two drawn people passed over the same shelf. */
export function countDay(network: string, day: number): string {
  const results = [...days.get(`${network} ${day}`)?.results.values() ?? []].filter(r => !r.free), holders = new Set(results.map(r => r.holder));
  let silent = 0;
  for (const [pub, h] of heardOn(network, day)) if (h.sig && !holders.has(pub)) silent++;
  const passes = new Map<string, number>(), tally = new Map<string, number>(), paid = new Set<Hex>();
  let bytes = 0;
  for (const r of results) {
    const what = r.verdict === 'pass' ? 'pass' : `${r.verdict}: ${r.why || '?'}`;
    tally.set(what, (tally.get(what) ?? 0) + 1);
    if (r.verdict !== 'pass') continue;
    const same = `${r.holder} ${r.shelf}`, n = (passes.get(same) ?? 0) + 1;
    passes.set(same, n);
    if (n === 2) { paid.add(r.holder); bytes += r.bytes; }
  }
  const ms = results.filter(r => r.verdict === 'pass').map(r => r.ms).sort((a, b) => a - b);
  const why = [...tally].sort((a, b) => b[1] - a[1]), told = why.slice(0, 8).map(([w, n]) => `${n} ${w}`).join('; ');
  return `[Checks] ${network} ${day}: ${paid.size} of ${holders.size} checked holder(s) would be paid, for ${(bytes / 1_048_576).toFixed(1)} MB; ${silent} more offered space and have no result (nothing on their shelf, or not reached); ${results.length} result(s)`
    + `${told ? `: ${told}` : ''}${why.length > 8 ? `; and ${why.length - 8} other reasons` : ''}${ms.length ? `; passes took ${ms[ms.length >> 1]} ms in the middle, ${ms.at(-1)} at most` : ''}`;
}

/** The shelves of free files signed that day: what passed, and how long they were. Undefined: none. Nothing rests on it yet. */
export function countFree(network: string, day: number): string | undefined {
  const shelves = freeShelvesOn(network, day), two = passedOf(days.get(`${network} ${day}`)?.results.values() ?? [], true), mb = (n: number): string => (n / 1_048_576).toFixed(1);
  if (shelves.length === 0) return undefined;
  let passed = 0, kept = 0, all = 0, longest = 0;
  for (const [holder, f] of shelves) {
    const root = f.shelf.root.hash, ok = ownPassed(network, day, holder, true) === root || two.get(holder) === root;
    noteFree(network, holder, ok);
    if (ok) { passed++; kept += f.kept; }
    all += f.kept;
    longest = Math.max(longest, f.lines);
  }
  return `[Checks] ${network} ${day}: free files of ${passed} of ${shelves.length} holder(s) shown, ${mb(kept)} of ${mb(all)} MB for other people; the longest shelf had ${longest} line(s)`;
}

/** Every minute: count the day that is over, once, and forget the ones before it. */
export async function dayChecksTick(network: string, now = Date.now()): Promise<void> {
  const today = dayOf(now), over = today - 1, key = `${network} ${over}`;
  for (const k of days.keys()) if (Number(k.split(' ')[1]) < today - LATE_DAYS) { days.delete(k); saver.mark(); }
  if (now - today * STORAGE_EPOCH_MS >= COUNT_AFTER_MS && !days.get(key)?.counted) {
    if (days.has(key) || heardOn(network, over).size > 0) console.log(countDay(network, over));
    const free = countFree(network, over);
    if (free) console.log(free);
    days.set(key, { results: new Map(), counted: true, passed: passedOf(days.get(key)?.results.values() ?? []), failed: failedOf(days.get(key)?.results.values() ?? []) });
    saver.mark();
  }
  await saver.save();
}

const json = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
const limited = (req: IncomingMessage, res: ServerResponse): boolean => {
  if (checkAndRecordIp(ipDayCheckLog, getClientIp(req), DAY_CHECK_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) return false;
  res.writeHead(429, json);
  res.end(JSON.stringify({ error: `Rate limit: max ${DAY_CHECK_IP_MAX} per IP per minute` }));
  return true;
};

/** GET /seats?network=&pub=&ts=&sig=: the holders this device is drawn for today; signed, for who checks whom is told to nobody else. */
export function handleSeats(req: IncomingMessage, res: ServerResponse, attester: { pub: Hex; priv: Hex }): void {
  if (limited(req, res)) return;
  const q = new URL(req.url!, 'http://localhost').searchParams, network = networkParam(q), pub = q.get('pub') ?? '', ts = Number(q.get('ts')), sig = q.get('sig') ?? '';
  const ok = /^0[23][0-9a-f]{64}$/.test(pub) && /^[0-9a-f]{128}$/.test(sig) && Math.abs(Date.now() - ts) <= CLOCK_MS && verify(sig, mySeatsPayload(network, pub, ts), pub);
  res.writeHead(ok ? 200 : 403, json);
  res.end(JSON.stringify(ok ? { seats: seatsFor(network, pub, attester) } : { error: 'the question must be signed by the device it is about, now' }));
}

const REPLY: Record<ResultAnswer, number> = { stored: 200, known: 200, malformed: 400, 'another-day': 400, 'not-drawn': 403 };
/** POST /check-result (x-network header). */
export async function handleCheckResult(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (limited(req, res)) return;
  let body: unknown;
  try { body = await readJsonBody(req); } catch (e) { res.writeHead(400, json); res.end(JSON.stringify({ error: (e as Error).message })); return; }
  const result = acceptResult(networkHeader(req), body);
  res.writeHead(REPLY[result], json);
  res.end(JSON.stringify({ result }));
}

export async function loadDayChecks(): Promise<void> {
  for (const [k, counted, results, passed, failed] of (await readStored(DAY_CHECKS_FILE) as Array<[string, boolean, Array<[string, CheckResult]>, Array<[Hex, Hex]>, Hex[]?]> | null) ?? []) {
    days.set(k, { counted, results: new Map(results), ...(counted ? { passed: new Map(passed), failed: new Set(failed ?? []) } : {}) });
  }
}
export const saveDayChecks = (): Promise<void> => saver.save();
/** Wipe, and tests. */
export function clearDayChecks(network?: string): void { forgetNetwork(network, days, seated); saver.mark(); }
