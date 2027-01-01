/**
 * A whole network over weeks, its files as ten copies or as slices at fifty people (content/slices.ts; docs/research/2027-01-01/pieces.md): people come and go by the hour, with the
 * night, for good, and a fifth of them at once; who is silent for a day is replaced. How often can a file not be read, is one ever lost, what does it take in room and traffic?
 *
 * One number a person; a person who comes back with what they kept counts again. Left out, and so ASSUMED not to matter for the comparison: room, whose turn it is, distance, several devices
 * of one person, slow lines. How much people are on is ASSUMED: real devices are measured by relay/presence-history.ts.
 */
import { MAX_REPLICA_TARGET, REDUNDANCY_TARGET } from '../content/custody.js';
import { MAX_OFFLINE_MS, STORAGE_EPOCH_MS } from '../content/provider-ledger.js';
import { SLICES_AIM, SLICES_MAX, SLICES_NEEDED, SLICES_REPAIR_AT } from '../content/slices.js';
import { rng } from './placement.js';

/** `need`: how many make the file; `aim`: how many it is given to; made again, all missing ones together, when no more than `repairAt` count; `most`: numbers there are. */
export interface Scheme { need: number; aim: number; repairAt: number; most: number }
export const COPIES: Scheme = { need: 1, aim: REDUNDANCY_TARGET, repairAt: REDUNDANCY_TARGET - 1, most: MAX_REPLICA_TARGET };
export const SLICES: Scheme = { need: SLICES_NEEDED, aim: SLICES_AIM, repairAt: SLICES_REPAIR_AT, most: SLICES_MAX };

/** Kinds of people, as a part of all: servers, computers left on, computers used in the evening, phones. */
export interface Mix { server: number; on: number; evening: number; phone: number }
export interface NetworkSetting {
  people: number; files: number; days: number; mix: Mix;
  /** Hours over which the people's time zones are spread; 0: all sleep at once. */
  zones: number;
  /** Of the people, how many leave for good in a month; as many new ones come. */
  churn: number;
  /** Half way through so many of all, those of one corner of the world, are cut off for so many hours. */
  cut?: { part: number; hours: number };
  /** Only people who were on for this part of the last week are given something. */
  leastOn?: number;
  seed?: number;
}
export interface NetworkReading {
  /** Of the files and half hours: too few on to read it. */ unreadable: number; /** The same while a part is cut off. */ unreadableCut: number;
  /** Of the files: too few were left anywhere. */ lost: number;
  /** Bytes kept that count, over the files' own; and all that lies somewhere. */ room: number; roomAll: number;
  /** Bytes sent a day for repair, over the files' own. */ traffic: number;
  /** The part of the time people were on. */ on: number;
}

/** Half hours without a word until somebody does not count (content/provider-ledger.ts → MAX_OFFLINE_MS). */
const SLOTS = 48, SILENT = MAX_OFFLINE_MS / (STORAGE_EPOCH_MS / SLOTS);
/** Days in which people are only watched, before the first file. */
const WATCHED = 8;

type Kind = keyof Mix;
interface Person { kind: Kind; zone: number; on: boolean; heard: number; from: number; to: number; /** On, and watched, in half hours; older ones count less. */ seen: number; of: number }

export function runNetwork(scheme: Scheme, o: NetworkSetting): NetworkReading {
  const r = rng(o.seed ?? 1), people: Person[] = [], files: Array<Map<Person, number>> = [], gone = new Set<Person>(), lostAt = new Set<number>();
  const born = (now: number): Person => {
    let x = r(), kind: Kind = 'phone';
    for (const k of ['server', 'on', 'evening'] as const) if ((x -= o.mix[k]) < 0) { kind = k; break; }
    return { kind, zone: r(), on: true, heard: now, from: 0, to: 0, seen: 0, of: 0 };
  };
  const plan = (p: Person): void => {   // for the day
    if (p.kind === 'evening') { const used = r() < 0.85; p.from = used ? 16 + 4 * r() : 0; p.to = used ? 22 + 3 * r() : 0; }
  };
  const isOn = (p: Person, slot: number): boolean => {
    const hour = ((slot % SLOTS) / 2 + p.zone * o.zones) % 24;
    if (p.kind === 'server') return p.on ? r() > 0.001 : r() < 0.25;
    if (p.kind === 'on') return p.on ? r() > 0.01 : r() < 0.15;
    if (p.kind === 'evening') return (hour >= p.from && hour < p.to) || hour + 24 < p.to;
    return r() < (hour >= 8 && hour < 23 ? 0.12 : 0.01);
  };
  for (let i = 0; i < o.people; i++) { const p = born(0); plan(p); people.push(p); }
  const first = WATCHED * SLOTS, steps = first + o.days * SLOTS, cutFrom = first + o.days * SLOTS / 2, cutTo = cutFrom + 2 * (o.cut?.hours ?? 0);
  let bad = 0, all = 0, badCut = 0, allCut = 0, sent = 0, counted = 0, lying = 0, looks = 0, wasOn = 0;
  /** Gives the missing ones to people who have none, in any order. */
  const give = (f: Map<Person, number>, n: number, now: number): number => {
    const used = new Set(f.values()), free: number[] = [];
    for (let i = 0; i < scheme.most && free.length < n; i++) if (!used.has(i)) free.push(i);
    let given = 0;
    for (let tries = 0; given < free.length && tries < 40 * n; tries++) {
      const p = people[Math.floor(r() * people.length)]!;
      if (!p.on || p.heard !== now || f.has(p) || p.seen < (o.leastOn ?? 0) * p.of) continue;
      f.set(p, free[given++]!);
    }
    return given;
  };

  for (let now = 1; now <= steps; now++) {
    const cut = now >= cutFrom && now < cutTo;
    for (const p of people) {
      if (now % SLOTS === 0) plan(p);
      p.on = isOn(p, now) && !(cut && p.zone < o.cut!.part);
      if (p.on) { p.heard = now; wasOn++; }
      const fade = 1 - 1 / (7 * SLOTS);
      p.seen = p.seen * fade + (p.on ? 1 : 0); p.of = p.of * fade + 1;
    }
    for (let i = 0; i < people.length; i++) if (r() < o.churn / (30 * SLOTS)) { gone.add(people[i]!); people[i]!.on = false; people[i] = born(now); }
    if (now === first) for (let i = 0; i < o.files; i++) { const f = new Map<Person, number>(); give(f, scheme.aim, now); files.push(f); }
    const settled = now > first;
    for (const [i, f] of files.entries()) {
      if (lostAt.has(i)) continue;
      let on = 0, count = 0, left = 0;
      for (const [p] of f) { if (gone.has(p)) { if (now - p.heard > SILENT) f.delete(p); continue; } left++; if (p.on) on++; if (now - p.heard <= SILENT) count++; }
      if (left < scheme.need) { lostAt.add(i); continue; }
      if (settled) { if (cut) { allCut++; if (on < scheme.need) badCut++; } else { all++; if (on < scheme.need) bad++; } }
      // Within the hour somebody notices; whoever makes them again must read the file first.
      if (now % 2 === 0 && count <= scheme.repairAt && on >= scheme.need) {
        // No number is left: one of somebody silent is given anew, and theirs is no use when they come back.
        if (f.size + scheme.aim - count > scheme.most) for (const p of [...f.keys()].sort((a, b) => a.heard - b.heard)) { if (f.size + scheme.aim - count <= scheme.most || now - p.heard <= SILENT) break; f.delete(p); }
        const made = give(f, scheme.aim - count, now);
        if (settled) sent += (made + (scheme.need > 1 ? scheme.need : 0)) / scheme.need;
      }
      if (settled && now % SLOTS === 0) { looks++; counted += count / scheme.need; lying += left / scheme.need; }
    }
  }
  return {
    unreadable: bad / all, unreadableCut: allCut ? badCut / allCut : 0, lost: lostAt.size / o.files, room: counted / looks, roomAll: lying / looks,
    traffic: sent / o.files / o.days, on: wasOn / steps / o.people,
  };
}
