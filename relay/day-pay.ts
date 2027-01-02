/**
 * What a passed day pays, as this relay takes part in it (engine/content/day-pay.ts; docs/research/2026-12-29/check-to-payment.md §2, §5): it keeps the owners' lines
 * and the holders' shelves, signs one statement a day, adds up the days all referees stated, and signs the rows of a closed period.
 *
 * What each entry is removed by: a line by its owner, or once nothing pays for it and it is over what its person has free or LINE_DAYS old; shelves and statements by the close of their period (a holder's last
 * one a month after it); rows after COLLECT_PERIODS; what a person got lately, once it has halved to nothing. A statement is on disk before it is shown, and the first
 * one stands: a referee that stated a day twice would close it otherwise than the others.
 *
 * On disk is what changed, one record at a time (storage-node/journal.ts): written whole at every message, two people could make it too large to write at all.
 */
import path from 'path';
import type { IncomingMessage, ServerResponse } from 'http';
import { dayOf } from '../src/engine/content/checker-draw.js';
import type { DayShelf, ShelfKind } from '../src/engine/content/day-check.js';
import { fillerBlocks, fillerLatestMs } from '../src/engine/content/filler.js';
import {
  myPayAnswerPayload, myPayPayload,
  addDay, agreedFull, agreedHolders, agreedSmall, fullOf, isRest, MAX_STATED, closedPayload, closeMonth, isShelfOf, LINE_DAYS, parseLines, parseShelfPost, parseStatement, signStatement, statementToWire,
  type DayStatement, type Devices, type HeldLine, type Month, type MyPay, type Rows, type ShelfPost, type Storer,
} from '../src/engine/content/day-pay.js';
import { COLLECT_PERIODS, collectable, payPeriodOf, PERIOD_DAYS } from '../src/engine/content/escrow.js';
import { FREE_SMALL_BYTES, SMALL_GRACE_DAYS } from '../src/engine/content/gives.js';
import { gotPayload, intakeAfter, intakeAt, MISSED_DAYS, MISSED_OF_DAYS, type GotAnswer, type Intake } from '../src/engine/content/intake.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { FREE_TIER_BYTES, GB_BYTES } from '../src/engine/content/storage-price.js';
import { hashHex, utf8ToBytes, type Hex } from '../src/engine/core/hash.js';
import { sign, verify } from '../src/engine/core/keys.js';
import { Journal } from '../src/storage-node/journal.js';
import { isPeerRelay } from './attendance.js';
import { DAY_PAY_FILE } from './config.js';
import { mayCloseYesterday } from './day-over.js';
import { MAX_JSON_BODY, networkHeader, networkParam, readJsonBody } from './http-util.js';
import { checkAndRecordIp, DAY_PAY_IP_MAX, getClientIp, ipDayPayLog, ipMyPayLog, PRESENCE_IP_WINDOW_MS } from './rate-limit.js';
import { forgetNetwork } from './network-keys.js';

/** How far from this clock an owner's message or a device's question may be; longer than a line ended is remembered, an old message would bring it back. */
const CLOCK_MS = 10 * 60_000;
/** Days a line counts after another took its place: its holder may have signed that morning's shelf before it heard. */
const GONE_DAYS = 2;
/** Of one owner; its two lines for one holder (day-pay.ts `restOf`) count once. ASSUMED. */
const MAX_HOLDERS = 2_000;
/** Of one person, all devices together; the same way. */
const MAX_PERSON_LINES = 2 * MAX_HOLDERS;
const holdersIn = (keys: readonly string[]): number => new Set(keys.map(k => (isRest(k) ? k.slice(0, -1) : k))).size;
/**
 * Lines one person may change in a day: each stays for GONE_DAYS. The app changes one every six hours at most, or once a day when it has many (owner-lines.ts).
 * A holder's first line and one that ends are not counted: refused, they cost holders their pay and the owner its room, and MAX_PERSON_LINES bounds them.
 */
export const MAX_CHANGES_A_DAY = 6_000;
/** A shelf of free files is forgotten after this many days; the next one takes its place long before. */
const FREE_KEPT_DAYS = 30;
/** So long a proven lie about empty space counts. */
export const LIED_DAYS = 30;
/** A passed check of a paid shelf says for so many days what its person keeps (D36.4). Free ones are drawn one day in seven, each day anew: in two weeks one holder in eight has no such day, in 30 days one in a hundred. */
const SHOWN_DAYS = 14, SHOWN_FREE_DAYS = FREE_KEPT_DAYS;
/** Of one person's files, at one other person, how much counts as shown: a few friends could else make a boast true with lines for each other. */
const SHOWN_OF_ONE = GB_BYTES;
/** Who has only the small free part is asked about for so long after the last line. */
const SMALL_KEPT_DAYS = 180;
/** Days of statements shown in one answer, and letters of it after which no further day is added: the asker drops a longer one than {@link MAX_ANSWER}, and would again every minute. */
const SHOWN_AT_ONCE = 10, SHOWN_LETTERS = 1_500_000;
/** Bytes of another relay's answer. One day of 20,000 people without space and as many holders is 30 MB in three statements (MEASURED), and two closed periods of them come with it. */
export const MAX_ANSWER = 48 * 1024 * 1024;
/** A period some referee never closed is given up after this many more, or nobody could collect a later one. What it would have paid is lost. */
const GIVEN_UP_AFTER = 3;

interface Version { number: number; filesRoot: Hex; bytes: number; /** The day another took its place. */ gone?: number }
/** Days on which a holder's lines were the same, so they are kept once. */
interface Run { lines: HeldLine[]; days: Map<number, { shelf: DayShelf; salt: string }>; /** Its name on disk: the first of its days. */ id: number; /** The last of them; the days themselves go with their period. */ last: number; /** The last of them on which it passed its check. */ passed?: number }
interface OpenMonth { sums: Month; days: Set<number>; devices: Devices }
/** The days a device was there and did not pass, of the last {@link MISSED_OF_DAYS}. */
interface Missed { person: Hex; days: number[] }
/** Bytes of each other person's files. */
type Owned = Array<[person: Hex, bytes: number]>;
/** `kept`: what of it is other people's, `of` whose. `passed`: of a day that was counted. `shown`: the last one that passed, which may be an earlier one (shownIn). `before`: yesterday's, which may not be counted yet. */
export interface FreeShelf extends FreeDay { shown?: { day: number; of: Owned }; before?: FreeDay }
interface FreeDay { shelf: DayShelf; lines: number; kept: number; of: Owned; passed?: boolean }
/** `before`: the one of the day before, which is counted when today's may be here already. `shown`: the last day it passed, and over how much. `lied`: the last day a block on it was shown to be no filler. */
export interface FillerShelf { shelf: DayShelf; before?: DayShelf; shown?: { day: number; bytes: number }; lied?: number }
interface Net {
  lines: Map<Hex, Map<string, Version[]>>;        // owner → `holder part` → newest first
  owners: Map<Hex, Set<Hex>>;                     // holder → who has a line for it; made from `lines`, for every device asks for its own each hour
  persons?: Map<Hex, Set<Hex>>;                   // person → its accounts with lines; the same, made when it is asked for (personsIn)
  changes: { day: number; by: Map<Hex, number> }; // person → lines changed today
  shelves: Map<Hex, Run[]>;                       // holder → its runs
  statements: Map<number, Map<Hex, DayStatement>>;
  months: Map<number, OpenMonth>;
  closed: Map<number, { rows: Rows; sigs: Map<Hex, Hex> }>;
  /** The first period with pay in it. */
  first?: number;
  /** The oldest closed period this disk may lack; past all of them once the others were asked, which is once a day. */
  back?: number;
  backOn?: number;
  /** When this relay began to keep lines, on this disk. */
  since?: number;
  /** Of this relay's own statements, those on disk: all that is shown. */
  shown: Set<number>;
  /** Person → what came onto their devices' shelves lately: whose turn it is to get a file. */
  got: Map<Hex, Intake>;
  /** Holder → the last shelf of files nobody pays it for, once a week (FreeShelf). */
  free: Map<Hex, FreeShelf>;
  /** Holder → its last shelf of filler, every day (engine/content/filler.ts). */
  filler: Map<Hex, FillerShelf>;
  /** Person → what they were shown to keep, as of a day; made when it is asked for (shownIn). */
  proven?: { day: number; of: ReadonlyMap<Hex, number>; /** With what is paid for in full: who keeps one large customer's files gives as much as who keeps many small ones'. */ gives: ReadonlyMap<Hex, number> };
  /** The last day whose passes are written down (notePassed). */
  noted?: number;
  missed: Map<Hex, Missed>;                       // device →
  /** How full the network was on the newest day all referees stated, in hundredths, and the day this relay learned that it is too full for more. */
  full?: { day: number; full?: number; since?: number };
  /** Who has only the small free part, as all referees stated on the newest day; since when, as this relay learned it, and the last day it had files here. */
  small?: { day: number; of: Map<Hex, { since: number; seen: number }> };
}
const nets = new Map<string, Net>();
const fresh = (): Net => ({ lines: new Map(), owners: new Map(), changes: { day: 0, by: new Map() }, shelves: new Map(), statements: new Map(), months: new Map(), closed: new Map(), shown: new Set(), got: new Map(), free: new Map(), filler: new Map(), missed: new Map() });
const netOf = (network: string): Net => { let n = nets.get(network); if (!n) nets.set(network, n = fresh()); return n; };

const TABLES = ['first', 'since', 'lines', 'shelves', 'statements', 'months', 'closed', 'got', 'free', 'filler', 'missed', 'full', 'small'] as const;
type Table = typeof TABLES[number];
let disk: Journal | undefined, written: Promise<void> = Promise.resolve(), failed = false;
const openDisk = (): Journal => (disk ??= Journal.open(path.dirname(DAY_PAY_FILE), path.basename(DAY_PAY_FILE, '.json'), () => true, { log: m => console.error(`[Pay] ${m}`) }));
/** `undefined` deletes. */
function put(network: string, table: Table, key: string | number, value: unknown): void {
  written = openDisk().put(table, `${network} ${key}`, value);
  written.catch(() => { failed = true; });
}
/** Resolves once all of it is on disk; rejects when it could not be written, and then this memory is ahead of the disk: the next step reads that back. */
const saved = (): Promise<void> => written;
const putLine = (network: string, owner: Hex, key: string, v: Version[] | undefined): void => put(network, 'lines', `${owner} ${key}`, v);
const putRun = (network: string, holder: Hex, r: Run, gone = false): void => put(network, 'shelves', `${holder} ${r.id}`, gone ? undefined : { lines: r.lines, days: [...r.days], last: r.last, passed: r.passed });
const putStatement = (network: string, s: DayStatement): void => put(network, 'statements', `${s.day} ${s.referee}`, statementToWire(s));
const putMonth = (network: string, p: number, m: OpenMonth): void => put(network, 'months', p, [[...m.days], [...m.sums].map(([who, s]) => [who, String(s.gross), String(s.spent), String(s.back)]), [...m.devices].map(([d, x]) => [d, x.person, String(x.earned), x.failed])]);
const putClosed = (network: string, p: number, c: { rows: Rows; sigs: Map<Hex, Hex> }): void => put(network, 'closed', p, [rowsToWire(c.rows), [...c.sigs]]);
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
  /** Does the owner's lock pay for this day? The same all day long: the checkpoint before it says so. */
  paysOn: (owner: Hex, day: number) => boolean;
  /** The same as of a day gone by: what the lock then in force pays for. */
  reservedOn?: (owner: Hex, day: number) => number;
  /** Bytes a device's chain offers. */
  offeredBy?: (holder: Hex) => number;
  /** Is this the day a holder is asked about its free files? Undefined: the day has no number. */
  freeDay?: (holder: Hex, day: number) => boolean | undefined;
  /** The last period a person's main chain has collected. */
  collected?: (person: Hex) => number | undefined;
  /** From which day on a person has less free, as far as this relay counts (gives.ts). */
  lessFrom?: (person: Hex) => number | undefined;
}
/** Of what an account reserved, what the fee is for: the chain frees the first 10 GB of each account, the relays those of a person, once. */
const paidBytes = (reserved: number): number => Math.max(0, reserved - FREE_TIER_BYTES);
const freeFor = (n: Net, person: Hex): number => (n.small?.of.has(person) ? FREE_SMALL_BYTES : FREE_TIER_BYTES);
const listedBy = (n: Net, owner: Hex): number => [...n.lines.get(owner)?.values() ?? []].reduce((s, v) => s + v[0]!.bytes, 0);
const standingOf = (n: Net, owner: Hex, today: number): number => [...n.lines.get(owner)?.values() ?? []].reduce((s, v) => s + standing(v, today), 0);
/** By what its accounts list and do not pay for, the least first: in this order they have what is free for a person (overOf). */
const byUse = (x: { owner: Hex; more: number }, y: { owner: Hex; more: number }): number => x.more - y.more || (x.owner < y.owner ? -1 : 1);
const othersOf = (n: Net, a: Pick<Archive, 'personOf'>, owner: Hex, person: Hex, today: number): Hex[] => [...personsIn(n, a, today).get(person) ?? []].filter(o => o !== owner);
/**
 * What is free for an account, which is what its app pays by: what the person's other accounts leave of it, or what it uses already and would keep. By the lines there are;
 * those given up in the last days count only against new ones (mayHave), or what another account deleted would have to be paid for here.
 */
function freeOf(n: Net, a: Pick<Archive, 'personOf' | 'reservedOf'>, owner: Hex, person: Hex, today: number, all = freeFor(n, person)): number {
  const use = (o: Hex) => ({ owner: o, more: Math.max(0, listedBy(n, o) - paidBytes(a.reservedOf(o))) }), me = use(owner), others = othersOf(n, a, owner, person, today).map(use);
  const less = (of: typeof others): number => Math.max(0, all - of.reduce((s, o) => s + o.more, 0));
  return Math.max(less(others), Math.min(me.more, less(others.filter(o => byUse(o, me) < 0))));
}
/** Bytes others may keep for an owner, all its lines together: what it pays for, and what is free for it. */
const mayHave = (n: Net, a: Pick<Archive, 'personOf' | 'reservedOf' | 'reservedOn'>, owner: Hex, person: Hex, today: number): number =>
  Math.min(paidBytes(a.reservedOf(owner)) + Math.max(0, freeFor(n, person) - othersOf(n, a, owner, person, today).reduce((s, o) => s + Math.max(0, standingOf(n, o, today) - paidBytes(a.reservedOf(o))), 0)), n.full?.since === undefined ? Infinity : Math.max(a.reservedOn?.(owner, n.full.since + 1) ?? 0, FREE_TIER_BYTES));
/**
 * Too full for more: from here on an owner lists no more than it paid for when that began, until the network is below the second mark again. A file on no line is
 * an unpaid spare and the first to go (network/storage/room.ts), so an app that does not ask whether there is room (storage/upload-room.ts) gains nothing that lasts.
 * It ends sooner than at 80 %, where who gives space may store more there: that is the way out. On what ALL referees stated, so they refuse alike: a line only some show would only age slower.
 */
const TOO_FULL = 90, ROOM_AGAIN = 85;
function noteFull(network: string, n: Net, day: number, full: number | undefined, today: number): void {
  if (n.full && n.full.day >= day) return;
  // A day that says nothing neither begins it nor ends it. From today, not that day: what was listed in between stays, and could else never be repaired.
  const since = full === undefined ? n.full?.since : full >= TOO_FULL ? n.full?.since ?? today : full < ROOM_AGAIN ? undefined : n.full?.since;
  n.full = { day, ...(full === undefined ? {} : { full }), ...(since === undefined ? {} : { since }) };
  put(network, 'full', '-', n.full);
}
/** From the same days at every referee, so they refuse alike. Since today, not that day: after days on which a relay was away the grace would be over before anybody knew. */
function noteSmall(network: string, n: Net, day: number, people: readonly Hex[], here: ReadonlyMap<Hex, unknown>, today: number): void {
  if (n.small && n.small.day >= day) return;
  n.small = { day, of: new Map(people.map((p) => { const had = n.small?.of.get(p); return [p, { since: had?.since ?? today, seen: here.has(p) || !had ? today : had.seen }]; })) };
  put(network, 'small', '-', [day, [...n.small.of]]);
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
  const person = a.personOf(post.owner);
  if (!person) return 'not-a-person';
  const mine = n.lines.get(post.owner) ?? new Map<string, Version[]>(), key = (l: { holder: Hex }): string => `${l.holder} ${post.part}`;
  // What was given up counts as long as a shelf may name it: an owner could else hand the same room round all day, and its honest holders would share with everybody it passed.
  const before = [...mine.values()].reduce((s, v) => s + standing(v, today), 0), fresh = post.lines.filter(l => (mine.get(key(l))?.[0]?.number ?? -1) < post.number);
  const after = before + fresh.reduce((s, l) => s + Math.max(0, l.bytes - standing(mine.get(key(l)), today)), 0);
  // A message that only takes away stands, or an owner over its bound could never come under it. One that gives back a line which ended here (overOf) does not.
  if (fresh.some(l => l.bytes > (mine.get(key(l))?.[0]?.bytes ?? 0)) && after > mayHave(n, a, post.owner, person, today)) return 'more-than-reserved';
  const persons = personsIn(n, a, today), added = fresh.filter(l => l.bytes > 0 && !mine.has(key(l))).length, mineThen = added > 0 ? holdersIn([...mine.keys(), ...fresh.map(key)]) : 0;
  const others = added > 0 ? [...persons.get(person) ?? []].filter(o => o !== post.owner).reduce((s, o) => s + holdersIn([...n.lines.get(o)?.keys() ?? []]), 0) : 0;
  if (added > 0 && (mineThen > MAX_HOLDERS || others + mineThen > MAX_PERSON_LINES)) return 'more-than-reserved';
  const changes = fresh.filter(l => l.bytes > 0 && mine.has(key(l))).length, changed = (n.changes.by.get(person) ?? 0) + changes;
  if (changes > 0 && changed > MAX_CHANGES_A_DAY) return 'not-now';
  n.changes.by.set(person, changed);
  for (const { holder, filesRoot, bytes } of fresh) {
    const k = key({ holder }), had = mine.get(k);
    if (!had && bytes === 0) continue;
    note(n.owners, holder, post.owner);
    const versions = [{ number: post.number, filesRoot, bytes }, ...(had ?? []).map(v => ({ ...v, gone: v.gone ?? today })).filter(v => v.gone >= today - GONE_DAYS)];
    mine.set(k, versions);
    putLine(network, post.owner, k, versions);
  }
  if (mine.size > 0) { n.lines.set(post.owner, mine); note(persons, person, post.owner); }
  return 'stored';
}

/** Who has which accounts with lines; after a start also how many lines each changed today, or a relay that restarted would take what the others refuse. */
function personsIn(n: Net, a: Pick<Archive, 'personOf'>, today: number): Map<Hex, Set<Hex>> {
  const count = n.changes.day === 0;
  if (n.changes.day !== today) n.changes = { day: today, by: new Map() };
  if (n.persons && !count) return n.persons;
  n.persons = new Map();
  for (const [owner, m] of n.lines) {
    const p = a.personOf(owner);
    if (!p) continue;
    note(n.persons, p, owner);
    if (count) for (const v of m.values()) for (const x of v.slice(0, -1)) if (x.bytes > 0 && dayOf(x.number) === today) n.changes.by.set(p, (n.changes.by.get(p) ?? 0) + 1);
  }
  return n.persons;
}

const note = (m: Map<Hex, Set<Hex>>, key: Hex, of: Hex): void => { const s = m.get(key); if (s) s.add(of); else m.set(key, new Set([of])); };

/**
 * What came onto a shelf that was not on the one before: its holder's person got that much to keep. Counted when the holder signs for it, not when an owner gives a
 * line: anybody could else send whom it likes to the back with lines for files it never sent. A holder that leaves something off to stay first is not paid for it.
 */
function noteGot(network: string, n: Net, holder: Hex, lines: readonly HeldLine[], before: Run | undefined, a: Archive, now: number): void {
  const person = a.personOf(holder), had = new Map(before?.lines.map(l => [`${l.owner} ${l.part}`, l.bytes]));
  const grew = lines.reduce((s, l) => s + (l.person === person ? 0 : Math.max(0, l.bytes - (had.get(`${l.owner} ${l.part}`) ?? 0))), 0);
  if (!person || grew === 0) return;
  const i = intakeAfter(n.got.get(person), grew, now);
  n.got.set(person, i);
  put(network, 'got', person, i);
}

/** What the people behind these devices got lately, in bytes; those that got nothing are left out. For `GET /presence`. */
export function intakesOf(network: string, pubs: readonly Hex[], a: Archive, now = Date.now()): Array<[Hex, number]> {
  const got = nets.get(network)?.got;
  if (!got?.size) return [];
  return pubs.flatMap(pub => { const person = a.personOf(pub), bytes = person ? Math.round(intakeAt(got.get(person), now)) : 0; return bytes > 0 ? [[pub, bytes] as [Hex, number]] : []; });
}

/**
 * Whether these people are to get nothing new. A day counts when the device was there for most of it, had something to show, and was not passed: whoever hangs up
 * is no better off than one that answers wrong. Something to show: lines of its own last shelf, of two people at least, that still stand; a line it never signed for
 * may be anybody's, and one owner alone could leave a line standing for files it took away. Not a day on which most did not pass: then it was the relays, or the way to them.
 */
function noteMissed(network: string, n: Net, day: number, paid: ReadonlySet<Hex>, t: Closing): void {
  const there = [...n.shelves.keys()].filter(h => {
    const run = lastRun(n, h)!;
    return run.last >= day - PERIOD_DAYS && t.there(day, h) && new Set(run.lines.filter(l => (n.lines.get(l.owner)?.get(`${h} ${l.part}`)?.[0]?.bytes ?? 0) > 0).map(l => l.person)).size >= 2;
  }), missed = there.filter(h => !paid.has(h));
  if (2 * missed.length > there.length) return;
  for (const holder of missed) {
    const person = t.personOf(holder), had = n.missed.get(holder)?.days ?? [];
    if (!person || had.includes(day)) continue;
    const m = { person, days: [...had.filter(d => d > day - MISSED_OF_DAYS), day] };
    n.missed.set(holder, m);
    put(network, 'missed', holder, m);
  }
}
function outOf(n: Net | undefined, pubs: readonly Hex[], a: Archive, today: number): Hex[] {
  const out = new Set([...n?.missed.values() ?? []].filter(m => m.days.filter(d => d > today - MISSED_OF_DAYS).length >= MISSED_DAYS).map(m => m.person));
  return out.size === 0 ? [] : pubs.filter(p => { const person = a.personOf(p); return person !== undefined && out.has(person); });
}

const ownedBy = (lines: readonly HeldLine[], me: Hex | undefined): Owned => {
  const of = new Map<Hex, number>();
  for (const l of lines) if (l.person !== me) of.set(l.person, (of.get(l.person) ?? 0) + l.bytes);
  return [...of];
};
/**
 * What each person was shown to keep for others: the shelves their devices passed the check over in the last {@link SHOWN_DAYS}, paid and free, as far as the owner's lines still
 * stand, or one gigabyte could be shown by one friend after another; at most {@link SHOWN_OF_ONE} of one owner's person. Free space cannot be proven, so this is how far an offer of it is believed (intake.ts → believedBytes).
 */
function shownIn(n: Net, a: Pick<Archive, 'personOf' | 'humanOf'>, today: number): NonNullable<Net['proven']> {
  if (n.proven?.day === today) return n.proven;
  /** Holder, or a holder's person → whose files → bytes. */
  type Kept = Map<Hex, Map<Hex, number>>;
  const shown: Kept = new Map(), paid: Kept = new Map(), stands: Kept = new Map(), all: Kept = new Map(), allPaid: Kept = new Map(), since = today - SHOWN_DAYS;
  const add = (to: Kept, key: Hex, who: Hex, bytes: number): void => { const m = to.get(key) ?? new Map<Hex, number>(); to.set(key, m); m.set(who, (m.get(who) ?? 0) + bytes); };
  for (const [holder, runs] of n.shelves) {
    const run = runs.reduce<Run | undefined>((b, r) => ((r.passed ?? -1) >= since && (r.passed ?? -1) > (b?.passed ?? -1) ? r : b), undefined);
    for (const [who, bytes] of run ? ownedBy(run.lines, undefined) : []) { add(shown, holder, who, bytes); add(paid, holder, who, bytes); }
  }
  for (const [holder, f] of n.free) if (f.shown && f.shown.day >= today - SHOWN_FREE_DAYS) for (const [who, bytes] of f.shown.of) add(shown, holder, who, bytes);
  for (const [owner, m] of n.lines) {
    const who = a.humanOf(owner);
    for (const [key, [v]] of who ? m : []) { const holder = key.split(' ')[0]!; if (shown.has(holder)) add(stands, holder, who!, v!.bytes); }
  }
  for (const [holder, of] of shown) {
    const person = a.personOf(holder);
    for (const [who, bytes] of person ? of : []) {
      const still = who === person ? 0 : Math.min(bytes, stands.get(holder)?.get(who) ?? 0);
      if (still > 0) { add(all, person!, who, still); add(allPaid, person!, who, Math.min(still, paid.get(holder)?.get(who) ?? 0)); }
    }
  }
  const of = new Map<Hex, number>(), gives = new Map<Hex, number>();
  for (const [p, m] of all) {
    of.set(p, [...m.values()].reduce((s, b) => s + Math.min(b, SHOWN_OF_ONE), 0));
    gives.set(p, [...m].reduce((s, [who, b]) => { const pays = allPaid.get(p)!.get(who)!; return s + pays + Math.min(b - pays, SHOWN_OF_ONE); }, 0));
  }
  return n.proven = { day: today, of, gives };
}

/** Whom this relay named in its own last statement, and who has only the small free part by the word of all: for gives.ts. */
export function namedHere(network: string): (person: Hex) => boolean {
  const n = nets.get(network);
  let own: DayStatement | undefined;
  for (const m of n?.statements.values() ?? []) for (const k of ownKeys) { const s = m.get(k); if (s && s.day > (own?.day ?? -1)) own = s; }
  const named = new Set(own?.small);
  return person => named.has(person) || !!n?.small?.of.has(person);
}
/** For who only counts (gives.ts): the `gives` of {@link shownIn}, and how full the network was on the newest day all referees stated, 0 to 1. */
export const shownNow = (network: string, a: Archive, now = Date.now()): ReadonlyMap<Hex, number> => shownIn(netOf(network), a, dayOf(now)).gives;
export const fullNow = (network: string): number | undefined => { const full = nets.get(network)?.full?.full; return full === undefined ? undefined : full / 100; };

/** The same, signed by a referee. One that has counted nothing at all (just wiped) says nothing: it would say that nobody got anything. */
export function gotAnswer(network: string, pubs: readonly Hex[], a: Archive, referees: readonly Hex[], me: { pub: Hex; priv: Hex }, now = Date.now(), on?: { people: number; has: (pub: Hex) => boolean }): GotAnswer | undefined {
  const n = nets.get(network);
  if (!n || !(n.got.size || n.missed.size || n.shelves.size || n.free.size || on) || !referees.includes(me.pub)) return undefined;
  const of = intakesOf(network, pubs, a, now), out = outOf(n, pubs, a, dayOf(now)), shown = shownIn(n, a, dayOf(now)).of;
  const kept = pubs.flatMap((pub): Array<[Hex, number]> => { const person = a.personOf(pub), bytes = person ? shown.get(person) ?? 0 : 0; return bytes > 0 ? [[pub, bytes]] : []; });
  const said = { ts: now, of, out, kept, steady: on ? { people: on.people, of: pubs.filter(p => on.has(p)) } : null };
  return { by: me.pub, ...said, sig: sign(gotPayload(network, pubs, said), me.priv) };
}

/** Bytes on the lines others have for this device, the free gigabyte's included: they take room, too. */
function keptFor(n: Net, holder: Hex, person: Hex, a: Pick<Archive, 'personOf'>): number {
  let sum = 0;
  for (const owner of n.owners.get(holder) ?? []) {
    if ((a.personOf(owner) ?? person) === person) continue;
    for (const [key, [v]] of n.lines.get(owner) ?? []) if (key.startsWith(`${holder} `)) sum += v!.bytes;
  }
  return sum;
}

/** The lines a holder has now, and the ones an owner gave. */
export function linesFor(network: string, pub: Hex, a: Archive, now = Date.now()): { held: HeldLine[]; given: MyPay['given'] } {
  const n = netOf(network), today = dayOf(now), held: HeldLine[] = [];
  for (const owner of n.owners.get(pub) ?? []) {
    for (const [key, [v]] of n.lines.get(owner) ?? []) {
      const [holder, part] = key.split(' ') as [Hex, string], person = holder === pub && v!.bytes > 0 ? a.personOf(owner) : undefined;
      if (person) held.push({ owner, part, person, number: v!.number, filesRoot: v!.filesRoot, bytes: v!.bytes, ...(a.paysOn(owner, today) ? {} : { free: true as const }) });
    }
  }
  return { held, given: [...n.lines.get(pub) ?? []].map(([key, all]) => ({ holder: key.split(' ')[0]!, part: key.split(' ')[1]!, number: all[0]!.number, filesRoot: all[0]!.filesRoot, bytes: all[0]!.bytes, stands: standing(all, today) })) };
}

// ── A holder's shelf of the day ──────────────────────────────────────────────

export type ShelfAnswer = 'stored' | 'known' | 'second' | 'malformed' | 'not-now' | 'not-a-person' | 'unknown-line' | 'other-root';
export function acceptShelf(network: string, raw: unknown, a: Archive, now = Date.now()): ShelfAnswer {
  const today = dayOf(now), post = parseShelfPost(raw, network, today), n = netOf(network);
  if (!post) return 'malformed';
  const { shelf, salt } = post, holder = shelf.holder, free = shelf.kind === 'free', known = shelfOn(network, holder, today, shelf.kind);
  if (known) return known.root.hash === shelf.root.hash ? 'known' : 'second';
  if (!a.personOf(holder)) return 'not-a-person';
  if (shelf.kind === 'filler') {
    if (fillerBlocks(shelf.root) === null) return 'malformed';
    if ((today + 1) * STORAGE_EPOCH_MS - now < fillerLatestMs()) return 'not-now';
    const { shelf: before, shown, lied } = n.filler.get(holder) ?? {}, f: FillerShelf = { shelf, ...(before ? { before } : {}), ...(shown ? { shown } : {}), ...(lied === undefined ? {} : { lied }) };
    n.filler.set(holder, f);
    put(network, 'filler', holder, f);
    return 'stored';
  }
  if (free && a.freeDay?.(holder, today) !== true) return 'not-now';
  const lines: HeldLine[] = [];
  for (const [owner, part, number] of post.lines) {
    const v = n.lines.get(owner)?.get(`${holder} ${part}`)?.find(x => x.number === number && (x.gone === undefined || x.gone >= today - GONE_DAYS)), person = v && a.humanOf(owner);   // one revoked since this morning: its line is on the shelf that was signed
    // One that is on no owner's list would water the walk down: the shelf falls with it.
    // One that nobody pays for would too: a free gigabyte costs a friend nothing. Those have a shelf of their own, which pays nothing.
    if (!v || !person || v.bytes === 0 || a.paysOn(owner, today) === free) return 'unknown-line';
    lines.push({ owner, part, person, number, filesRoot: v.filesRoot, bytes: v.bytes });
  }
  if (!isShelfOf(post, lines)) return 'other-root';
  if (free) {
    const was = n.free.get(holder), shown = was?.shown, of = ownedBy(lines, a.personOf(holder));
    let before: FreeDay | undefined;
    if (was?.shelf.day === today - 1) { const { shown: _, before: __, ...day } = was; before = day; }
    const f: FreeShelf = { shelf, lines: lines.length, kept: of.reduce((s, [, b]) => s + b, 0), of, ...(shown ? { shown } : {}), ...(before ? { before } : {}) };
    n.free.set(holder, f);
    put(network, 'free', holder, f);
    return 'stored';
  }
  noteGot(network, n, holder, lines, lastRun(n, holder), a, now);
  keepShelf(network, n, holder, today, { shelf, salt }, lines);
  return 'stored';
}

const lastRun = (n: Net, holder: Hex): Run | undefined => n.shelves.get(holder)?.reduce((a, b) => (b.last > a.last ? b : a));
function keepShelf(network: string, n: Net, holder: Hex, day: number, day1: { shelf: DayShelf; salt: string }, lines: HeldLine[]): void {
  const runs = n.shelves.get(holder) ?? [], text = JSON.stringify(lines);
  let run = runs.find(r => JSON.stringify(r.lines) === text);
  if (!run) runs.push(run = { lines, days: new Map(), id: day, last: day });
  run.days.set(day, day1);
  run.last = Math.max(run.last, day);
  n.shelves.set(holder, runs);
  putRun(network, holder, run);
}
const runOn = (n: Net, holder: Hex, day: number): Run | undefined => n.shelves.get(holder)?.find(r => r.days.has(day));
const freeOn = (n: Net | undefined, holder: Hex, day: number): FreeDay | undefined => { const f = n?.free.get(holder); return [f, f?.before].find(s => s?.shelf.day === day); };
/** The shelf this holder signed for a day, if it was taken. */
export const shelfOn = (network: string, holder: Hex, day: number, kind?: ShelfKind): DayShelf | undefined => {
  const n = nets.get(network);
  if (kind === 'free') return freeOn(n, holder, day)?.shelf;
  const filler = kind && n?.filler.get(holder);
  return kind ? [filler?.shelf, filler?.before].find(s => s?.day === day) : n && runOn(n, holder, day)?.days.get(day)?.shelf;
};
/** The shelves of free files signed for a day. */
export const freeShelvesOn = (network: string, day: number): Array<[Hex, FreeDay]> => [...nets.get(network)?.free.keys() ?? []].flatMap((h): Array<[Hex, FreeDay]> => { const s = freeOn(nets.get(network), h, day); return s ? [[h, s]] : []; });
/** The shelves of filler signed for a day. */
export const fillerShelvesOn = (network: string, day: number): Array<[Hex, DayShelf]> => [...nets.get(network)?.filler.keys() ?? []].flatMap((h): Array<[Hex, DayShelf]> => { const s = shelfOn(network, h, day, 'filler'); return s ? [[h, s]] : []; });
function noteOfFiller(network: string, holder: Hex, what: Partial<FillerShelf>): void {
  const n = nets.get(network), f = n?.filler.get(holder);
  if (!n || !f) return;
  const now = { ...f, ...what };
  n.filler.set(holder, now);
  put(network, 'filler', holder, now);
}
/** It passed the check of that day, once the day is counted. */
export function noteFiller(network: string, holder: Hex, day: number): void {
  const s = shelfOn(network, holder, day, 'filler');
  if (s) noteOfFiller(network, holder, { shown: { day, bytes: s.root.bytes } });
}
export const isLieKnown = (network: string, holder: Hex, day: number): boolean => nets.get(network)?.filler.get(holder)?.lied === day;
export const noteFillerLie = (network: string, holder: Hex, day: number): void => noteOfFiller(network, holder, { lied: day });
/**
 * What each person showed of empty space for a day (gives.ts), and who was shown to lie about it in the last {@link LIED_DAYS}. Each day for itself, or one disk would do for two people in turn:
 * that a device may not be there at the moment drawn is in the days that may be short (content/gives.ts). A lie stays its person's after the device is cut off.
 */
export function emptyShown(network: string, a: Pick<Archive, 'personOf' | 'humanOf'>, day: number): { shown: Map<Hex, number>; lied: Set<Hex> } {
  const shown = new Map<Hex, number>(), lied = new Set<Hex>();
  for (const [holder, f] of nets.get(network)?.filler ?? []) {
    const isLie = f.lied !== undefined && f.lied > day - LIED_DAYS, person = isLie ? a.humanOf(holder) : a.personOf(holder);
    if (!person) continue;
    if (isLie) lied.add(person);
    else if (f.shown?.day === day) shown.set(person, (shown.get(person) ?? 0) + f.shown.bytes);
  }
  return { shown, lied };
}

/** Once its day is counted. */
export function noteFree(network: string, holder: Hex, day: number, passed: boolean): void {
  const n = nets.get(network), f = n?.free.get(holder), on = freeOn(n, holder, day);
  if (!n || !f || !on) return;
  on.passed = passed;
  if (passed) { f.shown = { day, of: on.of }; n.proven = undefined; }
  put(network, 'free', holder, f);
}

// ── The day's statement, the month, the close ────────────────────────────────

export interface Closing extends Archive {
  me: { pub: Hex; priv: Hex };
  referees: readonly Hex[];
  /** Did the drawn people, or this relay below 20 people, pass this holder over this shelf that day? */
  passed: (day: number, holder: Hex, root: Hex) => boolean;
  /** Did it answer wrong? */
  failed: (day: number, holder: Hex) => boolean;
  /** Was this device heard for most of that day? */
  there: (day: number, holder: Hex) => boolean;
  /** Every storer with a lock, and what it pays for the day. */
  storers: (day: number) => Storer[];
  /** Of these people, who has only the small free part (gives.ts)? */
  small: (day: number, people: Iterable<Hex>) => Hex[];
  /** Every other relay's answer to this path. */
  ask: (path: string) => Promise<unknown[]>;
  now?: number;
}

const busy = new Set<string>();
/**
 * Who passed on the day that is over, for {@link shownIn}: from this relay's own checks, before it hears from any other. A relay that keeps silent stops every statement,
 * and would else have every honest holder doubted after two weeks.
 */
function notePassed(network: string, n: Net, t: Closing, now: number, today: number): void {
  const day = today - 1;
  if (n.noted === day || !mayCloseYesterday(network, now)) return;
  n.noted = day;
  for (const holder of n.shelves.keys()) {
    const r = runOn(n, holder, day);
    if (!r || (r.passed ?? -1) >= day || !t.passed(day, holder, r.days.get(day)!.shelf.root.hash)) continue;
    r.passed = day;
    putRun(network, holder, r);
  }
  n.proven = undefined;
}

/** Every minute; each step once a day or a period. */
export async function dayPayTick(network: string, t: Closing): Promise<void> {
  if (busy.has(network) || !t.referees.includes(t.me.pub)) return;
  busy.add(network);
  try {
    if (failed) {
      if (busy.size > 1) return;   // the other network's step still has the old memory in hand
      await loadDayPay();
    }
    await step(network, t);
  } finally { busy.delete(network); }
}

const isFinal = (c: { sigs: Map<Hex, Hex> } | undefined, referees: readonly Hex[]): boolean => !!c && referees.every(r => c.sigs.has(r));

interface Answer { /** Statements from later days than this are there and not in the answer. */ upTo?: unknown; first?: unknown; statements?: unknown[]; closed?: Array<[number, Array<[Hex, Hex]>, Array<[Hex, string, string]>]> }

async function step(network: string, t: Closing): Promise<void> {
  const now = t.now ?? Date.now(), today = dayOf(now), period = payPeriodOf(today), n = netOf(network), { referees, me } = t;
  /** A wipe came while this waited: what is in hand is the old network's, and would be written into the new one. */
  const wiped = (): boolean => nets.get(network) !== n;
  if (n.first === undefined) { n.first = period; put(network, 'first', '-', period); }
  if (n.since === undefined) { n.since = now; put(network, 'since', '-', now); }
  notePassed(network, n, t, now, today);
  const open = (): number => { let p = Math.max(n.first!, period - GIVEN_UP_AFTER + 1); while (p < period && isFinal(n.closed.get(p), referees)) p++; return p; };

  // A disk that lost closed periods has them back from the others, or nobody with pay in one could write a checkpoint until it expires.
  if (n.backOn !== today) { n.back = undefined; n.backOn = today; }
  n.back ??= Math.max(n.first, period - COLLECT_PERIODS + 1);
  while (n.back < open() && isFinal(n.closed.get(n.back), referees)) n.back++;
  const back = Math.min(n.back, open());

  // What the others have, and of which days this asks.
  const asked = firstOpenDay(n, open());
  const answers = (await t.ask(`/day-pay?network=${network}&from=${asked}&closed=${back}`)).filter((x): x is Answer => !!x && typeof x === 'object');
  if (wiped()) return;
  let lower = false, got = Infinity;
  for (const x of answers) {
    // One of them has been at it for longer: its days need this relay's statement too.
    if (Number.isSafeInteger(x.first) && (x.first as number) < n.first && n.closed.size === 0 && n.first > period - COLLECT_PERIODS) { n.first = Math.max(x.first as number, period - COLLECT_PERIODS); lower = true; put(network, 'first', '-', n.first); }
    for (const raw of Array.isArray(x.statements) ? x.statements : []) takeStatement(n, network, raw, referees, today);
    for (const c of Array.isArray(x.closed) ? x.closed : []) { takeClosed(n, network, c, t, period); if (c?.[0] >= back && isFinal(n.closed.get(c[0]), referees)) got = Math.min(got, c[0]); }
  }
  // Those nobody closed are passed over; once the others have no more, that was all. Only what is final here moves it: anything may be told.
  if (lower) n.back = undefined;
  else if (answers.length >= referees.length - 1) n.back = got + 1;

  // This relay's own, one a day; only for days every other one has just shown what it has of: that may be a statement of this relay which its disk lost.
  if (answers.length >= referees.length - 1) {
    const last = Math.min(mayCloseYesterday(network, now) ? today - 1 : today - 2, ...answers.map(x => (Number.isSafeInteger(x.upTo) ? x.upTo as number : Infinity)));
    // Not of earlier ones, though a period of the others that this relay lost is open to it now: they are asked for the next time.
    for (let day = Math.max(open() * PERIOD_DAYS, asked); day <= last; day++) {
      if (n.statements.get(day)?.has(me.pub) || n.months.get(payPeriodOf(day))?.days.has(day)) continue;
      const holders = [...n.shelves.keys()].flatMap(holder => {
        const shelf = shelfOn(network, holder, day), person = shelf && t.personOf(holder);
        return shelf && person && t.passed(day, holder, shelf.root.hash) ? [{ holder, person, root: shelf.root.hash }] : [];
      });
      const full = fullOf(holders.map(({ holder, person }) => ({ person, kept: keptFor(n, holder, person, t), offered: t.offeredBy?.(holder) ?? 0 })));
      // The fee is for what may be listed: what was reserved only to pay for more than is free is nobody's, and its part would go back to the storer.
      const storers = t.storers(day).map(o => ({ ...o, reserved: Math.min(o.reserved, paidBytes(o.reserved) + freeOf(n, t, o.owner, o.person, today)) }));
      // Also who has had none for a while: whoever takes all lines away and comes back would else begin with the large part each time.
      const lately = [...n.small?.of ?? []].filter(([, s]) => s.seen > today - SMALL_KEPT_DAYS).map(([p]) => p);
      // Past MAX_STATED those with the highest keys are not named: long before that the referees need groups of accounts (day-pay.ts).
      const small = t.small(day, new Set([...personsIn(n, t, today).keys(), ...storers.map(o => o.person), ...lately])).sort().slice(0, MAX_STATED);
      const s = signStatement({ network, day, holders, storers, small, failed: [...n.shelves.keys()].filter(h => t.failed(day, h)), ...(full === undefined ? {} : { full }) }, me);
      noteMissed(network, n, day, new Set(holders.map(h => h.holder)), t);
      n.statements.set(day, (n.statements.get(day) ?? new Map<Hex, DayStatement>()).set(me.pub, s));
      putStatement(network, s);
      if (s.storers.length + holders.length > 0) console.log(`[Pay] ${network} ${day}: stated ${holders.length} holder(s) to pay and ${s.storers.length} storer(s)`);
    }
  }
  await saved();
  if (wiped()) return;
  for (const [d, m] of n.statements) if (m.has(me.pub)) n.shown.add(d);

  // Days all of them stated.
  for (const [day, m] of [...n.statements].sort((a, b) => a[0] - b[0])) {
    const p = payPeriodOf(day), month = n.months.get(p) ?? { sums: new Map() as Month, days: new Set<number>(), devices: new Map() as Devices };
    if (n.closed.has(p) || month.days.has(day) || !n.shown.has(day) || !referees.every(r => m.has(r))) continue;
    const all = referees.map(r => m.get(r)!);
    const here = await haveShelves(network, n, day, all, t);
    if (wiped()) return;
    if (!here) continue;
    // A day that cannot be added up must cost that day, at every referee alike: thrown from here it would stop every close after it.
    try { addDay(month.sums, all, (holder, root) => { const r = runOn(n, holder, day); return r?.days.get(day)?.shelf.root.hash === root ? r.lines : []; }, month.devices); } catch (e) { console.error(`[Pay] ${network} ${day}: pays nobody:`, e); }
    noteFull(network, n, day, agreedFull(all), today);
    noteSmall(network, n, day, agreedSmall(all), personsIn(n, t, today), today);
    const lacks = storersLacking(all, me.pub);
    if (lacks) console.log(`[Pay] ${network} ${day}: ${lacks}`);
    month.days.add(day);
    n.months.set(p, month);
    putMonth(network, p, month);
  }

  // Periods all days of which are in.
  for (const [p, m] of n.months) {
    if (p >= period || m.days.size < PERIOD_DAYS || n.closed.has(p)) continue;
    const { rows, burned } = closeMonth(m.sums, m.devices);
    const c = { rows, sigs: new Map([[me.pub, sign(closedPayload(network, p, rows), me.priv)]]) };
    n.closed.set(p, c);
    putClosed(network, p, c);
    console.log(`[Pay] ${network} period ${p} closed here: ${rows.size} row(s), ${burned} milli burned`);
  }
  sweep(network, n, t, period, today);
  await saved();
}

/** What the others' statements say of the chains this relay lacks: to know how much an outage leaves behind. Nothing rests on it. A fee that one of them states too is no sign of it. Undefined: they name nobody. */
function storersLacking(all: readonly DayStatement[], me: Hex): string | undefined {
  const here = new Map(all.find(s => s.referee === me)?.storers.map(o => [o.owner, o.fee])), theirs = new Map<Hex, Set<bigint>>();
  for (const s of all) if (s.referee !== me) for (const o of s.storers) theirs.set(o.owner, (theirs.get(o.owner) ?? new Set()).add(o.fee));
  if (theirs.size === 0) return undefined;
  const known = [...theirs].filter(([owner]) => here.has(owner)), other = known.filter(([owner, fees]) => !fees.has(here.get(owner)!));
  return `of ${theirs.size} storer(s) the other relays name, ${theirs.size - known.length} are not known here and ${other.length} have another fee`;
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
  putStatement(network, s);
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
    for (const [who, sig] of sigs) had.sigs.set(who, sig);
    if (sigs.size > 0) putClosed(network, p, had);
    if (sigs.size === 0 && !warned.has(`${network} ${p}`)) { warned.add(`${network} ${p}`); console.error(`[Pay] ${network} period ${p}: another referee closed it otherwise; nobody can collect it`); }
  } else if (t.referees.every(r => sigs.has(r))) { n.closed.set(p, { rows, sigs }); putClosed(network, p, { rows, sigs }); }   // its own signature is among them
}
const warned = new Set<string>();

/** Every shelf the statements agree on is here; one this disk lost is asked for, and proves itself. */
async function haveShelves(network: string, n: Net, day: number, all: readonly DayStatement[], t: Closing): Promise<boolean> {
  for (const h of agreedHolders(all)) {
    if (shelfOn(network, h.holder, day)?.root.hash === h.root) continue;
    const answers = await t.ask(`/shelf-day?network=${network}&day=${day}&holder=${h.holder}`);
    if (nets.get(network) !== n) return false;
    for (const raw of answers) {
      const x = raw as { post?: unknown; lines?: HeldLine[] } | null, post = parseShelfPost(x?.post, network, day);
      if (!post || post.shelf.holder !== h.holder || post.shelf.root.hash !== h.root || !Array.isArray(x?.lines) || !isShelfOf(post, x.lines)) continue;
      keepShelf(network, n, h.holder, day, { shelf: post.shelf, salt: post.salt }, x.lines);
      break;
    }
    if (shelfOn(network, h.holder, day)?.root.hash !== h.root) return false;
  }
  return true;
}

function sweep(network: string, n: Net, t: Closing, period: number, today: number): void {
  const over = (p: number): boolean => p <= period - GIVEN_UP_AFTER || isFinal(n.closed.get(p), t.referees);
  // Its statements stay until the others have closed the period too, for they may still need them.
  for (const [d, m] of n.statements) if (over(payPeriodOf(d))) { for (const r of m.keys()) put(network, 'statements', `${d} ${r}`, undefined); n.statements.delete(d); n.shown.delete(d); }
  for (const p of n.months.keys()) if (over(p)) { n.months.delete(p); put(network, 'months', p, undefined); }
  for (const [p, c] of n.closed) if (p < period - COLLECT_PERIODS || (p <= period - GIVEN_UP_AFTER && !isFinal(c, t.referees))) { n.closed.delete(p); put(network, 'closed', p, undefined); }
  for (const [holder, runs] of n.shelves) {
    // The last one stays for what is new on the next (noteGot), and one that passed lately for what its person was shown to keep (shownIn).
    const last = lastRun(n, holder)!, left = runs.filter(r => {
      const had = r.days.size;
      for (const d of r.days.keys()) if (over(payPeriodOf(d))) r.days.delete(d);
      const stays = r.days.size > 0 || (r === last && r.last >= today - PERIOD_DAYS) || (r.passed ?? -1) >= today - SHOWN_DAYS;
      if (!stays || r.days.size < had) putRun(network, holder, r, !stays);
      return stays;
    });
    if (left.length === 0) n.shelves.delete(holder); else if (left.length < runs.length) n.shelves.set(holder, left);
  }
  if (sweptOn.get(network) === today) return;
  sweptOn.set(network, today);
  for (const [who, i] of n.got) if (intakeAt(i, today * STORAGE_EPOCH_MS) === 0) { n.got.delete(who); put(network, 'got', who, undefined); }
  for (const [holder, f] of n.free) if (f.shelf.day < today - FREE_KEPT_DAYS) { n.free.delete(holder); put(network, 'free', holder, undefined); }
  for (const [holder, f] of n.filler) if (f.shelf.day < today - LIED_DAYS) { n.filler.delete(holder); put(network, 'filler', holder, undefined); }
  for (const [holder, m] of n.missed) if (!m.days.some(d => d > today - MISSED_OF_DAYS)) { n.missed.delete(holder); put(network, 'missed', holder, undefined); }
  const tooMuch = overOf(n, t, today);
  for (const [owner, m] of n.lines) {
    const free = t.reservedOf(owner) === 0;
    for (const [holder, versions] of m) {
      let ended = false;
      if ((tooMuch.has(`${owner} ${holder}`) || (free && dayOf(versions[0]!.number) < today - LINE_DAYS)) && versions[0]!.bytes > 0) { versions.unshift({ number: versions[0]!.number, filesRoot: '0'.repeat(64), bytes: 0 }); versions[1]!.gone = today; ended = true; }
      const left = versions.filter(v => v.gone === undefined || v.gone >= today - GONE_DAYS);
      const none = left.length === 1 && left[0]!.bytes === 0;
      if (none) m.delete(holder); else m.set(holder, left);
      if (none || ended || left.length < versions.length) putLine(network, owner, holder, none ? undefined : left);
    }
    if (m.size === 0) n.lines.delete(owner);
  }
  n.owners = ownersOf(n.lines);
  n.persons = undefined;
}
/**
 * The lines, as `owner holder part`, that go because a person lists more than it pays for and has free. Its account that uses least of what is free keeps its part first: one that stops paying
 * must not cost another its files. Within an account those of its later files go first (day-pay.ts `restOf`), of them the smallest that is enough, or else the newest. Somebody who has just
 * less free keeps all for SMALL_GRACE_DAYS: its app pays for the rest in that time.
 */
function overOf(n: Net, t: Pick<Closing, 'personOf' | 'reservedOf'>, today: number): Set<string> {
  const out = new Set<string>(), persons = personsIn(n, t, today), known = new Set([...persons.values()].flatMap(o => [...o]));
  // A revoked account has nobody to share with.
  for (const [person, owners] of [...persons, ...[...n.lines.keys()].filter(o => !known.has(o)).map((o): [Hex, Set<Hex>] => [o, new Set([o])])]) {
    const since = n.small?.of.get(person)?.since, free = since !== undefined && today - since > SMALL_GRACE_DAYS ? FREE_SMALL_BYTES : FREE_TIER_BYTES;
    const of = [...owners].map(owner => {
      const lines = [...n.lines.get(owner) ?? []].map(([key, [v]]) => ({ name: `${owner} ${key}`, rest: isRest(key), number: v!.number, bytes: v!.bytes })).filter(l => l.bytes > 0);
      return { owner, lines, more: lines.reduce((s, l) => s + l.bytes, 0) - paidBytes(t.reservedOf(owner)) };
    }).filter(o => o.more > 0).sort(byUse);
    let left = free;
    for (const { lines, more } of of) {
      let over = more - left;
      left = Math.max(0, left - more);
      for (const rest of [true, false]) {
        const some = lines.filter(l => l.rest === rest).sort((x, y) => y.number - x.number || (x.name < y.name ? -1 : 1));
        while (over > 0 && some.length > 0) {
          const enough = some.reduce((b, l, i) => (l.bytes >= over && (b < 0 || l.bytes < some[b]!.bytes) ? i : b), -1), [l] = some.splice(Math.max(0, enough), 1);
          out.add(l!.name);
          over -= l!.bytes;
        }
      }
    }
  }
  return out;
}
function ownersOf(lines: Net['lines']): Net['owners'] {
  const out: Net['owners'] = new Map();
  for (const [owner, m] of lines) for (const key of m.keys()) note(out, key.split(' ')[0]!, owner);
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
const limited = (req: IncomingMessage, res: ServerResponse, log = ipDayPayLog): boolean => {
  if (checkAndRecordIp(log, getClientIp(req), DAY_PAY_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) return false;
  send(res, 429, { error: `Rate limit: max ${DAY_PAY_IP_MAX} per IP per minute` });
  return true;
};

const REPLY: Partial<Record<LinesAnswer | ShelfAnswer, number>> = { stored: 200, known: 200, malformed: 400, 'not-now': 400 };
async function take(req: IncomingMessage, res: ServerResponse, accept: (network: string, body: unknown) => LinesAnswer | ShelfAnswer, most?: number): Promise<void> {
  if (limited(req, res)) return;
  let body: unknown;
  try { body = await readJsonBody(req, most); } catch (e) { send(res, 400, { error: (e as Error).message }); return; }
  const result = accept(networkHeader(req), body);
  // A holder counts on what it is told is stored.
  if (result === 'stored') try { await saved(); } catch { send(res, 503, { error: 'could not be kept' }); return; }
  send(res, REPLY[result] ?? 409, { result });
}
/** POST /lines and POST /shelf (x-network header). */
export const handleLines = (req: IncomingMessage, res: ServerResponse, archive: (network: string) => Archive): Promise<void> => take(req, res, (n, b) => acceptLines(n, b, archive(n)));
export const handleShelf = (req: IncomingMessage, res: ServerResponse, archive: (network: string) => Archive): Promise<void> => take(req, res, (n, b) => acceptShelf(n, b, archive(n)), 2 * MAX_JSON_BODY);   // MAX_SHELF_LINES

/** GET /my-pay?network=&pub=&ts=&sig=: a device's lines and its person's pay (`myPayPayload`), signed: a device counts referees, not addresses. */
export function handleMyPay(req: IncomingMessage, res: ServerResponse, archive: (network: string) => Archive, referees: (network: string) => readonly Hex[], me: { pub: Hex; priv: Hex }): void {
  if (limited(req, res, ipMyPayLog)) return;
  const q = new URL(req.url!, 'http://localhost').searchParams, network = networkParam(q), pub = q.get('pub') ?? '', ts = Number(q.get('ts')), sig = q.get('sig') ?? '';
  if (!/^0[23][0-9a-f]{64}$/.test(pub) || !/^[0-9a-f]{128}$/.test(sig) || !(Math.abs(Date.now() - ts) <= CLOCK_MS) || !verify(sig, myPayPayload(network, pub, ts), pub)) {
    send(res, 403, { error: 'the question must be signed by the device it is about, now' });
    return;
  }
  const a = archive(network), person = a.personOf(pub);
  const today = dayOf(Date.now()), n = netOf(network), lines = linesFor(network, pub, a), { since } = n;
  const from = person && !n.small?.of.has(person) ? a.lessFrom?.(person) : undefined;
  const mine = person ? { free: freeOf(n, a, pub, person, today), list: mayHave(n, a, pub, person, today), ...(from === undefined ? {} : { less: { from, free: freeOf(n, a, pub, person, today, FREE_SMALL_BYTES) } }), ...(n.full?.since === undefined ? {} : { may: mayHave(n, a, pub, person, today) }) } : {};
  const through = person && a.collected?.(person), freeDay = a.freeDay?.(pub, dayOf(Date.now()));
  const body = JSON.stringify({ ...lines, ...(q.get('held') === '0' ? { held: [] } : {}), ...(since === undefined ? {} : { since }), ...(freeDay === undefined ? {} : { freeDay }), ...mine, shelf: shelfOn(network, pub, dayOf(Date.now()))?.root.hash ?? null, ...(person ? { pay: { ...(through === undefined ? {} : { through }), ...payView(network, person, referees(network)) } } : {}) });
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
  const days = [...n.statements].filter(([d]) => d >= from).sort((a, b) => a[0] - b[0]), statements: unknown[] = [];
  let told = 0;
  for (let letters = 0; told < Math.min(days.length, SHOWN_AT_ONCE) && letters < SHOWN_LETTERS; told++) {
    const [d, m] = days[told]!, of = [...m.values()].filter(s => n.shown.has(d) || !ownKeys.has(s.referee)).map(statementToWire);
    letters += JSON.stringify(of).length;
    statements.push(...of);
  }
  send(res, 200, { first: n.first, ...(told < days.length ? { upTo: days[told - 1]![0] } : {}), statements, closed: [...n.closed].filter(([p]) => p >= closed).sort((a, b) => a[0] - b[0]).slice(0, 2).map(([p, c]) => [p, [...c.sigs], rowsToWire(c.rows)]) });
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

/** From this relay's own disk: signed or checked before it was written. Also after a write failed, for what is in memory then never was. */
export async function loadDayPay(): Promise<void> {
  closeDayPay();
  nets.clear(); sweptOn.clear();
  failed = false;
  const rows = function* <T>(table: Table): Generator<[Net, string[], T]> {
    for (const [key, value] of openDisk().entries(table)) { const [network, ...k] = key.split(' '); yield [netOf(network!), k, value as T]; }
  };
  for (const [n, , first] of rows<number>('first')) n.first = first;
  for (const [n, , since] of rows<number>('since')) n.since = since;
  for (const [n, [owner, holder, part], v] of rows<Version[]>('lines')) n.lines.set(owner!, (n.lines.get(owner!) ?? new Map<string, Version[]>()).set(`${holder} ${part}`, v));
  for (const [n, [holder, id], r] of rows<{ lines: HeldLine[]; days: Array<[number, { shelf: DayShelf; salt: string }]>; last: number; passed?: number }>('shelves')) {
    n.shelves.set(holder!, [...n.shelves.get(holder!) ?? [], { ...r, days: new Map(r.days), id: Number(id) }]);
  }
  for (const [n, [day], s] of rows<{ referee: Hex; storers: Array<{ fee: string }> }>('statements')) {
    if (!Array.isArray((s as unknown as DayStatement).small)) continue;   // of an older form, which nobody else would take
    const d = Number(day), is = { ...s, storers: s.storers.map(o => ({ ...o, fee: BigInt(o.fee) })) } as unknown as DayStatement;
    n.statements.set(d, (n.statements.get(d) ?? new Map<Hex, DayStatement>()).set(is.referee, is));
    n.shown.add(d);
  }
  for (const [n, [p], [days, sums, devices]] of rows<[number[], Array<[Hex, string, string, string]>, Array<[Hex, Hex, string, number]>?]>('months')) {
    n.months.set(Number(p), { days: new Set(days), sums: new Map(sums.map(([who, g, sp, b]) => [who, { gross: BigInt(g), spent: BigInt(sp), back: BigInt(b) }])),
      devices: new Map((devices ?? []).map(([d, person, e, failed]) => [d, { person, earned: BigInt(e), failed }])) });
  }
  for (const [n, [p], [closed, sigs]] of rows<[Array<[Hex, string, string]>, Array<[Hex, Hex]>]>('closed')) n.closed.set(Number(p), { rows: rowsFromWire(closed), sigs: new Map(sigs) });
  for (const [n, [person], i] of rows<Intake>('got')) n.got.set(person!, i);
  for (const [n, [holder], f] of rows<FreeShelf>('free')) n.free.set(holder!, f);
  for (const [n, [holder], f] of rows<FillerShelf>('filler')) n.filler.set(holder!, f);
  for (const [n, [holder], m] of rows<Missed>('missed')) n.missed.set(holder!, m);
  for (const [n, , f] of rows<NonNullable<Net['full']>>('full')) n.full = f;
  for (const [n, , [day, of]] of rows<[number, Array<[Hex, { since: number; seen: number }]>]>('small')) n.small = { day, of: new Map(of) };
  for (const n of nets.values()) n.owners = ownersOf(n.lines);
}
/** When the relay stops. */
export function closeDayPay(): void { try { disk?.close(); } finally { disk = undefined; written = Promise.resolve(); } }
/** Wipe, and tests. */
export function clearDayPay(network?: string): void {
  forgetNetwork(network, nets, warned, sweptOn);
  const prefix = network === undefined ? '' : `${network} `;
  try { openDisk().clear(TABLES, prefix); } catch {   // after a failed write, once more from the disk
    closeDayPay();
    openDisk().clear(TABLES, prefix);
    failed = network !== undefined;   // the other network's memory may be ahead of that disk: its next step reads it back
    return;
  }
  if (network === undefined) failed = false;
}
