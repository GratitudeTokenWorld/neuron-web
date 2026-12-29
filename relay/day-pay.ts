/**
 * What a passed day pays, as this relay takes part in it (engine/content/day-pay.ts; docs/research/2026-12-29/check-to-payment.md §2, §5): it keeps the owners' lines
 * and the holders' shelves, signs one statement a day, adds up the days all referees stated, and signs the rows of a closed period.
 *
 * What each entry is removed by: a line by its owner, or when its lock has been empty for days; shelves and statements by the close of their period; rows
 * after twelve periods; what a person got lately, once it has halved to nothing. A statement is on disk before it is shown, and the first one stands: a referee that stated a day twice would close it otherwise than the others.
 */
import type { IncomingMessage, ServerResponse } from 'http';
import { dayOf } from '../src/engine/content/checker-draw.js';
import type { DayShelf } from '../src/engine/content/day-check.js';
import {
  myPayAnswerPayload, myPayPayload,
  addDay, agreedHolders, closedPayload, closeMonth, isShelfOf, parseLines, parseShelfPost, parseStatement, signStatement, statementToWire,
  type DayStatement, type HeldLine, type Month, type MyPay, type Rows, type ShelfPost, type Storer,
} from '../src/engine/content/day-pay.js';
import { COLLECT_PERIODS, collectable, PAID_COPIES, payPeriodOf, PERIOD_DAYS } from '../src/engine/content/escrow.js';
import { gotPayload, intakeAfter, intakeAt, type GotAnswer, type Intake } from '../src/engine/content/intake.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { hashHex, utf8ToBytes, type Hex } from '../src/engine/core/hash.js';
import { sign, verify } from '../src/engine/core/keys.js';
import { isPeerRelay } from './attendance.js';
import { DAY_PAY_FILE } from './config.js';
import { networkHeader, networkParam, readJsonBody } from './http-util.js';
import { durableSaver, readStored } from './persist.js';
import { checkAndRecordIp, DAY_PAY_IP_MAX, getClientIp, ipDayPayLog, PRESENCE_IP_WINDOW_MS } from './rate-limit.js';

/** How far from this clock an owner's message or a device's question may be; longer than a line ended is remembered, an old message would bring it back. */
const CLOCK_MS = 10 * 60_000;
/** Days a line counts after another took its place: its holder may have signed that morning's shelf before it heard. */
const GONE_DAYS = 2;
/** Of one owner. ASSUMED. */
const MAX_HOLDERS = 2_000;
/** Of one line, those given up in the last days included: an owner gives lines once an hour at most. */
const MAX_VERSIONS = 80;
/** A day is stated this long after it ended, when the last results are in. */
const STATE_AFTER_MS = STORAGE_EPOCH_MS / 24;
/** Statements shown in one answer. */
const SHOWN_AT_ONCE = 10;
/** A period some referee never closed is given up after this many more, or nobody could collect a later one. What it would have paid is lost. */
const GIVEN_UP_AFTER = 3;

interface Version { number: number; filesRoot: Hex; bytes: number; /** The day another took its place. */ gone?: number }
/** Days on which a holder's lines were the same, so they are kept once. */
interface Run { lines: HeldLine[]; days: Map<number, { shelf: DayShelf; salt: string }> }
interface Net {
  lines: Map<Hex, Map<string, Version[]>>;        // owner → `holder part` → newest first
  owners: Map<Hex, Set<Hex>>;                     // holder → who has a line for it; made from `lines`, for every device asks for its own each hour
  shelves: Map<Hex, Run[]>;                       // holder → its runs
  statements: Map<number, Map<Hex, DayStatement>>;
  months: Map<number, { sums: Month; days: Set<number> }>;
  closed: Map<number, { rows: Rows; sigs: Map<Hex, Hex> }>;
  /** The first period with pay in it. */
  first?: number;
  /** Of this relay's own statements, those on disk: all that is shown. */
  shown: Set<number>;
  /** Person → what owners' lines gave them to keep lately: whose turn it is to get a file. */
  got: Map<Hex, Intake>;
  /** Owner → what its lines were counted for lately. */
  gave: Map<Hex, Intake>;
}
const nets = new Map<string, Net>();
const fresh = (): Net => ({ lines: new Map(), owners: new Map(), shelves: new Map(), statements: new Map(), months: new Map(), closed: new Map(), shown: new Set(), got: new Map(), gave: new Map() });
const netOf = (network: string): Net => { let n = nets.get(network); if (!n) nets.set(network, n = fresh()); return n; };

const saver = durableSaver(DAY_PAY_FILE, () => JSON.stringify([...nets].map(([network, n]) => [network, {
  first: n.first,
  lines: [...n.lines].map(([o, m]) => [o, [...m]]),
  shelves: [...n.shelves].map(([h, runs]) => [h, runs.map(r => ({ lines: r.lines, days: [...r.days] }))]),
  statements: [...n.statements].map(([d, m]) => [d, [...m.values()].map(statementToWire)]),
  months: [...n.months].map(([p, m]) => [p, [...m.days], [...m.sums].map(([who, s]) => [who, String(s.gross), String(s.spent), String(s.back)])]),
  closed: [...n.closed].map(([p, c]) => [p, rowsToWire(c.rows), [...c.sigs]]),
  got: [...n.got], gave: [...n.gave],
}])));
const rowsToWire = (rows: Rows): Array<[Hex, string, string]> => [...rows].map(([who, r]) => [who, String(r.earned), String(r.back)]);
const rowsFromWire = (raw: Array<[Hex, string, string]>): Rows => new Map(raw.map(([who, e, b]) => [who, { earned: BigInt(e), back: BigInt(b) }]));

/** What the archive says; passed in, so the rules can be tried without one. */
export interface Archive {
  /** The one human behind a device or account that may act; undefined for none, two, or a revoked one. */
  personOf: (pub: Hex) => Hex | undefined;
  /** The human a key was a device of, though it may be revoked by now. */
  humanOf: (pub: Hex) => Hex | undefined;
  /** Bytes the owner's lock still pays for (escrow.ts `paysFor`). */
  reservedOf: (owner: Hex) => number;
}
/** The most a line was over in any version that a shelf may still name. */
const standing = (versions: readonly Version[] | undefined, today: number): number =>
  (versions ?? []).reduce((n, v) => (v.gone === undefined || v.gone >= today - GONE_DAYS ? Math.max(n, v.bytes) : n), 0);

// ── An owner's lines ─────────────────────────────────────────────────────────

export type LinesAnswer = 'stored' | 'malformed' | 'not-now' | 'not-a-person' | 'more-than-reserved';
export function acceptLines(network: string, raw: unknown, a: Archive, now = Date.now()): LinesAnswer {
  const post = parseLines(raw, network), today = dayOf(now), n = netOf(network);
  if (!post) return 'malformed';
  if (Math.abs(now - post.number) > CLOCK_MS) return 'not-now';
  if (!a.personOf(post.owner)) return 'not-a-person';
  const mine = n.lines.get(post.owner) ?? new Map<string, Version[]>(), key = (l: { holder: Hex }): string => `${l.holder} ${post.part}`, reserved = a.reservedOf(post.owner);
  // What was given up counts as long as a shelf may name it: an owner could else hand the same room round all day, and its honest holders would share with everybody it passed.
  const before = [...mine.values()].reduce((s, v) => s + standing(v, today), 0), fresh = post.lines.filter(l => (mine.get(key(l))?.[0]?.number ?? -1) < post.number);
  const after = before + fresh.reduce((s, l) => s + Math.max(0, l.bytes - standing(mine.get(key(l)), today)), 0);
  // A message that only takes away stands, or an owner over its bound could never come under it.
  if (after > before && after > PAID_COPIES * reserved) return 'more-than-reserved';
  if (fresh.some(l => (mine.get(key(l))?.filter(v => v.gone === undefined || v.gone >= today - GONE_DAYS).length ?? 0) >= MAX_VERSIONS)) return 'not-now';
  if (new Set([...mine.keys(), ...fresh.filter(l => l.bytes > 0).map(key)]).size > MAX_HOLDERS) return 'more-than-reserved';
  for (const { holder, filesRoot, bytes } of fresh) {
    const had = mine.get(key({ holder }));
    if (!had && bytes === 0) continue;
    noteGot(n, post.owner, holder, bytes - (had?.[0]?.bytes ?? 0), reserved, a, now);
    noteOwner(n, holder, post.owner);
    mine.set(key({ holder }), [{ number: post.number, filesRoot, bytes }, ...(had ?? []).map(v => ({ ...v, gone: v.gone ?? today })).filter(v => v.gone >= today - GONE_DAYS)]);
  }
  if (mine.size > 0) n.lines.set(post.owner, mine);
  saver.mark();
  return 'stored';
}

const noteOwner = (n: Net, holder: Hex, owner: Hex): void => { const s = n.owners.get(holder); if (s) s.add(owner); else n.owners.set(holder, new Set([owner])); };

/**
 * A line grew: its holder's person got that much to keep. The owner says so and not the device, which would hide it to stay first. An owner is counted for no
 * more at a time than it pays to have kept, or one that puts lines up and takes them down again could send everybody else to the back for nothing.
 */
function noteGot(n: Net, owner: Hex, holder: Hex, grew: number, reserved: number, a: Archive, now: number): void {
  const person = grew > 0 ? a.personOf(holder) : undefined;
  if (!person || person === a.personOf(owner)) return;
  const counted = Math.min(grew, PAID_COPIES * reserved - intakeAt(n.gave.get(owner), now));
  if (counted <= 0) return;
  n.gave.set(owner, intakeAfter(n.gave.get(owner), counted, now));
  n.got.set(person, intakeAfter(n.got.get(person), counted, now));
}

/** What the people behind these devices got lately, in bytes; those that got nothing are left out. For `GET /presence`. */
export function intakesOf(network: string, pubs: readonly Hex[], a: Archive, now = Date.now()): Array<[Hex, number]> {
  const got = nets.get(network)?.got;
  if (!got?.size) return [];
  return pubs.flatMap(pub => { const person = a.personOf(pub), bytes = person ? Math.round(intakeAt(got.get(person), now)) : 0; return bytes > 0 ? [[pub, bytes] as [Hex, number]] : []; });
}

/** The same, signed by a referee. One that has counted nothing at all (just wiped) says nothing: it would say that nobody got anything. */
export function gotAnswer(network: string, pubs: readonly Hex[], a: Archive, referees: readonly Hex[], me: { pub: Hex; priv: Hex }, now = Date.now()): GotAnswer | undefined {
  if (!nets.get(network)?.got.size || !referees.includes(me.pub)) return undefined;
  const of = intakesOf(network, pubs, a, now);
  return { by: me.pub, ts: now, of, sig: sign(gotPayload(network, pubs, now, of), me.priv) };
}

/** The lines a holder has now, and the ones an owner gave. */
export function linesFor(network: string, pub: Hex, a: Archive, now = Date.now()): { held: HeldLine[]; given: MyPay['given'] } {
  const n = netOf(network), today = dayOf(now), held: HeldLine[] = [];
  for (const owner of n.owners.get(pub) ?? []) {
    for (const [key, [v]] of n.lines.get(owner) ?? []) {
      const [holder, part] = key.split(' ') as [Hex, string], person = holder === pub && v!.bytes > 0 ? a.personOf(owner) : undefined;
      if (person) held.push({ owner, part, person, number: v!.number, filesRoot: v!.filesRoot, bytes: v!.bytes });
    }
  }
  return { held, given: [...n.lines.get(pub) ?? []].map(([key, all]) => ({ holder: key.split(' ')[0]!, part: key.split(' ')[1]!, number: all[0]!.number, filesRoot: all[0]!.filesRoot, bytes: all[0]!.bytes, stands: standing(all, today) })) };
}

// ── A holder's shelf of the day ──────────────────────────────────────────────

export type ShelfAnswer = 'stored' | 'known' | 'second' | 'malformed' | 'not-a-person' | 'unknown-line' | 'other-root';
export function acceptShelf(network: string, raw: unknown, a: Archive, now = Date.now()): ShelfAnswer {
  const today = dayOf(now), post = parseShelfPost(raw, network, today), n = netOf(network);
  if (!post) return 'malformed';
  const { shelf, salt } = post, holder = shelf.holder, known = shelfOn(network, holder, today);
  if (known) return known.root.hash === shelf.root.hash ? 'known' : 'second';
  if (!a.personOf(holder)) return 'not-a-person';
  const lines: HeldLine[] = [];
  for (const [owner, part, number] of post.lines) {
    const v = n.lines.get(owner)?.get(`${holder} ${part}`)?.find(x => x.number === number && (x.gone === undefined || x.gone >= today - GONE_DAYS)), person = v && a.humanOf(owner);   // one revoked since this morning: its line is on the shelf that was signed
    // One that is on no owner's list would water the walk down: the shelf falls with it.
    if (!v || !person || v.bytes === 0) return 'unknown-line';
    lines.push({ owner, part, person, number, filesRoot: v.filesRoot, bytes: v.bytes });
  }
  if (!isShelfOf(post, lines)) return 'other-root';
  keepShelf(n, holder, today, { shelf, salt }, lines);
  return 'stored';
}

function keepShelf(n: Net, holder: Hex, day: number, day1: { shelf: DayShelf; salt: string }, lines: HeldLine[]): void {
  const runs = n.shelves.get(holder) ?? [], text = JSON.stringify(lines), same = runs.find(r => JSON.stringify(r.lines) === text);
  if (same) same.days.set(day, day1); else runs.push({ lines, days: new Map([[day, day1]]) });
  n.shelves.set(holder, runs);
  saver.mark();
}
const runOn = (n: Net, holder: Hex, day: number): Run | undefined => n.shelves.get(holder)?.find(r => r.days.has(day));
/** The shelf this holder signed for a day, if it was taken. */
export const shelfOn = (network: string, holder: Hex, day: number): DayShelf | undefined => {
  const n = nets.get(network);
  return n && runOn(n, holder, day)?.days.get(day)?.shelf;
};

// ── The day's statement, the month, the close ────────────────────────────────

export interface Closing extends Archive {
  me: { pub: Hex; priv: Hex };
  referees: readonly Hex[];
  /** Did the drawn people, or this relay below 20 people, pass this holder over this shelf that day? */
  passed: (day: number, holder: Hex, root: Hex) => boolean;
  /** Every storer with a lock, and what it pays for the day. */
  storers: (day: number) => Storer[];
  /** Every other relay's answer to this path. */
  ask: (path: string) => Promise<unknown[]>;
  now?: number;
}

const busy = new Set<string>();
/** Every minute; each step once a day or a period. */
export async function dayPayTick(network: string, t: Closing): Promise<void> {
  if (busy.has(network) || !t.referees.includes(t.me.pub)) return;
  busy.add(network);
  try { await step(network, t); } finally { busy.delete(network); }
}

const isFinal = (c: { sigs: Map<Hex, Hex> } | undefined, referees: readonly Hex[]): boolean => !!c && referees.every(r => c.sigs.has(r));

interface Answer { /** Statements from later days than this are there and not in the answer. */ upTo?: unknown; first?: unknown; statements?: unknown[]; closed?: Array<[number, Array<[Hex, Hex]>, Array<[Hex, string, string]>]> }

async function step(network: string, t: Closing): Promise<void> {
  const now = t.now ?? Date.now(), today = dayOf(now), period = payPeriodOf(today), n = netOf(network), { referees, me } = t;
  if (n.first === undefined) { n.first = period; saver.mark(); }
  const open = (): number => { let p = Math.max(n.first!, period - GIVEN_UP_AFTER + 1); while (p < period && isFinal(n.closed.get(p), referees)) p++; return p; };

  // What the others have, and of which days this asks.
  const asked = firstOpenDay(n, open());
  const answers = (await t.ask(`/day-pay?network=${network}&from=${asked}&closed=${open()}`)).filter((x): x is Answer => !!x && typeof x === 'object');
  for (const x of answers) {
    // One of them has been at it for longer: its days need this relay's statement too.
    if (Number.isSafeInteger(x.first) && (x.first as number) < n.first && n.closed.size === 0 && (x.first as number) >= period - COLLECT_PERIODS) { n.first = x.first as number; saver.mark(); }
    for (const raw of Array.isArray(x.statements) ? x.statements : []) takeStatement(n, network, raw, referees, today);
    for (const c of Array.isArray(x.closed) ? x.closed : []) takeClosed(n, network, c, t, period);
  }

  // This relay's own, one a day; only for days every other one has just shown what it has of: that may be a statement of this relay which its disk lost.
  if (answers.length >= referees.length - 1) {
    const last = Math.min(now - today * STORAGE_EPOCH_MS >= STATE_AFTER_MS ? today - 1 : today - 2, ...answers.map(x => (Number.isSafeInteger(x.upTo) ? x.upTo as number : Infinity)));
    // Not of earlier ones, though a period of the others that this relay lost is open to it now: they are asked for the next time.
    for (let day = Math.max(open() * PERIOD_DAYS, asked); day <= last; day++) {
      if (n.statements.get(day)?.has(me.pub) || n.months.get(payPeriodOf(day))?.days.has(day)) continue;
      const holders = [...n.shelves.keys()].flatMap(holder => {
        const shelf = shelfOn(network, holder, day), person = shelf && t.personOf(holder);
        return shelf && person && t.passed(day, holder, shelf.root.hash) ? [{ holder, person, root: shelf.root.hash }] : [];
      });
      const s = signStatement({ network, day, holders, storers: t.storers(day) }, me);
      n.statements.set(day, (n.statements.get(day) ?? new Map<Hex, DayStatement>()).set(me.pub, s));
      saver.mark();
      if (s.storers.length + holders.length > 0) console.log(`[Pay] ${network} ${day}: stated ${holders.length} holder(s) to pay and ${s.storers.length} storer(s)`);
    }
  }
  await saver.save();
  for (const [d, m] of n.statements) if (m.has(me.pub)) n.shown.add(d);

  // Days all of them stated.
  for (const [day, m] of [...n.statements].sort((a, b) => a[0] - b[0])) {
    const p = payPeriodOf(day), month = n.months.get(p) ?? { sums: new Map() as Month, days: new Set<number>() };
    if (n.closed.has(p) || month.days.has(day) || !n.shown.has(day) || !referees.every(r => m.has(r))) continue;
    const all = referees.map(r => m.get(r)!);
    if (!await haveShelves(network, n, day, all, t)) continue;
    // A day that cannot be added up must cost that day, at every referee alike: thrown from here it would stop every close after it.
    try { addDay(month.sums, all, (holder, root) => { const r = runOn(n, holder, day); return r?.days.get(day)?.shelf.root.hash === root ? r.lines : []; }); } catch (e) { console.error(`[Pay] ${network} ${day}: pays nobody:`, e); }
    month.days.add(day);
    n.months.set(p, month);
    saver.mark();
  }

  // Periods all days of which are in.
  for (const [p, m] of n.months) {
    if (p >= period || m.days.size < PERIOD_DAYS || n.closed.has(p)) continue;
    const { rows, burned } = closeMonth(m.sums);
    n.closed.set(p, { rows, sigs: new Map([[me.pub, sign(closedPayload(network, p, rows), me.priv)]]) });
    saver.mark();
    console.log(`[Pay] ${network} period ${p} closed here: ${rows.size} row(s), ${burned} milli burned`);
  }
  sweep(network, n, t, period, today);
  await saver.save();
}

/** The first day this relay still lacks a statement of somebody for. */
function firstOpenDay(n: Net, open: number): number {
  let d = open * PERIOD_DAYS;
  while (n.months.get(payPeriodOf(d))?.days.has(d) || n.closed.has(payPeriodOf(d))) d++;
  return d;
}

function takeStatement(n: Net, network: string, raw: unknown, referees: readonly Hex[], today: number): void {
  const at = raw as { day?: unknown; referee?: unknown } | null;
  // Before its signature is checked: the same ones come every minute.
  if (typeof at?.day !== 'number' || typeof at.referee !== 'string' || at.day >= today || n.statements.get(at.day)?.has(at.referee) || n.closed.has(payPeriodOf(at.day))) return;
  const s = parseStatement(raw, network, referees);
  if (!s) return;
  n.statements.set(s.day, (n.statements.get(s.day) ?? new Map<Hex, DayStatement>()).set(s.referee, s));
  saver.mark();
}

/** Another referee's signature under a closed period, or a period this relay signed and lost. */
function takeClosed(n: Net, network: string, raw: unknown, t: Closing, period: number): void {
  if (!Array.isArray(raw) || !Number.isSafeInteger(raw[0]) || (raw[0] as number) >= period || !Array.isArray(raw[1]) || !Array.isArray(raw[2])) return;
  const p = raw[0] as number, had = n.closed.get(p);
  if (isFinal(had, t.referees)) return;
  let rows: Rows;
  try { rows = had?.rows ?? rowsFromWire(raw[2] as Array<[Hex, string, string]>); } catch { return; }
  const payload = closedPayload(network, p, rows), sigs = new Map<Hex, Hex>();
  for (const x of (raw[1] as unknown[]).slice(0, t.referees.length)) {
    const [who, sig] = Array.isArray(x) ? x as [unknown, unknown] : [];
    if (typeof who === 'string' && typeof sig === 'string' && t.referees.includes(who) && !had?.sigs.has(who) && verify(sig, payload, who)) sigs.set(who, sig);
  }
  if (had) {
    for (const [who, sig] of sigs) { had.sigs.set(who, sig); saver.mark(); }
    if (sigs.size === 0 && !warned.has(`${network} ${p}`)) { warned.add(`${network} ${p}`); console.error(`[Pay] ${network} period ${p}: another referee closed it otherwise; nobody can collect it`); }
  } else if (t.referees.every(r => sigs.has(r))) { n.closed.set(p, { rows, sigs }); saver.mark(); }   // its own signature is among them
}
const warned = new Set<string>();

/** Every shelf the statements agree on is here; one this disk lost is asked for, and proves itself. */
async function haveShelves(network: string, n: Net, day: number, all: readonly DayStatement[], t: Closing): Promise<boolean> {
  for (const h of agreedHolders(all)) {
    if (shelfOn(network, h.holder, day)?.root.hash === h.root) continue;
    for (const raw of await t.ask(`/shelf-day?network=${network}&day=${day}&holder=${h.holder}`)) {
      const x = raw as { post?: unknown; lines?: HeldLine[] } | null, post = parseShelfPost(x?.post, network, day);
      if (!post || post.shelf.holder !== h.holder || post.shelf.root.hash !== h.root || !Array.isArray(x?.lines) || !isShelfOf(post, x.lines)) continue;
      keepShelf(n, h.holder, day, { shelf: post.shelf, salt: post.salt }, x.lines);
      break;
    }
    if (shelfOn(network, h.holder, day)?.root.hash !== h.root) return false;
  }
  return true;
}

function sweep(network: string, n: Net, t: Closing, period: number, today: number): void {
  const over = (p: number): boolean => p <= period - GIVEN_UP_AFTER || isFinal(n.closed.get(p), t.referees);
  // Its statements stay until the others have closed the period too, for they may still need them.
  for (const d of n.statements.keys()) if (over(payPeriodOf(d))) { n.statements.delete(d); n.shown.delete(d); saver.mark(); }
  for (const p of n.months.keys()) if (over(p)) { n.months.delete(p); saver.mark(); }
  for (const [p, c] of n.closed) if (p < period - COLLECT_PERIODS || (p <= period - GIVEN_UP_AFTER && !isFinal(c, t.referees))) { n.closed.delete(p); saver.mark(); }
  for (const [holder, runs] of n.shelves) {
    for (const r of runs) for (const d of r.days.keys()) if (over(payPeriodOf(d))) { r.days.delete(d); saver.mark(); }
    const left = runs.filter(r => r.days.size > 0);
    if (left.length === 0) n.shelves.delete(holder); else if (left.length < runs.length) n.shelves.set(holder, left);
  }
  if (sweptOn.get(network) === today) return;
  sweptOn.set(network, today);
  for (const m of [n.got, n.gave]) for (const [who, i] of m) if (intakeAt(i, today * STORAGE_EPOCH_MS) === 0) { m.delete(who); saver.mark(); }
  for (const [owner, m] of n.lines) {
    const paid = t.reservedOf(owner) > 0;
    for (const [holder, versions] of m) {
      if (!paid && versions[0]!.bytes > 0) { versions.unshift({ number: versions[0]!.number, filesRoot: '0'.repeat(64), bytes: 0 }); versions[1]!.gone = today; saver.mark(); }
      const left = versions.filter(v => v.gone === undefined || v.gone >= today - GONE_DAYS);
      if (left.length < versions.length) saver.mark();
      if (left.length === 1 && left[0]!.bytes === 0) m.delete(holder); else m.set(holder, left);
    }
    if (m.size === 0) n.lines.delete(owner);
  }
  n.owners = ownersOf(n.lines);
}
function ownersOf(lines: Net['lines']): Net['owners'] {
  const out: Net['owners'] = new Map();
  for (const [owner, m] of lines) for (const key of m.keys()) { const h = key.split(' ')[0]!, s = out.get(h); if (s) s.add(owner); else out.set(h, new Set([owner])); }
  return out;
}
const sweptOn = new Map<string, number>();

/** What a checkpoint of a person's main chain may collect at `now`, or undefined: nothing new. For the statement a referee signs. */
export function payOf(network: string, person: Hex, through: number, referees: readonly Hex[], now: number): { paid: bigint; paidThrough: number } | undefined {
  const n = nets.get(network), period = payPeriodOf(dayOf(now)), none = { earned: 0n, back: 0n };
  if (n?.first === undefined) return undefined;
  const c = collectable(through, period, p => {
    const closed = n.closed.get(p);
    if (isFinal(closed, referees)) return closed!.rows.get(person) ?? none;
    return p < n.first! || p <= period - GIVEN_UP_AFTER ? none : undefined;
  });
  // Nothing to collect: the chain does not say so.
  return c.paid > 0n ? { paid: c.paid, paidThrough: c.through } : undefined;
}

/** A person's pay as the app shows it: what can be collected, by period, and the period under way, before its burn. */
export function payView(network: string, person: Hex, referees: readonly Hex[]): { closed: Array<[number, string, string]>; open: Array<[number, number, string, string, string]> } {
  const n = netOf(network);
  return {
    closed: [...n.closed].filter(([, c]) => isFinal(c, referees) && c.rows.has(person)).map(([p, c]) => { const r = c.rows.get(person)!; return [p, String(r.earned), String(r.back)]; }),
    open: [...n.months].filter(([p]) => !isFinal(n.closed.get(p), referees)).map(([p, m]) => { const s = m.sums.get(person); return [p, m.days.size, String(s?.gross ?? 0n), String(s?.spent ?? 0n), String(s?.back ?? 0n)]; }),
  };
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

const json = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
const send = (res: ServerResponse, status: number, body: unknown): void => { res.writeHead(status, json); res.end(JSON.stringify(body)); };
const limited = (req: IncomingMessage, res: ServerResponse): boolean => {
  if (checkAndRecordIp(ipDayPayLog, getClientIp(req), DAY_PAY_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) return false;
  send(res, 429, { error: `Rate limit: max ${DAY_PAY_IP_MAX} per IP per minute` });
  return true;
};

const REPLY: Partial<Record<LinesAnswer | ShelfAnswer, number>> = { stored: 200, known: 200, malformed: 400, 'not-now': 400 };
async function take(req: IncomingMessage, res: ServerResponse, accept: (network: string, body: unknown) => LinesAnswer | ShelfAnswer): Promise<void> {
  if (limited(req, res)) return;
  let body: unknown;
  try { body = await readJsonBody(req); } catch (e) { send(res, 400, { error: (e as Error).message }); return; }
  const result = accept(networkHeader(req), body);
  // A holder counts on what it is told is stored.
  if (result === 'stored') try { await saver.save(); } catch { send(res, 503, { error: 'could not be kept' }); return; }
  send(res, REPLY[result] ?? 409, { result });
}
/** POST /lines and POST /shelf (x-network header). */
export const handleLines = (req: IncomingMessage, res: ServerResponse, archive: (network: string) => Archive): Promise<void> => take(req, res, (n, b) => acceptLines(n, b, archive(n)));
export const handleShelf = (req: IncomingMessage, res: ServerResponse, archive: (network: string) => Archive): Promise<void> => take(req, res, (n, b) => acceptShelf(n, b, archive(n)));

/** GET /my-pay?network=&pub=&ts=&sig=: a device's lines and its person's pay (`myPayPayload`), signed: a device counts referees, not addresses. */
export function handleMyPay(req: IncomingMessage, res: ServerResponse, archive: (network: string) => Archive, referees: (network: string) => readonly Hex[], me: { pub: Hex; priv: Hex }): void {
  if (limited(req, res)) return;
  const q = new URL(req.url!, 'http://localhost').searchParams, network = networkParam(q), pub = q.get('pub') ?? '', ts = Number(q.get('ts')), sig = q.get('sig') ?? '';
  if (!/^0[23][0-9a-f]{64}$/.test(pub) || !/^[0-9a-f]{128}$/.test(sig) || !(Math.abs(Date.now() - ts) <= CLOCK_MS) || !verify(sig, myPayPayload(network, pub, ts), pub)) {
    send(res, 403, { error: 'the question must be signed by the device it is about, now' });
    return;
  }
  const a = archive(network), person = a.personOf(pub);
  const body = JSON.stringify({ ...linesFor(network, pub, a), shelf: shelfOn(network, pub, dayOf(Date.now()))?.root.hash ?? null, ...(person ? { pay: payView(network, person, referees(network)) } : {}) });
  res.writeHead(200, {
    ...json, 'Access-Control-Expose-Headers': 'x-referee, x-referee-sig', 'x-referee': me.pub, 'x-referee-sig': sign(myPayAnswerPayload(sig, hashHex(utf8ToBytes(body))), me.priv),
  });
  res.end(body);
}

/** GET /day-pay?network=&from=&closed=: every statement here from that day on, and the closed periods from that one on. For the other relays only. */
export function handleDayPay(req: IncomingMessage, res: ServerResponse): void {
  if (!isPeerRelay(req)) { send(res, 403, {}); return; }
  const q = new URL(req.url!, 'http://localhost').searchParams, n = nets.get(networkParam(q)), from = Number(q.get('from')), closed = Number(q.get('closed'));
  if (!n || !Number.isSafeInteger(from) || !Number.isSafeInteger(closed)) { send(res, n ? 400 : 200, {}); return; }
  const days = [...n.statements].filter(([d]) => d >= from).sort((a, b) => a[0] - b[0]), told = days.slice(0, SHOWN_AT_ONCE);
  const statements = told
    .flatMap(([d, m]) => [...m.values()].filter(s => n.shown.has(d) || !ownKeys.has(s.referee)).map(statementToWire));
  send(res, 200, { first: n.first, ...(told.length < days.length ? { upTo: told[told.length - 1]![0] } : {}), statements, closed: [...n.closed].filter(([p]) => p >= closed).slice(0, 2).map(([p, c]) => [p, [...c.sigs], rowsToWire(c.rows)]) });
}
const ownKeys = new Set<Hex>();
/** Its own statements are shown only once they are on disk. */
export const setOwnKey = (pub: Hex): void => { ownKeys.add(pub); };

/** GET /shelf-day?network=&day=&holder=: a shelf with its lines, for a referee whose disk lost it. For the other relays only. */
export function handleShelfDay(req: IncomingMessage, res: ServerResponse): void {
  if (!isPeerRelay(req)) { send(res, 403, {}); return; }
  const q = new URL(req.url!, 'http://localhost').searchParams, day = Number(q.get('day')), n = nets.get(networkParam(q)), run = n && runOn(n, q.get('holder') ?? '', day), on = run?.days.get(day);
  send(res, on ? 200 : 404, on ? { post: { ...on, lines: run!.lines.map(l => [l.owner, l.part, l.number]) } satisfies ShelfPost, lines: run!.lines } : {});
}

// ── Disk ─────────────────────────────────────────────────────────────────────

interface Stored {
  first?: number; lines: Array<[Hex, Array<[Hex, Version[]]>]>; shelves: Array<[Hex, Array<{ lines: HeldLine[]; days: Array<[number, { shelf: DayShelf; salt: string }]> }>]>;
  statements: Array<[number, Array<{ referee: Hex; storers: Array<{ fee: string }> }>]>; months: Array<[number, number[], Array<[Hex, string, string, string]>]>;
  closed: Array<[number, Array<[Hex, string, string]>, Array<[Hex, Hex]>]>; got: Array<[Hex, Intake]>; gave: Array<[Hex, Intake]>;
}
export async function loadDayPay(): Promise<void> {
  for (const [network, s] of (await readStored(DAY_PAY_FILE) as Array<[string, Stored]> | null) ?? []) {
    const n = netOf(network);
    if (s.first !== undefined) n.first = s.first;
    n.got = new Map(s.got); n.gave = new Map(s.gave);
    for (const [o, m] of s.lines) n.lines.set(o, new Map(m));
    n.owners = ownersOf(n.lines);
    for (const [h, runs] of s.shelves) n.shelves.set(h, runs.map(r => ({ lines: r.lines, days: new Map(r.days) })));
    // From this relay's own disk: signed or checked before they were written.
    for (const [d, all] of s.statements) {
      n.statements.set(d, new Map(all.map(x => [x.referee, { ...x, storers: x.storers.map(o => ({ ...o, fee: BigInt(o.fee) })) } as unknown as DayStatement])));
      n.shown.add(d);
    }
    for (const [p, days, sums] of s.months) n.months.set(p, { days: new Set(days), sums: new Map(sums.map(([who, g, sp, b]) => [who, { gross: BigInt(g), spent: BigInt(sp), back: BigInt(b) }])) });
    for (const [p, rows, sigs] of s.closed) n.closed.set(p, { rows: rowsFromWire(rows), sigs: new Map(sigs) });
  }
}
export const saveDayPay = (): Promise<void> => saver.save();
/** Wipe, and tests. */
export function clearDayPay(): void { nets.clear(); warned.clear(); sweptOn.clear(); saver.mark(); }
