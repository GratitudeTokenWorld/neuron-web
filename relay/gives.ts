/**
 * Who has the free gigabyte (D36.4; docs/research/2027-01-01/space-check.md): who offers 12.5 GB and shows it, every day. Each relay counts by itself and states once a day whom it found
 * without (day-pay.ts); only whom ALL of them name has less, so a relay that lost its disk, or lies, takes nothing from anybody. Logged as sums.
 */
import { dayOf } from '../src/engine/content/checker-draw.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { GB_BYTES } from '../src/engine/content/storage-price.js';
import { givesEnough, GIVES_GB, NEW_DAYS, NOTICE_AGAIN_DAYS, NOTICE_DAYS, SHORT_DAYS } from '../src/engine/content/gives.js';
import type { Hex } from '../src/engine/core/hash.js';
import { GIVES_FILE } from './config.js';
import { forgetNetwork } from './network-keys.js';
import { durableSaver, readStored } from './persist.js';

/** Of the days short, those before this many are forgotten. */
const OF_DAYS = 30;
/** So many good days in a row, and fewer than SHORT_DAYS short of the last 30, and the notice is taken back. */
const GOOD_DAYS = 7;
/** A person is remembered this long after they last offered enough, or an offer taken back and made anew would bring new days of grace each time. */
const KEPT_DAYS = 400;
/** Of one network. ASSUMED, as for the statements (day-pay.ts). */
const MAX_PEOPLE = 20_000;
/** A day is counted once its statements are in (day-pay.ts). */
const COUNT_AFTER_MS = STORAGE_EPOCH_MS / 12;

/** Of a person who offers, or offered, {@link GIVES_GB}. `told`: the day from which the notice runs. `before`: an earlier one was taken back, or the person had only the small free part. */
export interface Giver { first: number; last: number; short: number[]; told?: number; before?: true }
/** Whom this relay named already has the large part only by showing the space for a week: an offer, made to one relay after the other, would else bring two months at each. */
const newcomer = (p: Hex, day: number, t: Pick<GivesDeps, 'named'>): Giver => ({ first: day, last: day, short: [], ...(t.named?.(p) ? { before: true as const, told: day - NOTICE_AGAIN_DAYS } : {}) });
/** The day from which less is free. */
const endsOn = (g: Giver): number => (g.told === undefined ? Infinity : g.told + (g.before ? NOTICE_AGAIN_DAYS : NOTICE_DAYS));
interface Net { people: Map<Hex, Giver>; /** The last day counted. */ through?: number }
const nets = new Map<string, Net>();
const netOf = (network: string): Net => { let n = nets.get(network); if (!n) nets.set(network, n = { people: new Map() }); return n; };
const saver = durableSaver(GIVES_FILE, () => JSON.stringify([...nets].map(([k, n]) => [k, n.through ?? null, [...n.people]])));

export interface GivesDeps {
  /** Every device that offers space: whose it is, how many bytes, and whether it was heard that day. */
  offers: (day: number) => Iterable<{ person: Hex; bytes: number; heard: boolean }>;
  /** What each person was shown to have: files kept for others, and empty space, in bytes; and who was shown to lie about empty space. */
  shown: (day: number) => { shown: ReadonlyMap<Hex, number>; lied: ReadonlySet<Hex> };
  /** Did this relay's own last statement name this person? Not "all relays": whom one of them spares is never named by all, and had a whole notice at each. */
  named?: (person: Hex) => boolean;
  /** How full the person in the middle is, 0 to 1, as all relays stated; undefined: too few people to say. For the log only. */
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
  for (const p of givers.keys()) if (!n.people.has(p) && n.people.size < MAX_PEOPLE) n.people.set(p, newcomer(p, day, t));
  if (n.people.size === 0) return undefined;
  // When most were not heard, or nobody showed anything, it was this relay, or the way to it.
  const full = t.full(), { shown, lied } = t.shown(day), deaf = 2 * heard < givers.size || shown.size === 0, kept: number[] = [];
  let today = 0, told = 0, lost = 0;
  for (const [person, g] of n.people) {
    const o = givers.get(person), gb = (shown.get(person) ?? 0) / GB_BYTES;
    if (o) { g.last = day; kept.push(gb); }
    if (day - g.last > KEPT_DAYS) { n.people.delete(person); continue; }
    // Two or three weeks away are within the days that may be short.
    const isLiar = lied.has(person), isShort = !o || isLiar || (!deaf && (g.before || day - g.first >= NEW_DAYS) && !givesEnough(gb));
    g.short = [...g.short.filter(d => d > day - OF_DAYS), ...(isShort ? [day] : [])];
    // Who takes the offer back has chosen it, and a lie is proven: the notice begins at once.
    if (g.told !== undefined && day - g.first >= GOOD_DAYS && g.short.length < SHORT_DAYS && !g.short.some(d => d > day - GOOD_DAYS)) { delete g.told; g.before = true; }
    else if (!o || isLiar || g.short.length >= SHORT_DAYS) g.told ??= day;
    if (o && isShort) today++;
    if (g.told !== undefined) { told++; if (day >= endsOn(g)) lost++; }
  }
  kept.sort((a, b) => a - b);
  const at = (part: number): string => (kept[Math.min(kept.length - 1, Math.floor(part * kept.length))] ?? 0).toFixed(1);
  return `${offers.size} ${offers.size === 1 ? 'person offers' : 'people offer'} space, ${givers.size} of them ${GIVES_GB} GB or more; shown to have, as files and empty, lower quarter / middle / upper quarter: ${at(0.25)} / ${at(0.5)} / ${at(0.75)} GB; `
    + `${full === undefined ? 'too few people to say how full it is' : `the middle one is ${Math.round(100 * full)} % full`}; too little that day: ${today}; told: ${told}; notice over, 100 MB free and not 1 GB: ${lost}`;
}

/**
 * Of these people, who has only the small free part on `day` by this relay's own count: who offers too little and never offered more, and whose notice is over.
 * One that is spared for an offer not counted yet is written down: an offer made for the hour in which this is asked, and taken back, would else be nobody's.
 */
export function smallOf(network: string, people: Iterable<Hex>, t: Pick<GivesDeps, 'offers' | 'named'>, day: number): Hex[] {
  const n = netOf(network), offered = new Map<Hex, number>();
  for (const { person, bytes } of t.offers(day)) offered.set(person, (offered.get(person) ?? 0) + bytes);
  return [...people].filter((p) => {
    const g = n.people.get(p);
    if (g) return day >= endsOn(g);
    if ((offered.get(p) ?? 0) < GIVES_GB * GB_BYTES) return true;
    const fresh = newcomer(p, day, t);
    if (n.people.size < MAX_PEOPLE) { n.people.set(p, fresh); saver.mark(); }
    return day >= endsOn(fresh);
  });
}
/** What a person's app is told: the day from which less is free, 0 for one that never offered enough. Undefined: none, or nothing was counted here yet. */
export function lessFrom(network: string, person: Hex, offersNow: boolean): number | undefined {
  const n = nets.get(network), g = n?.people.get(person);
  return g ? (g.told === undefined ? undefined : endsOn(g)) : n?.through === undefined || offersNow ? undefined : 0;
}

/** For tests. */
export const giverOf = (network: string, person: Hex): Readonly<Giver> | undefined => nets.get(network)?.people.get(person);
export async function loadGives(): Promise<void> {
  for (const [k, through, people] of (await readStored(GIVES_FILE) as Array<[string, number | null, Array<[Hex, Giver]>]> | null) ?? []) nets.set(k, { people: new Map(people), ...(through === null ? {} : { through }) });
}
export const saveGives = (): Promise<void> => saver.save();
/** Wipe, and tests. */
export function clearGives(network?: string): void { forgetNetwork(network, nets); saver.mark(); }
