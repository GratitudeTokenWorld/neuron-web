/**
 * What a passed day pays, from the owners' lines to the rows of a closed period (docs/research/2026-12-29/check-to-payment.md §2, §5).
 *
 *   lines      an owner to the referees: who keeps what of mine. Never on the chain: they change with every copy that moves.
 *   shelf      a holder to the referees, once a day: the lines it is checked over. A referee makes the root again from its own lines.
 *   statement  a referee to the others, once a day: whom it would pay, and what each storer's lock pays for the day.
 *   rows       what the days of a period come to for each person; signed by every referee, collected by a checkpoint.
 *
 * Paid is what ALL statements name alike, so a difference between two archives costs the account that caused it and nobody else.
 */

import { hashHex, utf8ToBytes, type Hex } from '../core/hash.js';
import { sign, verify } from '../core/keys.js';
import { closeRow, COLLECT_PERIODS, FAILED_DAYS, PERIOD_DAYS, splitDay, type Row, type Share } from './escrow.js';
import { parseDayShelf, type DayShelf } from './day-check.js';
import { STORAGE_EPOCH_MS } from './provider-ledger.js';
import { shelfRootOf, type ShelfLine } from './shelf-root.js';

const KEY = /^0[23][0-9a-f]{64}$/, HASH = /^[0-9a-f]{64}$/, SIG = /^[0-9a-f]{128}$/, SALT = /^[0-9a-f]{32}$/, AMOUNT = /^(0|[1-9]\d{0,30})$/;
const isKey = (x: unknown): x is Hex => typeof x === 'string' && KEY.test(x);
const isHash = (x: unknown): x is Hex => typeof x === 'string' && HASH.test(x);
const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const signed = (sig: unknown, payload: string, by: Hex): sig is Hex => typeof sig === 'string' && SIG.test(sig) && verify(sig, payload, by);
const rising = <T>(xs: readonly T[], by: (x: T) => string): boolean => xs.every((x, i) => i === 0 || by(xs[i - 1]!) < by(x));

// ── Lines ────────────────────────────────────────────────────────────────────

/** Holders in one message; an owner of more sends several. ASSUMED. */
export const MAX_LINES = 200;
/** On one line. A sum of what an owner may list stays an exact number (escrow.ts `paysFor`). */
const MAX_LINE_BYTES = 2 ** 49;
/** Every owner has its files on lines, the free gigabyte too, and signs an old line anew: one whose number is older than LINE_DAYS ends when its lock pays nothing, for nobody else would ever remove it. */
export const LINE_AGAIN_DAYS = 180, LINE_DAYS = 400;
/** `bytes` 0: it keeps nothing for me any more. */
export interface Line { holder: Hex; filesRoot: Hex; bytes: number }
/**
 * `part`: which of the owner's devices placed the files (`partOf`): each knows only who holds what it placed itself, so each signs for that.
 * `number`: the owner's clock. The newest line of an owner, part and holder counts; it orders nothing of anybody else.
 */
export interface LinesPost { network: string; owner: Hex; part: string; number: number; lines: Line[]; sig: Hex }
const PART = /^[0-9a-f]{8}r?$/;
export const isPart = (x: unknown): x is string => typeof x === 'string' && PART.test(x);
/**
 * The files of a device past the first FREE_SMALL_BYTES (gives.ts) are on lines of their own: when a person has less free, or stops paying, only the owner could say which files go,
 * and it may be away. The relays end these first (relay/day-pay.ts).
 */
export const restOf = (part: string): string => `${part}r`;
export const isRest = (part: string): boolean => part.endsWith('r');
export const partOf = (owner: Hex, deviceId: string): string => hashHex(utf8ToBytes(`line-part-v1|${owner}|${deviceId}`)).slice(0, 8);

const linesPayload = (p: Omit<LinesPost, 'sig'>): string =>
  `lines-v1|${p.network}|${p.owner}|${p.part}|${p.number}|${p.lines.map(l => `${l.holder},${l.filesRoot},${l.bytes}`).join('|')}`;

export function signLines(p: Omit<LinesPost, 'sig'>, signer: (payload: string) => Hex): LinesPost {
  const post = { ...p, lines: [...p.lines].sort((a, b) => (a.holder < b.holder ? -1 : 1)) };
  return { ...post, sig: signer(linesPayload(post)) };
}

export function parseLines(raw: unknown, network: string): LinesPost | null {
  const p = raw as LinesPost | null;
  if (!p || p.network !== network || !isKey(p.owner) || !isPart(p.part) || !isCount(p.number) || !Array.isArray(p.lines) || p.lines.length === 0 || p.lines.length > MAX_LINES) return null;
  if (!p.lines.every(l => l && isKey(l.holder) && isHash(l.filesRoot) && isCount(l.bytes) && l.bytes <= MAX_LINE_BYTES) || !rising(p.lines, l => l.holder)) return null;
  const post = { network, owner: p.owner, part: p.part, number: p.number, lines: p.lines.map(({ holder, filesRoot, bytes }) => ({ holder, filesRoot, bytes })) };
  return signed(p.sig, linesPayload(post), p.owner) ? { ...post, sig: p.sig } : null;
}

// ── The day's shelf ──────────────────────────────────────────────────────────

/** A line as it stands on a shelf; `person`: the human behind the owner. `free`: its owner's lock pays nothing today, so it is not on the shelf that is paid. */
export interface HeldLine { owner: Hex; part: string; person: Hex; number: number; filesRoot: Hex; bytes: number; free?: true }

/** What a checker sees in place of an owner or a person: a name that changes each day. */
export const onShelf = (salt: string, x: string): Hex => hashHex(utf8ToBytes(`on-shelf-v1|${salt}|${x}`));

export const lineOnShelf = (network: string, holder: Hex, salt: string, l: Pick<HeldLine, 'owner' | 'part' | 'number'>): { owner: Hex; commit: Hex } =>
  ({ owner: onShelf(salt, `${l.owner}.${l.part}`), commit: onShelf(salt, `${network}|${l.owner}|${l.part}|${holder}|${l.number}`) });

/** The lines in the form the shelf's tree is made of, so owner and referee come to one root. */
export function shelfLines(network: string, holder: Hex, salt: string, lines: readonly HeldLine[]): ShelfLine[] {
  return lines.map(l => ({
    person: onShelf(salt, l.person), filesRoot: l.filesRoot, bytes: l.bytes, ...lineOnShelf(network, holder, salt, l),
  })).sort((a, b) => (`${a.person}.${a.owner}` < `${b.person}.${b.owner}` ? -1 : 1));
}

/** Lines on one shelf, some 100 bytes each in the request that brings it (relay/day-pay.ts); a holder of more leaves the smallest off. Two of a device of an owner ({@link restOf}). */
export const MAX_SHELF_LINES = 1_200;
export interface ShelfPost { shelf: DayShelf; salt: string; lines: Array<[owner: Hex, part: string, number: number]> }

/** `holder` is taken from the post: its signature is under the root. */
export function parseShelfPost(raw: unknown, network: string, day: number): ShelfPost | null {
  const p = raw as ShelfPost | null;
  if (!p || typeof p.salt !== 'string' || !SALT.test(p.salt) || !Array.isArray(p.lines) || (p.lines.length === 0) !== (p.shelf?.kind === 'filler') || p.lines.length > MAX_SHELF_LINES) return null;
  if (!p.lines.every(l => Array.isArray(l) && l.length === 3 && isKey(l[0]) && isPart(l[1]) && isCount(l[2])) || !rising(p.lines, l => `${l[0]}.${l[1]}`)) return null;
  if (!isKey(p.shelf?.holder)) return null;
  const shelf = parseDayShelf(p.shelf, network, day, p.shelf.holder);
  return shelf && { shelf, salt: p.salt, lines: p.lines.map(([o, part, n]) => [o, part, n]) };
}

/** Is the signed root the one of these lines? */
export function isShelfOf(post: ShelfPost, lines: readonly HeldLine[]): boolean {
  const { shelf } = post;
  let root;
  try { root = shelfRootOf(shelfLines(shelf.network, shelf.holder, post.salt, lines)); } catch { return false; }
  return root.hash === shelf.root.hash && root.people === shelf.root.people && root.bytes === shelf.root.bytes;
}

/** A device asks a relay for its lines and its person's pay; signed, for who stores for whom is told to nobody else. */
export const myPayPayload = (network: string, pub: Hex, ts: number): string => `my-pay-v1|${network}|${pub}|${ts}`;
/** What the referee signs under its answer: to that question, and these bytes. */
export const myPayAnswerPayload = (askSig: string, bodyHash: Hex): string => `my-pay-answer-v1|${askSig}|${bodyHash}`;

const isLine = (l: { part: string; number: number; filesRoot: Hex; bytes: number } | null): boolean => !!l && isPart(l.part) && isCount(l.number) && isHash(l.filesRoot) && isCount(l.bytes);
/** `pay`: `through`, the last period the person's main chain has collected; what can be collected, by period (earned, back), and the periods under way (days so far, earned before the burn, paid to others, back). */
export interface MyPay {
  /** `stands`: the most any version of the line that still counts was over; that much of what the owner may list is taken. */
  held: HeldLine[]; given: Array<{ holder: Hex; part: string; number: number; filesRoot: Hex; bytes: number; stands: number }>;
  /** Since when, on its clock, this relay has kept lines without losing them: before that one may be missing for no fault of its owner's. */
  since?: number;
  /** Is today the day of its free files (checker-draw.ts → isFreeDay)? Absent: the day has no number yet. */
  freeDay?: boolean;
  /** Only while the relays take no more: how many bytes of this account may be listed. */
  may?: number;
  /** Bytes of this account that are listed without pay: what its person has free (gives.ts), less what the person's other accounts use of it. */
  free?: number;
  /** Bytes of this account that may be on lines, pay and all, those given up in the last days included. What is on them may stay; a message with a line that grows past it is refused whole. */
  list?: number;
  /** From which day on less is free, and how much, when its person does not give space enough, or does not show it (gives.ts). */
  less?: { from: number; free: number };
  pay?: { through?: number; closed: Array<[period: number, earned: string, back: string]>; open: Array<[period: number, days: number, gross: string, spent: string, back: string]> };
}
/** What a relay answered, or undefined for what is no answer. */
export function parseMyPay(raw: unknown): MyPay | undefined {
  const r = raw as MyPay | null | undefined;
  if (!r || !Array.isArray(r.held) || !Array.isArray(r.given)) return undefined;
  if (!r.held.every(l => isLine(l) && isKey(l.owner) && isKey(l.person)) || !r.given.every(l => isLine(l) && isKey(l.holder) && isCount(l.stands))) return undefined;
  const row = (x: unknown, counts: number, amounts: number): boolean => Array.isArray(x) && x.length === counts + amounts && x.slice(0, counts).every(isCount) && x.slice(counts).every(a => typeof a === 'string' && AMOUNT.test(a));
  const pay = r.pay && (r.pay.through === undefined || r.pay.through === -1 || isCount(r.pay.through)) && Array.isArray(r.pay.closed) && Array.isArray(r.pay.open) && r.pay.closed.every(x => row(x, 1, 2)) && r.pay.open.every(x => row(x, 2, 3)) ? r.pay : undefined;
  return { held: r.held, given: r.given, ...(isCount(r.since) ? { since: r.since } : {}), ...(isCount(r.may) ? { may: r.may } : {}), ...(isCount(r.free) ? { free: r.free } : {}), ...(isCount(r.list) ? { list: r.list } : {}), ...(isCount(r.less?.from) && isCount(r.less.free) ? { less: { from: r.less.from, free: r.less.free } } : {}), ...(typeof r.freeDay === 'boolean' ? { freeDay: r.freeDay } : {}), ...(pay ? { pay } : {}) };
}

/** What the next checkpoint of the person's main chain collects, and the oldest period in it. */
export interface ReadyPay { amount: bigint; oldest: number }
/** As all these referees have it, for a chain that has collected `through`; undefined: nothing. None past a period still under way (escrow.ts `collectable`). */
export function readyPay(answers: readonly MyPay[], through: number, period: number): ReadyPay | undefined {
  let least: ReadyPay | undefined;
  for (const { pay } of answers) {
    const until = Math.min(period, ...(pay?.open ?? []).map(([p]) => p));
    const rows = (pay?.closed ?? []).filter(([p]) => p > through && p >= period - COLLECT_PERIODS && p < until);
    const amount = rows.reduce((n, [, earned, back]) => n + BigInt(earned) + BigInt(back), 0n);
    if (amount === 0n) return undefined;
    if (!least || amount < least.amount) least = { amount, oldest: Math.min(...rows.map(([p]) => p)) };
  }
  return least;
}
/** Until when a period's pay can be collected: the start of the day after. */
export const collectUntil = (period: number): number => (period + COLLECT_PERIODS + 1) * PERIOD_DAYS * STORAGE_EPOCH_MS;
/** What the periods not closed yet would come to if they ended now, and the days counted of `period`, the one under way. The least of the answers. */
export function paySoFar(answers: readonly MyPay[], period: number): { days: number; amount: bigint } | undefined {
  const all = answers.map(({ pay }) => ({
    days: pay?.open.find(([p]) => p === period)?.[1] ?? 0,
    amount: (pay?.open ?? []).reduce((n, [, , gross, spent, back]) => { const { row } = closeRow(BigInt(gross), BigInt(spent), BigInt(back)); return n + row.earned + row.back; }, 0n),
  }));
  return all.length === 0 ? undefined : all.reduce((a, b) => (b.amount < a.amount || (b.amount === a.amount && b.days < a.days) ? b : a));
}

// ── A referee's statement about a day ────────────────────────────────────────

/** Holders or storers in one statement. ASSUMED, as for the attendance lists: past it the referees need groups of accounts. */
export const MAX_STATED = 20_000;
export interface PaidHolder { holder: Hex; person: Hex; root: Hex }
/** `fee`: what the lock pays for the day (escrow.ts `closedOn`), of `reserved` bytes. */
export interface Storer { owner: Hex; person: Hex; fee: bigint; reserved: number }
/**
 * `failed`: holders that answered wrong over what they signed for. `full`: how full the network is ({@link fullOf}); absent when too few people keep files to say.
 * `small`: people with files here who do not give space enough for the free gigabyte, as this referee counted (gives.ts).
 */
export interface DayStatement { network: string; day: number; referee: Hex; holders: PaidHolder[]; storers: Storer[]; failed: Hex[]; small: Hex[]; full?: number; sig: Hex }

/** Below this many people who keep files nobody can say how full the network is: one of them would be the middle. As for the checks (checker-draw.ts). */
export const FULL_FROM_PEOPLE = 20;
/** Of what a person keeps, how much counts: more, and made-up files that need no disk would buy a voice (sim/network-fill.ts). */
const COUNTED_BYTES = 30 * 1024 ** 3;
/** What a device that passed was shown to keep for others, and what its chain offers. */
export interface KeptBy { person: Hex; kept: number; offered: number }
/**
 * How full the person in the middle is, in hundredths, each counting by what they were SHOWN to keep, 30 GB at most. Not kept over offered in all: an offer is
 * only a word, and one liar in twenty would hide any shortage.
 */
export function fullOf(devices: readonly KeptBy[]): number | undefined {
  const of = new Map<Hex, { kept: number; offered: number }>();
  for (const { person, kept, offered } of devices) {
    if (!(kept > 0) || !(offered > 0) || !Number.isFinite(kept + offered)) continue;
    const p = of.get(person) ?? { kept: 0, offered: 0 };
    of.set(person, { kept: p.kept + kept, offered: p.offered + offered });
  }
  if (of.size < FULL_FROM_PEOPLE) return undefined;
  const all = [...of.values()].map(p => ({ full: Math.min(100, Math.floor((100 * p.kept) / p.offered)), weight: Math.min(COUNTED_BYTES, p.kept) })).sort((a, b) => a.full - b.full);
  let left = all.reduce((n, p) => n + p.weight, 0) / 2;
  for (const p of all) if ((left -= p.weight) <= 0) return p.full;
  return all[all.length - 1]!.full;
}
/** The least that ALL referees state: one alone can hide a shortage, never pretend one. Undefined if one cannot say. */
export const agreedFull = (statements: readonly DayStatement[]): number | undefined =>
  statements.length > 0 && statements.every(s => s.full !== undefined) ? Math.min(...statements.map(s => s.full!)) : undefined;
/** Those ALL referees name: no one relay takes the free gigabyte from anybody. */
export const agreedSmall = (statements: readonly DayStatement[]): Hex[] => {
  const [first, ...rest] = statements.map(s => new Set(s.small));
  return [...first ?? []].filter(p => rest.every(s => s.has(p)));
};

const statementHash = (s: Omit<DayStatement, 'sig'>): Hex => hashHex(utf8ToBytes(`day-pay-v4|${s.network}|${s.day}|${s.referee}`
  + `|${s.holders.map(h => `${h.holder},${h.person},${h.root}`).join(';')}|${s.storers.map(o => `${o.owner},${o.person},${o.fee},${o.reserved}`).join(';')}|${s.failed.join(';')}|${s.small.join(';')}|${s.full ?? '-'}`));

export function signStatement(s: Omit<DayStatement, 'sig' | 'referee'>, referee: { pub: Hex; priv: Hex }): DayStatement {
  const out = {
    network: s.network, day: s.day, referee: referee.pub,
    holders: [...s.holders].sort((a, b) => (a.holder < b.holder ? -1 : 1)), storers: [...s.storers].sort((a, b) => (a.owner < b.owner ? -1 : 1)), failed: [...s.failed].sort(), small: [...s.small].sort(),
    ...(s.full !== undefined ? { full: s.full } : {}),
  };
  return { ...out, sig: sign(statementHash(out), referee.priv) };
}

/** JSON has no big numbers. */
export const statementToWire = (s: DayStatement): unknown => ({ ...s, storers: s.storers.map(o => ({ ...o, fee: String(o.fee) })) });

export function parseStatement(raw: unknown, network: string, referees: readonly Hex[]): DayStatement | null {
  const s = raw as (Omit<DayStatement, 'storers'> & { storers: Array<Omit<Storer, 'fee'> & { fee: string }> }) | null;
  if (!s || s.network !== network || !isCount(s.day) || !referees.includes(s.referee) || !Array.isArray(s.holders) || !Array.isArray(s.storers) || !Array.isArray(s.failed) || !Array.isArray(s.small)) return null;
  if (s.holders.length > MAX_STATED || s.storers.length > MAX_STATED || s.failed.length > MAX_STATED || (s.full !== undefined && !(isCount(s.full) && s.full <= 100)) || !s.failed.every(isKey) || !rising(s.failed, h => h)) return null;
  if (s.small.length > MAX_STATED || !s.small.every(isKey) || !rising(s.small, p => p)) return null;
  if (!s.holders.every(h => h && isKey(h.holder) && isKey(h.person) && isHash(h.root)) || !rising(s.holders, h => h.holder)) return null;
  if (!s.storers.every(o => o && isKey(o.owner) && isKey(o.person) && typeof o.fee === 'string' && AMOUNT.test(o.fee) && isCount(o.reserved)) || !rising(s.storers, o => o.owner)) return null;
  const out = {
    network, day: s.day, referee: s.referee, holders: s.holders.map(({ holder, person, root }) => ({ holder, person, root })),
    storers: s.storers.map(({ owner, person, fee, reserved }) => ({ owner, person, fee: BigInt(fee), reserved })), failed: [...s.failed], small: [...s.small], ...(s.full !== undefined ? { full: s.full } : {}),
  };
  return signed(s.sig, statementHash(out), s.referee) ? { ...out, sig: s.sig } : null;
}

// ── What it comes to ─────────────────────────────────────────────────────────

/** The holders every statement names, with the same person and the same shelf. */
export function agreedHolders(statements: readonly DayStatement[]): PaidHolder[] {
  const [first, ...rest] = statements.map(s => new Map(s.holders.map(h => [h.holder, h])));
  return [...first?.values() ?? []].filter(h => rest.every(m => { const o = m.get(h.holder); return o?.person === h.person && o.root === h.root; }));
}

/** The storers every statement names: the least fee, over the most bytes. One that is missing in a statement has shown its chain to only some of them. */
export function agreedStorers(statements: readonly DayStatement[]): Storer[] {
  const [first, ...rest] = statements.map(s => new Map(s.storers.map(o => [o.owner, o])));
  const out: Storer[] = [];
  for (const o of first?.values() ?? []) {
    const all = [o, ...rest.map(m => m.get(o.owner))];
    if (!all.every((x): x is Storer => x?.person === o.person)) continue;
    out.push({ ...o, fee: all.reduce((m, x) => (x.fee < m ? x.fee : m), o.fee), reserved: Math.max(...all.map(x => x.reserved)) });
  }
  return out;
}

/** A person's period so far, before the burn. */
export interface Sum { gross: bigint; spent: bigint; back: bigint }
export type Month = Map<Hex, Sum>;
/** What each device brought its person so far, and the days it failed. */
export type Devices = Map<Hex, { person: Hex; earned: bigint; failed: number }>;

/**
 * Adds a day to its period. `linesOf`: the lines of a shelf all referees took, by its root. Every storer's fee is handed out or goes back, to the milli. A line
 * for the owner's own person earns nothing, and what an owner without a lock lists does not either. All or nothing: a throw leaves the month as it was.
 */
export function addDay(month: Month, statements: readonly DayStatement[], linesOf: (holder: Hex, root: Hex) => ReadonlyArray<{ owner: Hex; bytes: number }>, devices: Devices = new Map()): void {
  const sum = (person: Hex): Sum => { let s = month.get(person); if (!s) month.set(person, s = { gross: 0n, spent: 0n, back: 0n }); return s; };
  const storers = new Map(agreedStorers(statements).map(o => [o.owner, o])), shares = new Map<Hex, Share[]>(), personOf = new Map<Hex, Hex>();
  for (const h of agreedHolders(statements)) {
    personOf.set(h.holder, h.person);
    for (const { owner, bytes } of linesOf(h.holder, h.root)) {
      const o = storers.get(owner);
      if (!o || o.person === h.person) continue;
      const l = shares.get(owner);
      if (l) l.push({ holder: h.holder, bytes }); else shares.set(owner, [{ holder: h.holder, bytes }]);
    }
  }
  const splits = [...storers.values()].filter(o => o.fee > 0n).map(o => {
    const lines = shares.get(o.owner) ?? [], listed = lines.reduce((n, l) => n + BigInt(l.bytes), 0n);
    // More than what is reserved only while the owner has just reserved less: then all of them share.
    return { o, ...splitDay(o.fee, listed > BigInt(o.reserved) ? listed : BigInt(o.reserved), lines) };
  });
  for (const { o, earned, back } of splits) {
    for (const [holder, n] of earned) {
      const person = personOf.get(holder)!, d = devices.get(holder);
      sum(person).gross += n;
      if (d) { d.earned += n; d.person = person; } else devices.set(holder, { person, earned: n, failed: 0 });
    }
    const s = sum(o.person);
    s.back += back;
    s.spent += o.fee - back;
  }
  // One that failed on some of the days earned on others, before or after.
  const [first, ...rest] = statements;
  for (const h of first?.failed ?? []) {
    if (personOf.has(h) || !rest.every(s => s.failed.includes(h))) continue;
    const d = devices.get(h);
    if (d) d.failed++; else devices.set(h, { person: '', earned: 0n, failed: 1 });
  }
}

export type Rows = Map<Hex, Row>;
/** A period whose days are all in. People it comes to nothing for have no row. */
export function closeMonth(month: Month, devices: Devices = new Map()): { rows: Rows; burned: bigint } {
  const rows: Rows = new Map(), lost = new Map<Hex, bigint>();
  let burned = 0n;
  // Burned, not given back: a storer must gain nothing by a holder's failure.
  for (const d of devices.values()) if (d.failed >= FAILED_DAYS && d.earned > 0n) { lost.set(d.person, (lost.get(d.person) ?? 0n) + d.earned); burned += d.earned; }
  for (const [person, s] of [...month].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const less = lost.get(person) ?? 0n, c = closeRow(s.gross > less ? s.gross - less : 0n, s.spent, s.back);
    burned += c.burned;
    if (c.row.earned > 0n || c.row.back > 0n) rows.set(person, c.row);
  }
  return { rows, burned };
}

/** What each referee signs about a closed period; `rows` in the order of {@link closeMonth}. */
export const closedPayload = (network: string, period: number, rows: Rows): string =>
  `pay-closed-v1|${network}|${period}|${hashHex(utf8ToBytes([...rows].map(([p, r]) => `${p},${r.earned},${r.back}`).join('|')))}`;
