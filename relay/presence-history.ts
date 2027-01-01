/**
 * In which half hours the devices that offer space were on, over the last five weeks: logged once a day, and the base of {@link steadyOn}. Whether files can be kept in slices in
 * place of whole copies (D36.5, docs/research/2027-01-01/pieces.md) depends on how often, and for how long, real devices are away.
 *
 * It says when a person's device is on, so it stays on this relay: no endpoint shows more of it than whether a device was on for most of the last week, the log has sums only, and a day is
 * gone after {@link DAYS_KEPT}.
 * A half hour in which this relay itself was not up all the time says nothing of anybody and is left out.
 */
import { dayOf, DAY_SLOTS, slotOf } from '../src/engine/content/checker-draw.js';
import { STEADY_DAYS, STEADY_PART } from '../src/engine/content/intake.js';
import type { Hex } from '../src/engine/core/hash.js';
import type { Heard } from './attendance.js';
import { PRESENCE_HISTORY_FILE } from './config.js';
import { durableSaver, readStored } from './persist.js';
import { forgetNetwork } from './network-keys.js';

export const DAYS_KEPT = 35;
/** Of one network. ASSUMED; 20,000 devices are 5 MB. */
const MAX_DEVICES = 20_000;
/** Groups drawn for the replay. */
const DRAWS = 100;
/** What a replay asks: of so many devices, each another person's, are at least so many on? Ten whole copies, and the pieces proposed in their place. */
const RULES = [{ name: '10 copies', of: 10, need: 1 }, { name: '50 pieces', of: 50, need: 10 }] as const;

/** `slots`: a bit for each half hour of a day, from day `first` on, without a gap. */
interface Device { person: Hex; kind?: string; first: number; slots: number[] }
interface Net { devices: Map<Hex, Device>; /** When this relay was up, by day. */ up: Map<number, number>; /** The last day in it. */ through?: number; /** Made when it is asked for, once a day. */ steady?: { through: number; of: Map<Hex, Hex> } }
const nets = new Map<string, Net>();
const netOf = (network: string): Net => { let n = nets.get(network); if (!n) nets.set(network, n = { devices: new Map(), up: new Map() }); return n; };
const saver = durableSaver(PRESENCE_HISTORY_FILE, () => JSON.stringify([...nets].map(([k, n]) =>
  [k, n.through ?? null, [...n.up], [...n.devices].map(([p, d]) => [p, d.person, d.kind ?? 0, d.first, d.slots])])));

/** 48 bits fit in a number, but not in what `&` works on. */
export const withSlot = (slots: number, slot: number): number => (hasSlot(slots, slot) ? slots : slots + 2 ** slot);
const hasSlot = (slots: number, slot: number): boolean => Math.floor(slots / 2 ** slot) % 2 === 1;

export interface HistoryDeps {
  /** Who was heard on a day, and when. */
  heardOn: (day: number) => ReadonlyMap<Hex, Readonly<Heard>>;
  personOf: (pub: Hex) => Hex | undefined;
  random?: () => number;
}

/** Every minute. Returns what the log says, once a day. */
export async function presenceHistoryTick(network: string, t: HistoryDeps, now = Date.now()): Promise<string | undefined> {
  const n = netOf(network), today = dayOf(now), before = n.up.get(today) ?? 0, after = withSlot(before, slotOf(now));
  if (after !== before) { n.up.set(today, after); saver.mark(); }
  let said: string | undefined;
  if (n.through === undefined) { n.through = today - 1; saver.mark(); }
  if (n.through < today - 1) {
    for (let day = Math.max(n.through + 1, today - DAYS_KEPT); day < today; day++) fold(n, day, t);
    n.through = today - 1;
    forget(n, today);
    saver.mark();
    said = await report(n, today, t.random ?? Math.random);
  }
  await saver.save();
  return said && `[Presence] ${network}: ${said}`;
}

/** A device begins on the first day it offers space and is heard; from then on a day without a word is a day away. */
function fold(n: Net, day: number, t: HistoryDeps): void {
  const heard = t.heardOn(day);
  for (const [pub, h] of heard) {
    if (!h.sig || n.devices.has(pub) || n.devices.size >= MAX_DEVICES) continue;
    const person = t.personOf(pub);
    if (person) n.devices.set(pub, { person, first: day, slots: [] });
  }
  for (const [pub, d] of n.devices) {
    const h = heard.get(pub);
    while (d.first + d.slots.length < day) d.slots.push(0);
    d.slots.push(h?.slots ?? 0);
    if (h?.kind) d.kind = h.kind;
  }
}
function forget(n: Net, today: number): void {
  const oldest = today - DAYS_KEPT;
  for (const d of n.up.keys()) if (d < oldest) n.up.delete(d);
  for (const [pub, d] of n.devices) {
    if (d.first < oldest) { d.slots.splice(0, oldest - d.first); d.first = oldest; }
    if (d.slots.every(s => s === 0)) n.devices.delete(pub);   // gone for good: it was counted as away until now
  }
}

/** Half hours that say something, in order: this relay was up in them and in the one before. */
function told(n: Net, today: number): Array<[day: number, slot: number]> {
  const out: Array<[number, number]> = [], up = (at: number): boolean => hasSlot(n.up.get(Math.floor(at / DAY_SLOTS)) ?? 0, at % DAY_SLOTS);
  for (let at = (today - DAYS_KEPT) * DAY_SLOTS; at < today * DAY_SLOTS; at++) if (up(at) && up(at - 1)) out.push([Math.floor(at / DAY_SLOTS), at % DAY_SLOTS]);
  return out;
}
/** 1 on, 0 away, 2 before it began. A word comes every half hour, so one a little late leaves a hole of one: that is filled. */
function line(d: Device, slots: ReadonlyArray<[number, number]>): Uint8Array {
  const out = Uint8Array.from(slots, ([day, slot]) => (day < d.first ? 2 : hasSlot(d.slots[day - d.first] ?? 0, slot) ? 1 : 0)), raw = out.slice();
  for (let i = 1; i < raw.length - 1; i++) if (raw[i] === 0 && raw[i - 1] === 1 && raw[i + 1] === 1) out[i] = 1;
  return out;
}

/** Of the week's half hours, this relay must have been up in so many to say anything. ASSUMED. */
const KNOWN_LEAST = STEADY_DAYS * DAY_SLOTS / 2;
/**
 * The devices that were on for most of the last week, each with its person; undefined: this relay has not watched long enough. One that began less than a week ago is not among them: anybody is steady for an hour.
 * It is this relay's own count, and a device's word for being there is a signature every half hour, which costs nothing: what it cannot fake is being another person.
 */
export function steadyOn(network: string): { people: number; has: (pub: Hex) => boolean } | undefined {
  const n = nets.get(network);
  if (n?.through === undefined) return undefined;
  const today = n.through + 1, from = today - STEADY_DAYS;
  if (n.steady?.through !== n.through) {
    const slots = told(n, today).filter(([day]) => day >= from), of = new Map<Hex, Hex>();
    if (slots.length < KNOWN_LEAST) return undefined;
    for (const [pub, d] of n.devices) if (d.first <= from && line(d, slots).reduce<number>((s, x) => s + +(x === 1), 0) >= STEADY_PART * slots.length) of.set(pub, d.person);
    n.steady = { through: n.through, of };
  }
  const { of } = n.steady;
  return { people: new Set(of.values()).size, has: pub => of.has(pub) };
}

const at = (sorted: readonly number[], part: number): number => sorted[Math.min(sorted.length - 1, Math.floor(part * sorted.length))]!;
const rising = (xs: number[]): number[] => xs.sort((a, b) => a - b);
const percent = (x: number): string => `${Math.round(100 * x)} %`;
const breath = () => new Promise<void>(r => setImmediate(r));

async function report(n: Net, today: number, random: () => number): Promise<string | undefined> {
  const slots = told(n, today), all = [...n.devices.values()];
  if (slots.length === 0 || all.length === 0) return undefined;
  const kinds = new Map<string, number[]>(), longest: number[] = [];
  for (const [i, d] of all.entries()) {
    const l = line(d, slots);
    let on = 0, known = 0, away = 0, most = 0;
    for (const x of l) if (x !== 2) { known++; if (x === 1) { on++; away = 0; } else most = Math.max(most, ++away); }
    if (known > 0) { const k = d.kind ?? 'unknown', v = on / known; (kinds.get(k) ?? kinds.set(k, []).get(k)!).push(v); longest.push(most / (DAY_SLOTS / 24)); }
    if (i % 500 === 499) await breath();
  }
  if (longest.length === 0) return undefined;
  const people = new Map<Hex, Device[]>();
  for (const d of all) people.set(d.person, [...people.get(d.person) ?? [], d]);
  const on = [...kinds].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => { rising(v); return `${k} ${percent(at(v, 0.25))} / ${percent(at(v, 0.5))} / ${percent(at(v, 0.75))} (${v.length})`; }).join(', ');
  rising(longest);
  const replays: string[] = [];
  for (const r of RULES) if (people.size >= r.of) replays.push(`${r.name}: too few on in ${(100 * await shortfall([...people.values()], slots, r, random)).toFixed(2)} % of the half hours`);
  return `${all.length} device(s) of ${people.size} ${people.size === 1 ? 'person' : 'people'} over ${(slots.length / DAY_SLOTS).toFixed(1)} day(s); on, lower quarter / middle / upper quarter: ${on}; `
    + `longest away: ${at(longest, 0.5).toFixed(1)} h in the middle, ${at(longest, 0.9).toFixed(1)} h for one in ten${replays.length > 0 ? `; ${replays.join('; ')}, nothing repaired` : ''}`;
}

/** The part of the half hours in which a group drawn at random has fewer on than are needed. Half hours before one of them began are left out. */
async function shortfall(people: ReadonlyArray<readonly Device[]>, slots: ReadonlyArray<[number, number]>, { of, need }: { of: number; need: number }, random: () => number): Promise<number> {
  let short = 0, all = 0;
  for (let draw = 0; draw < DRAWS; draw++) {
    const order = people.map((_, i) => i), here = new Uint8Array(slots.length), known = new Uint8Array(slots.length);
    for (let i = 0; i < of; i++) {
      const j = i + Math.floor(random() * (order.length - i));
      [order[i], order[j]] = [order[j]!, order[i]!];
      const devices = people[order[i]!]!, l = line(devices[Math.floor(random() * devices.length)]!, slots);
      for (let s = 0; s < l.length; s++) { if (l[s] !== 2) known[s]!++; if (l[s] === 1) here[s]!++; }
    }
    for (let s = 0; s < here.length; s++) if (known[s] === of) { all++; if (here[s]! < need) short++; }
    await breath();
  }
  return all === 0 ? 0 : short / all;
}

export async function loadPresenceHistory(): Promise<void> {
  for (const [k, through, up, devices] of (await readStored(PRESENCE_HISTORY_FILE) as Array<[string, number | null, Array<[number, number]>, Array<[Hex, Hex, string | 0, number, number[]]>]> | null) ?? []) {
    nets.set(k, { ...(through === null ? {} : { through }), up: new Map(up), devices: new Map(devices.map(([p, person, kind, first, slots]) => [p, { person, first, slots, ...(kind ? { kind } : {}) }])) });
  }
}
export const savePresenceHistory = (): Promise<void> => saver.save();
/** Wipe, and tests. */
export function clearPresenceHistory(network?: string): void { forgetNetwork(network, nets); saver.mark(); }
