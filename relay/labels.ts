/**
 * Labels (rules: engine/core/label.ts; D37), as a relay keeps them. It takes what people sign about an account or a public file, gets from the other relays what they were told,
 * counts each person once a day, and gives out numbers. Who said what it tells only that person, and the other relays.
 *
 * What removes a label: 180 days; its signer's device taken off; the newest {@link MAX_LIVE} of a person; and when full, whoever has most ({@link MAX_LABELS}).
 */
import { randomBytes } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import type { Hex } from '../src/engine/core/hash.js';
import { sign, verify, type KeyPair } from '../src/engine/core/keys.js';
import { AHEAD_DAYS, ASK_MAX, endsAt, isFile, isSubject, LABEL_DAYS, LABELS, labelsPayload, laterLabel, LATELY_DAYS, MAX_LIVE, MAX_NEW_A_DAY, minePayload, readLabel, rounded, type Count, type Label, type LabelsAnswer, type SignedLabel, type Subject } from '../src/engine/core/label.js';
import { DAY_MS, dayOf } from '../src/engine/core/vote.js';
import { trimFairest } from '../src/engine/net/bounded-store.js';
import { LABELS_FILE } from './config.js';
import { networkParam, readJsonBody } from './http-util.js';
import { forgetNetwork } from './network-keys.js';
import { durableSaver, readStored } from './persist.js';
import { checkAndRecordIp, getClientIp, ipLabelLog, ipLabelsLog, LABEL_IP_MAX, LABELS_IP_MAX, PRESENCE_IP_WINDOW_MS } from './rate-limit.js';

/** Of one network. ASSUMED: what one file, written anew each minute, can hold. */
export const MAX_LABELS = 200_000;
const HEADROOM = 2_000;
/** The day's count waits so long for what the others took just before midnight. And how often they are asked. */
const AFTER_MS = DAY_MS / 288, ASK_EVERY_MS = DAY_MS / 144;
/** Entries of one answer between relays: under the 4 MB that are read of it (backfill.ts). */
const PAGE = 5_000, MAX_PAGES = Math.ceil(MAX_LABELS / PAGE) + 1, RELAY_MS = 60_000, CHUNK = 20, CLOCK_MS = 5 * 60_000;

/** `subject`: with an account's device turned into the account. `since`: the day it was first said, by a relay's clock: its maker could date it back to look less like a crowd. */
interface Row { l: SignedLabel; person: Hex; subject: Subject; since: number; seq: number }

/** In the order they came or changed, also by person. */
class Rows extends Map<string, Row> {
  private readonly byPerson = new Map<Hex, Map<string, Row>>();
  override set(key: string, r: Row): this {
    this.delete(key);
    super.set(key, r);
    this.byPerson.set(r.person, (this.byPerson.get(r.person) ?? new Map<string, Row>()).set(key, r));
    return this;
  }
  override delete(key: string): boolean {
    const r = this.get(key), own = r && this.byPerson.get(r.person);
    if (!own) return false;
    own.delete(key);
    if (own.size === 0) this.byPerson.delete(r.person);
    return super.delete(key);
  }
  of(person: Hex): Array<[string, Row]> { return [...this.byPerson.get(person) ?? []]; }
}

interface Net {
  rows: Rows;
  seq: number;
  counted?: { day: number; of: Map<Subject, Count[]> };
  /** New labels today, by person. */
  fresh: { day: number; n: Map<Hex, number> };
  /** How far each other relay was read. In memory: after a start, and each day, they are read from the beginning. */
  read: Map<number, { epoch: string; after: number }>;
  askedAt: number;
}
const nets = new Map<string, Net>(), busy = new Set<string>();
const netOf = (network: string): Net => {
  let n = nets.get(network);
  if (!n) nets.set(network, n = { rows: new Rows(), seq: 0, fresh: { day: 0, n: new Map() }, read: new Map(), askedAt: 0 });
  return n;
};
/** The numbers of the rows mean something until the next start or wipe only. */
let epoch = randomBytes(8).toString('hex');
const saver = durableSaver(LABELS_FILE, () => JSON.stringify([...nets].map(([k, n]) => [k, {
  rows: [...n.rows.values()].map(({ l, person, subject, since }) => [l, person, subject, since]), fresh: { day: n.fresh.day, n: [...n.fresh.n] },
  ...(n.counted ? { counted: { day: n.counted.day, of: [...n.counted.of] } } : {}),
}])));

export interface LabelDeps {
  me: KeyPair;
  referees: readonly Hex[];
  /** Whose device it is: the account itself, or its main. Undefined: nobody's known here, or a device that was taken off. */
  personOf: (device: Hex) => Hex | undefined;
  /** Has this account an attested open of its own? */
  isPerson: (account: Hex) => boolean;
  /** Is there a live record of this file whose owner says that it is public? A record alone does not: those of private files are here too. */
  isPublic: (cid: string) => boolean;
  /** The people who publish this file now. */
  publishersOf: (cid: string) => Hex[];
  /** Ask the other relays for it: it may only not have come here yet. */
  missing: (s: Subject) => void;
  /** How many other relays there are; and the answer of the one with this number to this path, or nothing. */
  peers: number;
  ask: (path: string, relay: number) => Promise<unknown>;
}

const keyOf = (subject: Subject, label: Label, person: Hex): string => `${subject}|${label}|${person}`;
/** The subject a label counts for, or undefined if it is not one that may be labelled. */
function resolve(s: Subject, t: LabelDeps): Subject | undefined {
  if (isFile(s)) return t.isPublic(s.slice(2)) ? s : undefined;
  const person = t.personOf(s.slice(2));
  return person && t.isPerson(person) ? `a:${person}` : undefined;
}

/** Of a person, the newest: by their own dates, so every relay keeps the same. */
function trimPerson(n: Net, person: Hex): void {
  const own = n.rows.of(person);
  for (const on of [true, false]) {
    const of = own.filter(([, r]) => r.l.on === on);
    if (of.length > MAX_LIVE) for (const [k] of of.sort(([a, x], [b, y]) => y.l.at - x.l.at || (a < b ? -1 : 1)).slice(MAX_LIVE)) n.rows.delete(k);
  }
}

/** Returns what is wrong with it. `told`: by another relay, which has it since that day; else it is from its maker, who must keep to the bounds of a day. */
function take(n: Net, network: string, x: unknown, t: LabelDeps, now: number, told?: { since: number }): string | undefined {
  const by = (x as SignedLabel | null)?.by, person = typeof by === 'string' ? t.personOf(by) : undefined, day = dayOf(now);
  if (!person) return 'only an account of a person may label';   // a stranger's signature is not worth checking
  const l = readLabel(x, network);
  if (!l) return 'not a signed label';
  if (!t.isPerson(person)) return 'only an account of a person may label';
  if (l.at > now + AHEAD_DAYS * DAY_MS || (!told && l.at < now - AHEAD_DAYS * DAY_MS)) return 'the clock of this device is wrong';
  if (now >= endsAt(l)) return 'this label has ended';
  // The file or device may be gone by the time a label is taken back, and a device's label is kept under its account.
  const subject = resolve(l.subject, t) ?? (l.on ? undefined : n.rows.of(person).find(([, r]) => r.l.subject === l.subject && r.l.label === l.label)?.[1].subject);
  if (!subject) { t.missing(l.subject); return isFile(l.subject) ? 'no public file with this address is known here' : 'no such account is known here'; }
  const key = keyOf(subject, l.label, person), had = n.rows.get(key);
  if (had && laterLabel(had.l, l) === had.l) return had.l.sig === l.sig || told ? undefined : 'this account has said something newer about it';
  if (l.on && !had?.l.on && !told) {
    if (n.fresh.day !== day) n.fresh = { day, n: new Map() };
    const today = n.fresh.n.get(person) ?? 0;
    if (today >= MAX_NEW_A_DAY) return `a person may give ${MAX_NEW_A_DAY} new labels a day`;
    if (n.rows.of(person).filter(([, r]) => r.l.on).length >= MAX_LIVE) return `a person may have ${MAX_LIVE} labels: take one back first`;
    n.fresh.n.set(person, today + 1);
  }
  const since = had?.l.on && l.on ? had.since : Math.min(day, Math.max(told?.since ?? day, day - LABEL_DAYS));
  n.rows.set(key, { l, person, subject, since, seq: ++n.seq });
  trimPerson(n, person);
  trimFairest(n.rows, MAX_LABELS, HEADROOM, r => r.person);
  saver.mark();
  return undefined;
}

// ── The days ──────────────────────────────────────────────────────────────────

const breath = () => new Promise<void>(r => setImmediate(r));

/** Every minute: take what the other relays have, and once a day count. Returns what the log says. */
export async function labelsTick(network: string, t: LabelDeps, now = Date.now()): Promise<string | undefined> {
  if (!t.referees.includes(t.me.pub) || busy.has(network)) return undefined;
  busy.add(network);
  try {
    const n = netOf(network), day = dayOf(now), due = !n.counted || (n.counted.day < day && now - day * DAY_MS >= AFTER_MS);
    let said: string | undefined;
    if (due || now - n.askedAt >= ASK_EVERY_MS || now < n.askedAt) {
      n.askedAt = now;
      // From the beginning once a day: what was refused because its account or file had not come here yet.
      if (due) n.read.clear();
      await Promise.all(Array.from({ length: t.peers }, (_, i) => pull(n, network, t, i, now).catch(e => console.warn(`[Labels] what relay ${i} sent is left: ${(e as Error).message}`))));
      if (due && nets.get(network) === n) said = await count(n, network, t, day, now);
    }
    await saver.save();
    return said;
  } finally { busy.delete(network); }
}

/** What relay `i` has that it had not the last time. One that sends a false signature or takes too long is left until the next. */
async function pull(n: Net, network: string, t: LabelDeps, i: number, now: number): Promise<void> {
  let took = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const at = n.read.get(i), began = performance.now();
    const a = await t.ask(`/label-sync?network=${network}&after=${at?.after ?? 0}`, i) as { epoch?: unknown; next?: unknown; more?: unknown; of?: unknown } | null | undefined;
    if (!a || typeof a.epoch !== 'string' || !Number.isSafeInteger(a.next) || !Array.isArray(a.of) || a.of.length > PAGE) return;
    if (at && at.epoch !== a.epoch) { n.read.delete(i); continue; }   // it started anew, and counts from the beginning
    for (let k = 0; k < a.of.length; k++) {
      const [l, since] = Array.isArray(a.of[k]) ? a.of[k] as [SignedLabel | null, unknown] : [null, 0];
      if (!known(n, l, t) && take(n, network, l, t, now, { since: Number.isSafeInteger(since) ? since as number : dayOf(now) }) === 'not a signed label') return;
      if (k % CHUNK === CHUNK - 1) await breath();   // 3 ms a signature
    }
    if ((took += performance.now() - began) > RELAY_MS || nets.get(network) !== n) return;
    const next = a.next as number, before = at?.after ?? 0;
    n.read.set(i, { epoch: a.epoch, after: Math.max(next, before) });
    if (a.more !== true || next <= before) return;
  }
}
/** The very same is here: nothing to check again. */
function known(n: Net, l: SignedLabel | null, t: LabelDeps): boolean {
  if (!l || !isSubject(l.subject) || !LABELS.includes(l.label) || typeof l.by !== 'string') return false;
  const person = t.personOf(l.by), subject = person && !isFile(l.subject) ? `a:${t.personOf(l.subject.slice(2))}` : l.subject;
  return !!person && n.rows.get(keyOf(subject, l.label, person))?.l.sig === l.sig;
}

async function count(n: Net, network: string, t: LabelDeps, day: number, now: number): Promise<string> {
  const files = new Map<Subject, Hex[]>(), by = new Map<Subject, Map<Label, Row[]>>();
  let k = 0, gone = 0;
  for (const [key, r] of [...n.rows]) {
    if (++k % (CHUNK * 50) === 0) await breath();
    if (isFile(r.subject) && !files.has(r.subject)) files.set(r.subject, t.publishersOf(r.subject.slice(2)));
    if (now >= endsAt(r.l) || t.personOf(r.l.by) !== r.person) { if (n.rows.get(key) === r) n.rows.delete(key); gone++; continue; }
    // While nobody publishes a file it has no number, but what was said of it stays: its publisher could else withdraw it over midnight, and begin anew with none.
    // And what came after midnight is for tomorrow: who compares relays that counted at different hours would see whose label came between.
    if (!r.l.on || r.since >= day || files.get(r.subject)?.length === 0) continue;
    const of = by.get(r.subject) ?? new Map<Label, Row[]>(), same = of.get(r.l.label);
    if (same) same.push(r); else by.set(r.subject, of.set(r.l.label, [r]));
  }
  const of = new Map<Subject, Count[]>();
  for (const [subject, labels] of by) {
    const own = new Set(isFile(subject) ? files.get(subject)! : [subject.slice(2)]), counts: Count[] = [];
    for (const label of LABELS) {
      // Anybody can announce a file that somebody else published: its publisher says so itself only if all who publish it do.
      const rows = labels.get(label) ?? [], others = rows.filter(r => !own.has(r.person)), self = rows.length - others.length === own.size;
      if (others.length > 0 || self) counts.push({ label, people: rounded(others.length), lately: rounded(others.filter(r => r.since >= day - LATELY_DAYS).length), self });
    }
    if (counts.length > 0) of.set(subject, counts);
  }
  n.counted = { day, of };
  saver.mark();
  return `[Labels] ${network}: ${n.rows.size} label(s) kept, ${gone} gone, ${of.size} account(s) and file(s) with a number today`;
}

/** GET /label-sync?network=&after=: for the other relays only. What came or changed after that number: each label as it was signed, and since when. */
export function handleLabelSync(req: IncomingMessage, res: ServerResponse, fromRelay: boolean): void {
  if (!fromRelay) { send(res, 403, {}); return; }
  const q = new URL(req.url!, 'http://localhost').searchParams, after = Number(q.get('after')) || 0, of: Row[] = [];
  let more = false;
  for (const r of nets.get(networkParam(q))?.rows.values() ?? []) {
    if (r.seq <= after) continue;
    if (of.length === PAGE) { more = true; break; }
    of.push(r);
  }
  send(res, 200, { epoch, next: of.at(-1)?.seq ?? after, more, of: of.map(r => [r.l, r.since]) });
}

// ── What an app asks and sends ────────────────────────────────────────────────

const send = (res: ServerResponse, status: number, body: unknown): void => { res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(body)); };
const within = (log: typeof ipLabelLog, max: number, req: IncomingMessage, res: ServerResponse, now: number): boolean => {
  const ok = checkAndRecordIp(log, getClientIp(req), max, now, PRESENCE_IP_WINDOW_MS);
  if (!ok) send(res, 429, { error: `Rate limit: max ${max} per IP per minute` });
  return ok;
};

/** POST /label {network, label}. */
export async function handleLabel(req: IncomingMessage, res: ServerResponse, depsOf: (network: string) => LabelDeps, now = Date.now()): Promise<void> {
  if (!within(ipLabelLog, LABEL_IP_MAX, req, res, now)) return;
  let body: Record<string, unknown>;
  try { body = await readJsonBody(req) as Record<string, unknown>; } catch (e) { send(res, 400, { error: (e as Error).message }); return; }
  const network = networkParam(new URLSearchParams({ network: String(body.network) })), error = take(netOf(network), network, body.label, depsOf(network), now);
  send(res, error ? 400 : 200, error ? { error } : { ok: true });
}

/** GET /labels?network=&ts=&of=…: today's numbers for up to {@link ASK_MAX} subjects, signed. One this relay does not know is left out. */
export function handleLabels(req: IncomingMessage, res: ServerResponse, depsOf: (network: string) => LabelDeps, now = Date.now()): void {
  if (!within(ipLabelsLog, LABELS_IP_MAX, req, res, now)) return;
  const q = new URL(req.url!, 'http://localhost').searchParams, network = networkParam(q), t = depsOf(network), ts = Number(q.get('ts')), asked = [...new Set(q.getAll('of'))], counted = nets.get(network)?.counted;
  if (!Number.isSafeInteger(ts) || ts <= 0 || asked.length === 0 || asked.length > ASK_MAX || !asked.every(isSubject)) { send(res, 400, { error: `ts and 1 to ${ASK_MAX} of= are needed` }); return; }
  if (!counted) { send(res, 503, { error: 'nothing is counted here yet' }); return; }
  const answer: LabelsAnswer = { day: counted.day, of: asked.flatMap((s): LabelsAnswer['of'] => { const r = resolve(s, t); return r ? [[s, counted.of.get(r) ?? []]] : []; }) }, body = JSON.stringify(answer);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'x-referee, x-referee-sig', 'x-referee': t.me.pub, 'x-referee-sig': sign(labelsPayload(network, ts, body), t.me.priv) });
  res.end(body);
}

/** GET /my-labels?network=&pub=&ts=&sig=: what this person has said, from whichever device; told to nobody else. */
export function handleMyLabels(req: IncomingMessage, res: ServerResponse, depsOf: (network: string) => LabelDeps, now = Date.now()): void {
  if (!within(ipLabelsLog, LABELS_IP_MAX, req, res, now)) return;
  const q = new URL(req.url!, 'http://localhost').searchParams, network = networkParam(q), pub = q.get('pub') ?? '', ts = Number(q.get('ts')), person = depsOf(network).personOf(pub);
  if (!person || !(Math.abs(now - ts) <= CLOCK_MS) || !verify(q.get('sig') ?? '', minePayload(network, pub, ts), pub)) { send(res, 403, { error: 'the question must be signed by the person it is about, now' }); return; }
  send(res, 200, { of: (nets.get(network)?.rows.of(person) ?? []).map(([, r]) => r.l) });
}

export async function loadLabels(): Promise<void> {
  type Stored = { rows: Array<[SignedLabel, Hex, Subject, number]>; fresh: { day: number; n: Array<[Hex, number]> }; counted?: { day: number; of: Array<[Subject, Count[]]> } };
  for (const [k, s] of (await readStored(LABELS_FILE) as Array<[string, Stored]> | null) ?? []) {
    const rows = new Rows();
    let seq = 0;
    for (const [l, person, subject, since] of s.rows) rows.set(keyOf(subject, l.label, person), { l, person, subject, since, seq: ++seq });
    nets.set(k, { rows, seq, fresh: { day: s.fresh.day, n: new Map(s.fresh.n) }, ...(s.counted ? { counted: { day: s.counted.day, of: new Map(s.counted.of) } } : {}), read: new Map(), askedAt: 0 });
  }
}
export const saveLabels = (): Promise<void> => saver.save();
/** Wipe, and tests. */
export function clearLabels(network?: string): void { forgetNetwork(network, nets); epoch = randomBytes(8).toString('hex'); saver.mark(); }
