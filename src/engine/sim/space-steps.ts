/**
 * Who is believed to have how much room (DECISIONS 2027-01-01, D36; docs/research/2027-01-01/offered-space.md)? Free space cannot be proven from a distance. Compared:
 * an offer believed as stated (1 TB a person at most, as network/storage/selection.ts does today), and one believed in steps: {@link START_GB}, and {@link TIMES} times what
 * the device was SHOWN to keep. A liar here states 10 TB, has `liarGB`, takes every file, says it is stored and drops what does not fit.
 *
 * Also tried: the rule for the free gigabyte. Who was shown to keep less than `part` of what the middle person's fill lets one expect of 12.5 GB does not give.
 *
 * Left out, and so ASSUMED not to matter for the comparison: distance, turns (content/intake.ts), devices that are away for a while, one person's several devices.
 */
import { fullOf } from '../content/day-pay.js';
import { GB_BYTES } from '../content/storage-price.js';

const COPIES = 10;
/** What one gives for the free gigabyte (DECISIONS 2027-01-01). */
export const GIVES_GB = 12.5;
/** What a device nobody knows yet is believed to have. */
export const START_GB = GIVES_GB;
/** Twice: a server of 1 TB waits over half a year. Nine times: liars with some room take too much. */
export const TIMES = 4;
/** ASSUMED. Large, so that luck plays a larger part than it will. */
const FILE_GB = 0.5;
const COUNTED_GB = 1_000, LIAR_STATES_GB = 10_000, BIG_GB = 1_000;
/** A device's shelf of free files is checked once in so many days. */
const CHECK_DAYS = 7;
/** Days a new person is not judged; of the last 30 days, how many must be short before it is told; and the days it then has before the surplus goes. */
export const NEW_DAYS = 30, SHORT_DAYS = 20, NOTICE_DAYS = 60;
/** Nobody is judged while the person in the middle is less full: there is room, and some honest people were given little yet. The mark from which only who gives may store more (upload-room.ts). */
export const JUDGED_FROM = 0.8;
/** The relays list no more for anybody from here on (relay/day-pay.ts). */
const TOO_FULL = 0.9;

export interface StepsSetting {
  believe: 'stated' | 'steps';
  people: number;
  /** Of the people; and what such a one really has, 1. */
  liars: number; liarGB?: number;
  days: number;
  /** New files a day, over all the room there really is. */
  flow: number;
  /** People want to store no more than this much of the real room; 1: always more. */
  wanted: number;
  /** Of the people, how many leave in a month and are replaced by empty ones. */
  churn: number;
  /** The chance that an owner finds a dropped copy on a day: it asks when it is online. */
  found: number;
  /** What a new device is believed to have, {@link START_GB}, and how many times what it was shown to keep comes on top, {@link TIMES}. */
  start?: number; times?: number;
  /** See {@link givesEnough}. */
  part: number;
  /** {@link JUDGED_FROM}. */
  from?: number;
}

export interface StepsReading {
  /** Of all files ever stored: at some time no true copy was left. */
  gone: number;
  /** Mean over the days after the first month: files with fewer than ten, and with fewer than five, true copies. */
  short: number; half: number;
  /** Copies sent for nothing, over the true ones at the end. */
  wasted: number;
  /** Day on which the one honest device of 1 TB, there from the first day, had half of it filled; Infinity: never. */
  bigHalfFull: number;
  /** Fill of the real room at the end, and as the relays count it. */
  fill: number; counted: number | undefined;
  /** Of the people there for long enough to be judged: honest ones who would lose the free gigabyte, and liars who would keep it. */
  honestCut: number; liarsKeep: number;
}

/** `full`: the fill of the person in the middle, 0 to 1. */
export const givesEnough = (shownGB: number, full: number, part: number): boolean => shownGB >= part * full * GIVES_GB;

/**
 * A closed group whose members list made-up files for each other. An owner lists ten copies of its free gigabyte at most and counts for 1 GB at one holder, so
 * what it lists for friends it cannot list for its own files. `own`: of its gigabyte, what is left for real files with ten copies; `friends`: how many it takes.
 */
export const closedGroup = (full: number, part: number): { own: number; friends: number } => {
  const need = part * full * GIVES_GB;
  return { own: Math.max(0, 1 - need / COPIES), friends: Math.ceil(need) };
};

interface Dev { real: number; stated: number; files: Set<number>; dropped: Set<number>; shown: number; liar: boolean; since: number; turn: number; short: boolean[]; toldOn?: number }

export function runSteps(s: StepsSetting, random: () => number): StepsReading {
  const normal = (): number => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const born = (day: number, real?: number): Dev => {
    const liar = real === undefined && random() < s.liars;
    // ASSUMED: half the people offer just what the free gigabyte asks, the others some 50 GB and a few a server.
    real ??= liar ? s.liarGB ?? 1 : random() < 0.5 ? GIVES_GB : Math.min(2_000, Math.max(GIVES_GB, 50 * Math.exp(normal())));
    return { real, stated: liar ? LIAR_STATES_GB : real, files: new Set(), dropped: new Set(), shown: 0, liar, since: day, turn: Math.floor(random() * CHECK_DAYS), short: [] };
  };
  const big = born(0, BIG_GB), devs = [big, ...Array.from({ length: s.people - 1 }, () => born(0))];
  const files = new Map<number, Set<Dev>>();   // who its owner believes has it
  const kept = (d: Dev): number => d.files.size * FILE_GB;
  const trueCopies = (id: number, has: ReadonlySet<Dev>): number => { let n = 0; for (const d of has) if (d.files.has(id)) n++; return n; };
  // A liar always says that it is as good as empty.
  const freeOf = (d: Dev): number => Math.max(0, Math.min(COUNTED_GB, s.believe === 'stated' ? d.stated : Math.min(d.stated, (s.start ?? START_GB) + (s.times ?? TIMES) * d.shown)) - (d.liar ? d.shown : kept(d)));

  let sums: number[] = [], sent = 0, next = 0, gone = 0, shortSum = 0, halfSum = 0, seen = 0, bigHalfFull = Infinity;
  const weigh = (): void => { let n = 0; sums = devs.map(d => (n += freeOf(d))); };
  const draw = (): Dev => {
    const r = random() * sums[sums.length - 1]!;
    let lo = 0, hi = sums.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (sums[mid]! > r) hi = mid; else lo = mid + 1; }
    return devs[lo]!;
  };
  const place = (id: number, has: Set<Dev>): void => {
    for (let tries = 0; has.size < COPIES && tries < 200; tries++) {
      const d = draw();
      if (has.has(d)) continue;
      const fits = kept(d) + FILE_GB <= d.real;
      if (!fits && !d.liar) continue;   // an honest one says so
      (fits ? d.files : d.dropped).add(id);
      has.add(d);
      if (++sent % 500 === 0) weigh();
    }
  };
  const lost = new Set<number>();
  const look = (id: number, has: ReadonlySet<Dev>): number => { const n = trueCopies(id, has); if (n === 0 && !lost.has(id)) { lost.add(id); gone++; } return n; };

  let owed = 0;
  for (let day = 0; day < s.days; day++) {
    owed += (s.churn * devs.length) / 30;
    for (; owed >= 1; owed--) {
      const i = 1 + Math.floor(random() * (devs.length - 1)), d = devs[i]!;
      for (const f of [...d.files, ...d.dropped]) files.get(f)!.delete(d);
      devs[i] = born(day);
    }
    for (const d of devs) for (const f of d.dropped) if (random() < s.found) { d.dropped.delete(f); files.get(f)!.delete(d); }
    for (const d of devs) if ((day + d.turn) % CHECK_DAYS === 0) d.shown = kept(d);

    weigh();
    for (const [id, has] of files) if (has.size < COPIES) { look(id, has); if (!lost.has(id)) place(id, has); }   // from a true copy; without one there is nothing to copy
    const room = devs.reduce((n, d) => n + d.real, 0), full = devs.reduce((n, d) => n + kept(d), 0) / room;
    if (full < s.wanted && (countedFill(devs) ?? 0) < TOO_FULL) for (let n = Math.round((s.flow * room) / COPIES / FILE_GB); n > 0; n--) { const has = new Set<Dev>(); files.set(next, has); place(next++, has); }

    if (bigHalfFull === Infinity && kept(big) >= BIG_GB / 2) bigHalfFull = day + 1;
    let short = 0, half = 0;
    for (const [id, has] of files) { const n = look(id, has); if (n < COPIES) short++; if (n < COPIES / 2) half++; }
    if (day >= 30) { seen++; shortSum += short / files.size; halfSum += half / files.size; }
    const counted = countedFill(devs);
    for (const d of devs) if (day - d.since >= NEW_DAYS) {
      d.short.push(counted !== undefined && counted >= (s.from ?? JUDGED_FROM) && !givesEnough(d.shown, counted, s.part));
      if (d.short.length > 30) d.short.shift();
      d.toldOn = d.short.filter(Boolean).length >= SHORT_DAYS ? d.toldOn ?? day : undefined;
    }
  }
  const old = devs.filter(d => d !== big && s.days - d.since > NEW_DAYS + SHORT_DAYS + NOTICE_DAYS), cut = (d: Dev): boolean => d.toldOn !== undefined && s.days - d.toldOn > NOTICE_DAYS;
  const share = (ds: readonly Dev[], is: (d: Dev) => boolean): number => (ds.length === 0 ? 0 : ds.filter(is).length / ds.length);
  const holds = devs.reduce((n, d) => n + d.files.size, 0);
  return {
    gone: gone / Math.max(1, next), short: shortSum / Math.max(1, seen), half: halfSum / Math.max(1, seen), wasted: (sent - holds) / Math.max(1, holds), bigHalfFull,
    fill: (holds * FILE_GB) / devs.reduce((n, d) => n + d.real, 0), counted: countedFill(devs),
    honestCut: share(old.filter(d => !d.liar), cut), liarsKeep: share(old.filter(d => d.liar), d => !cut(d)),
  };
}

const countedFill = (devs: readonly Dev[]): number | undefined => {
  const full = fullOf(devs.map((d, i) => ({ person: String(i), kept: d.shown * GB_BYTES, offered: d.stated * GB_BYTES })));
  return full === undefined ? undefined : full / 100;
};
