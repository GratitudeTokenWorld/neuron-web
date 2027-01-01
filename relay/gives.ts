/**
 * Who would lose the free gigabyte for offering space and keeping little (D36.4; docs/research/2027-01-01/offered-space.md §0)? **Only counted, and logged once a day as
 * sums:** the rule takes something from people, and how many honest ones it would hit is a model's number until it is seen with real people.
 *
 * Each relay counts by itself. Before the rule is switched on, the numbers go into the relays' statements: nobody may lose anything by the word of one.
 */
import { dayOf } from '../src/engine/content/checker-draw.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { GB_BYTES } from '../src/engine/content/storage-price.js';
import { givesEnough, GIVES_GB, JUDGED_FROM, NEW_DAYS, NOTICE_DAYS, SHORT_DAYS } from '../src/engine/content/gives.js';
import type { Hex } from '../src/engine/core/hash.js';
import { GIVES_FILE } from './config.js';
import { forgetNetwork } from './network-keys.js';
import { durableSaver, readStored } from './persist.js';

/** Of the days short, those before this many are forgotten. */
const OF_DAYS = 30;
/** Away for longer than this is short, however much room there is. */
const AWAY_DAYS = 14;
/** So many good days in a row, and it is as if nothing had been. */
const GOOD_DAYS = 7;
/** A person is remembered this long after they last offered enough, or an offer taken back and made anew would bring new days of grace each time. */
const KEPT_DAYS = 400;
/** Of one network. ASSUMED, as for the statements (day-pay.ts). */
const MAX_PEOPLE = 20_000;
/** A day is counted once its statements are in (day-pay.ts). */
const COUNT_AFTER_MS = STORAGE_EPOCH_MS / 12;

/** Of a person who offers, or offered, {@link GIVES_GB}. `away`: days in a row without a word. `told`: the day from which the notice runs. */
export interface Giver { first: number; last: number; away: number; short: number[]; told?: number }
interface Net { people: Map<Hex, Giver>; /** The last day counted. */ through?: number }
const nets = new Map<string, Net>();
const netOf = (network: string): Net => { let n = nets.get(network); if (!n) nets.set(network, n = { people: new Map() }); return n; };
const saver = durableSaver(GIVES_FILE, () => JSON.stringify([...nets].map(([k, n]) => [k, n.through ?? null, [...n.people]])));

export interface GivesDeps {
  /** Every device that offers space: whose it is, how many bytes, and whether it was heard that day. */
  offers: (day: number) => Iterable<{ person: Hex; bytes: number; heard: boolean }>;
  /** What each person was shown to keep for others, in bytes. */
  shown: (day: number) => ReadonlyMap<Hex, number>;
  /** How full the person in the middle is, 0 to 1, as all relays stated; undefined: too few people to say. */
  full: () => number | undefined;
}

/** Every minute; counts the day that is over, once. A day on which this relay did not run is nobody's. Returns what the log says. */
export async function givesTick(network: string, t: GivesDeps, now = Date.now()): Promise<string | undefined> {
  const n = netOf(network), day = dayOf(now) - 1;
  let said: string | undefined;
  if ((n.through ?? -1) < day && now - (day + 1) * STORAGE_EPOCH_MS >= COUNT_AFTER_MS) {
    n.through = day;
    said = count(n, day, t);
    saver.mark();
  }
  await saver.save();
  return said && `[Gives] ${network} ${day}: ${said}`;
}

function count(n: Net, day: number, t: GivesDeps): string | undefined {
  const offers = new Map<Hex, { bytes: number; heard: boolean }>();
  for (const { person, bytes, heard } of t.offers(day)) { const o = offers.get(person); offers.set(person, { bytes: (o?.bytes ?? 0) + bytes, heard: heard || !!o?.heard }); }
  const givers = new Map([...offers].filter(([, o]) => o.bytes >= GIVES_GB * GB_BYTES)), heard = [...givers.values()].filter(o => o.heard).length;
  for (const p of givers.keys()) if (!n.people.has(p) && n.people.size < MAX_PEOPLE) n.people.set(p, { first: day, last: day, away: 0, short: [] });
  if (n.people.size === 0) return undefined;
  // When most were not heard it was this relay, or the way to it.
  const deaf = 2 * heard < givers.size, full = t.full(), shown = t.shown(day), kept: number[] = [];
  let today = 0, told = 0, lost = 0;
  for (const [person, g] of n.people) {
    const o = givers.get(person), gb = (shown.get(person) ?? 0) / GB_BYTES;
    if (o) { g.last = day; kept.push(gb); if (o.heard) g.away = 0; else if (!deaf) g.away++; }
    if (day - g.last > KEPT_DAYS) { n.people.delete(person); continue; }
    const isShort = !o || (day - g.first >= NEW_DAYS && (g.away > AWAY_DAYS || (full !== undefined && full >= JUDGED_FROM && !givesEnough(gb, full))));
    g.short = [...g.short.filter(d => d > day - OF_DAYS), ...(isShort ? [day] : [])];
    // Who takes the offer back has chosen it: the notice begins at once.
    if (g.told !== undefined && !g.short.some(d => d > day - GOOD_DAYS)) { delete g.told; g.short = []; }
    else if (!o || g.short.length >= SHORT_DAYS) g.told ??= day;
    if (o && isShort) today++;
    if (g.told !== undefined) { told++; if (day - g.told >= NOTICE_DAYS) lost++; }
  }
  kept.sort((a, b) => a - b);
  const at = (part: number): string => (kept[Math.min(kept.length - 1, Math.floor(part * kept.length))] ?? 0).toFixed(1);
  return `${offers.size} ${offers.size === 1 ? 'person offers' : 'people offer'} space, ${givers.size} of them ${GIVES_GB} GB or more; shown to keep for others, lower quarter / middle / upper quarter: ${at(0.25)} / ${at(0.5)} / ${at(0.75)} GB; `
    + `${full === undefined ? 'too few people to say how full it is' : `the middle one is ${Math.round(100 * full)} % full`}; too little that day: ${today}; would be told: ${told}; would have 100 MB free and not 1 GB: ${lost}`;
}

/** For tests. */
export const giverOf = (network: string, person: Hex): Readonly<Giver> | undefined => nets.get(network)?.people.get(person);
export async function loadGives(): Promise<void> {
  for (const [k, through, people] of (await readStored(GIVES_FILE) as Array<[string, number | null, Array<[Hex, Giver]>]> | null) ?? []) nets.set(k, { people: new Map(people), ...(through === null ? {} : { through }) });
}
export const saveGives = (): Promise<void> => saver.save();
/** Wipe, and tests. */
export function clearGives(network?: string): void { forgetNetwork(network, nets); saver.mark(); }
