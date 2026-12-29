/**
 * Who was there yesterday, and the day's number (engine/content/checker-draw.ts), as this relay takes part in them. **Only
 * logged and served:** nothing is checked or paid by it yet (docs/research/2026-12-29/check-to-payment.md, order of building, 3).
 *
 * Kept: how often each device was heard today and yesterday, and, in a file of its own, what this relay signed for the
 * last days. A relay signs one list and one value a day, whatever happens in between: both are on disk before they are
 * shown, or after a restart it would answer twice, and another referee could ask for values until it liked the number.
 */
import { lookup } from 'dns/promises';
import type { IncomingMessage, ServerResponse } from 'http';
import { checkMePayload, attendantError, CheckerRing, DAY_SLOTS, dayInput, dayNumber, dayOf, dayValue, MAX_ATTENDANCE, parseAttendance, signAttendance,
  slotOf, SLOTS_NEEDED, type Attendance, type Attendant } from '../src/engine/content/checker-draw.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { decodeBlock } from '../src/engine/core/block.js';
import { verify } from '../src/engine/core/keys.js';
import type { Hex } from '../src/engine/core/hash.js';
import { ATTENDANCE_FILE, HEARD_FILE, PEER_RELAYS } from './config.js';
import { admissionPolicyFor, engineBlockStore } from './engine-blocks.js';
import { networkParam } from './http-util.js';
import { durableSaver, readStored } from './persist.js';
import { getClientIp, isLoopbackIp } from './rate-limit.js';
import { potEventsOf } from './ubi-pot.js';

/** Days of what was signed: a relay whose midnight came before the other's value still finishes the day, and a peer that was down finds it. */
const DAYS_KEPT = 2;
/** A beacon signed longer ago does not say that its device is there now: anybody can post one kept from before. */
const FRESH_MS = STORAGE_EPOCH_MS / DAY_SLOTS;
/** Accounts asked for in one step, of a list that names some this relay does not know. */
const MISSING_ASKED = 20;
/** Devices counted for one network and day; as many as beacons are held (presence.ts). */
const MAX_COUNTED = 100_000;

interface Heard { n: number; last: number; /** Its "check me" for the day after. */ sig?: string }
interface Signed { list: Attendance; input?: Hex; value?: Hex }
interface Net {
  heard: Map<number, Map<Hex, Heard>>; signed: Map<number, Signed>;
  /** Of `signed`, what is on disk: all that is ever served. */
  shown: Map<number, Omit<Signed, 'input'>>;
  /** Of the other referees; asked for again after a restart. */
  others: Map<number, Map<Hex, Signed>>;
  /** Referees that signed a list with a false entry in it: they have none that day, or each new one would cost this relay the checking. */
  refused: Map<number, Set<Hex>>;
  numbers: Map<number, { number: Hex; ring: CheckerRing }>;
}

const nets = new Map<string, Net>();
const netOf = (network: string): Net => {
  let n = nets.get(network);
  if (!n) nets.set(network, n = { heard: new Map(), signed: new Map(), shown: new Map(), others: new Map(), refused: new Map(), numbers: new Map() });
  return n;
};
const saver = durableSaver(ATTENDANCE_FILE, () => JSON.stringify([...nets].map(([network, n]) => [network, [...n.signed]])));
/** Apart, for it changes all the time and may be large; what a crash takes from it is a minute of counting. */
const heardSaver = durableSaver(HEARD_FILE, () => JSON.stringify([...nets].map(([network, n]) =>
  [network, [...n.heard].map(([d, m]) => [d, [...m].map(([p, h]) => [p, h.n, h.last, h.sig ?? 0])])])));

/** A beacon this device signed at `ts` was admitted (presence.ts); counted by this relay's clock. `checkMe`: unchecked. */
export function noteHeard(network: string, pub: Hex, ts: number, checkMe: unknown, now = Date.now()): void {
  if (Math.abs(now - ts) > FRESH_MS) return;
  const day = dayOf(now), slot = slotOf(now), { heard } = netOf(network);
  let m = heard.get(day);
  if (!m) heard.set(day, m = new Map());
  let h = m.get(pub);
  if (!h) { if (m.size >= MAX_COUNTED) return; m.set(pub, h = { n: 0, last: -1 }); }
  if (slot > h.last) { h.n++; h.last = slot; heardSaver.mark(); }
  if (!h.sig && typeof checkMe === 'string' && checkMe.length === 128 && verify(checkMe, checkMePayload(network, day + 1, pub), pub)) { h.sig = checkMe; heardSaver.mark(); }
}

/** The account behind a device, by each first block archived here: none, one, or two of a key that signed two. */
export const personsOf = (network: string, pub: Hex): Hex[] =>
  [...new Set(engineBlockStore.atIndex(network, pub, 0).map(r => (r.type === 'sub-open' ? decodeBlock(r.block).parent! : pub)))];
/** People with an account here: by their attested openings, never by who is there today. */
export const humansOn = (network: string): number => [...potEventsOf(network).opens.values()].reduce((s, n) => s + n, 0);
/** A stolen device its main has revoked stands for nobody. */
export const isRevoked = (network: string, pub: Hex): boolean => engineBlockStore.revokesOf(network, pub).length > 0;

export interface Taking {
  me: { pub: Hex; priv: Hex };
  referees: readonly Hex[];
  persons: (pub: Hex) => Hex[];
  revoked?: (pub: Hex) => boolean;
  /** A device this relay has no first block of, on another's list. */
  missing?: (pub: Hex) => void;
  /** Every other relay's answer to this path. */
  ask: (path: string) => Promise<unknown[]>;
  now?: number;
}

const breath = () => new Promise<void>(r => setImmediate(r));

/** Networks being worked on: a slow peer must not have a second step start beside the first. */
const busy = new Set<string>();

/** One step of the day: sign the list, fetch the others', give the value, work out the number. Called every minute; each step once a day. */
export async function attendanceTick(network: string, t: Taking): Promise<void> {
  if (busy.has(network)) return;
  busy.add(network);
  try { await step(network, t); } finally { busy.delete(network); }
}

async function step(network: string, t: Taking): Promise<void> {
  const { me, referees } = t, today = dayOf(t.now ?? Date.now()), n = netOf(network);
  for (const d of n.heard.keys()) if (d < today - 1) { n.heard.delete(d); heardSaver.mark(); }
  for (const m of [n.signed, n.shown, n.others, n.refused, n.numbers]) for (const d of m.keys()) if (d < today - DAYS_KEPT) { m.delete(d); saver.mark(); }
  if (!referees.includes(me.pub)) return;

  if (!n.signed.has(today)) {
    const here: Attendant[] = [];
    for (const [pub, h] of n.heard.get(today - 1) ?? []) {
      if (h.n < SLOTS_NEEDED || !h.sig || here.length >= MAX_ATTENDANCE || t.revoked?.(pub)) continue;
      const persons = t.persons(pub);
      if (persons.length === 1) here.push({ pub, person: persons[0]!, sig: h.sig });
    }
    n.signed.set(today, { list: signAttendance(network, today, me, here) });
    saver.mark();
  }
  // Oldest first. A day this relay signed no list on has no number.
  for (const day of [...n.signed.keys()].sort((a, b) => a - b)) if (!n.numbers.has(day)) await finish(network, day, n, t);
}

/** What is signed is on disk, then it may be seen. */
async function show(n: Net, day: number): Promise<void> {
  await saver.save();
  const s = n.signed.get(day);
  if (s) n.shown.set(day, { list: s.list, ...(s.value ? { value: s.value } : {}) });
}

/** May this list of another referee stand? Every device named belongs, by this relay's own archive, to the person named: or a referee could list people it made up. */
async function judge(network: string, day: number, list: Attendance, mine: Attendance, t: Taking): Promise<'good' | 'false' | 'later'> {
  let asked = 0;
  // Never refused for good: the other may have seen a first block before this relay did.
  let later = false;
  for (const h of list.here) {
    const persons = t.persons(h.pub);
    // Revoked here, or with two first blocks: it stays, for the other may not have known, and a list that falls by what its reader has learnt since would let anybody who revokes at midnight take the day's number.
    if (persons.includes(h.person)) continue;
    later = true;
    if (persons.length === 0 && asked++ < MISSING_ASKED) t.missing?.(h.pub);
  }
  if (later) return 'later';
  const same = new Set(mine.here.map(h => `${h.pub} ${h.sig}`));   // checked when they were heard
  let k = 0;
  for (const h of list.here) {
    if (!same.has(`${h.pub} ${h.sig}`) && attendantError(network, day, h)) return 'false';
    if (++k % 20 === 0) await breath();   // 3 ms a signature
  }
  return 'good';
}

async function finish(network: string, day: number, n: Net, t: Taking): Promise<void> {
  const { me, referees } = t, mine = n.signed.get(day)!;
  await show(n, day);

  let others = n.others.get(day);
  if (!others) n.others.set(day, others = new Map());
  if (referees.some(r => r !== me.pub && !others.get(r)?.value)) {
    for (const raw of await t.ask(`/day?network=${network}&day=${day}`)) {
      const got = raw as { list?: unknown; value?: unknown } | null, list = parseAttendance(got?.list, network, day, referees);
      if (!list || list.referee === me.pub || n.refused.get(day)?.has(list.referee)) continue;
      const known = others.get(list.referee), value = typeof got?.value === 'string' && got.value.length <= 200 ? got.value : undefined;
      if (known) { if (!known.value && known.list.signature === list.signature) known.value = value; continue; }   // its first list stands
      const verdict = await judge(network, day, list, mine.list, t);
      if (verdict === 'good') others.set(list.referee, { list, value });
      else if (verdict === 'false') {
        n.refused.set(day, (n.refused.get(day) ?? new Set()).add(list.referee));
        console.warn(`[Day] ${network} ${day}: ${list.referee.slice(0, 12)}… lists a device that did not offer to check; it has no list that day`);
      }
    }
  }
  const lists = new Map([[me.pub, mine.list], ...[...others].map(([r, s]) => [r, s.list] as const)]);
  const input = dayInput(lists, network, day, referees);
  if (!input) return;
  if (!mine.value) {
    mine.input = input;
    mine.value = dayValue(me.priv, input);
    saver.mark();
    await show(n, day);
  }
  if (mine.input !== input) return;   // another referee showed two lists: this day has no number
  const values = new Map([[me.pub, mine.value], ...[...others].flatMap(([r, s]) => (s.value ? [[r, s.value] as const] : []))]);
  const number = dayNumber(input, values, referees);
  if (!number) { for (const s of others.values()) s.value = undefined; return; }   // one is missing or false: asked for again
  const ring = new CheckerRing(number, lists.values());
  n.numbers.set(day, { number, ring });
  console.log(`[Day] ${network} ${day}: ${ring.size} ${ring.size === 1 ? 'person' : 'people'} could check, number ${number.slice(0, 16)}…`);
}

const PEER_HOSTS = new Set<string>();
for (const p of PEER_RELAYS) {
  const [, kind, host] = p.split('/');
  PEER_HOSTS.add(host!);
  if (kind?.startsWith('dns')) void lookup(host!, { all: true }).then(as => as.forEach(a => PEER_HOSTS.add(a.address)), () => {});
}
/** Does another relay of this network ask? */
export function isPeerRelay(req: IncomingMessage): boolean { const ip = getClientIp(req); return isLoopbackIp(ip) || PEER_HOSTS.has(ip); }

/** GET /day?network=<n>&day=<d>: this relay's list, and its value once it holds everybody's list. For the other relays only: it says who was at home for most of a day. */
export function handleDay(req: IncomingMessage, res: ServerResponse): void {
  const json = { 'Content-Type': 'application/json' };
  if (!isPeerRelay(req)) { res.writeHead(403, json); res.end('{}'); return; }
  const q = new URL(req.url!, 'http://localhost').searchParams, network = networkParam(q);
  const s = nets.get(network)?.shown.get(Number(q.get('day')));
  res.writeHead(s ? 200 : 404, json);
  res.end(JSON.stringify(s ?? {}));
}

export const refereesOf = (network: string): readonly Hex[] => [...admissionPolicyFor(network).trustedAttesters];

export async function loadAttendance(): Promise<void> {
  const heard = await readStored(HEARD_FILE) as Array<[string, Array<[number, Array<[Hex, number, number, string | 0]>]>]> | null;
  for (const [network, days] of heard ?? []) {
    for (const [d, rows] of days) netOf(network).heard.set(d, new Map(rows.map(([p, k, last, sig]) => [p, { n: k, last, ...(sig ? { sig } : {}) }])));
  }
  const signed = await readStored(ATTENDANCE_FILE) as Array<[string, Array<[number, Signed]>]> | null;
  for (const [network, days] of signed ?? []) for (const [d, s] of days) netOf(network).signed.set(d, s);
}
/** Both files: every minute, and when the relay stops. */
export const saveAttendance = async (): Promise<void> => { await saver.save(); await heardSaver.save(); };
export const numberOf = (network: string, day: number): Hex | undefined => nets.get(network)?.numbers.get(day)?.number;
/** Who checks whom that day, once it has its number (day-checks.ts). */
export const ringOf = (network: string, day: number): CheckerRing | undefined => nets.get(network)?.numbers.get(day)?.ring;
/** The devices heard on a day; those with a `sig` keep files for others. */
export const heardOn = (network: string, day: number): ReadonlyMap<Hex, Readonly<Heard>> => nets.get(network)?.heard.get(day) ?? new Map();
/** Wipe, and tests. */
export function clearAttendance(): void { nets.clear(); saver.mark(); heardSaver.mark(); }
