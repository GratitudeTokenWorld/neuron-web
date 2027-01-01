/**
 * Who is to keep which slice of a file (slices.ts; docs/research/2027-01-01/pieces.md): the owner's own bookkeeping, as custody.ts → planRepair is for whole copies. Pure.
 *
 * A slice counts once: two people with the same one are one, and so is one person with two (a copy is a distinct failure domain, ARCHITECTURE.md §8.2). Lost ones are not made again
 * one by one, for each costs its maker ten slices of reading: it waits until ten are gone, and makes them together.
 */
import { SLICES_AIM, SLICES_MAX, SLICES_NEEDED, SLICES_REPAIR_AT } from './slices.js';

/** Live slices with which a file no longer depends on its storer: twice what it takes. ASSUMED. */
export const SLICES_SAFE = 2 * SLICES_NEEDED;

export interface SlicePlan {
  /** Holders whose lease lapsed: they no longer count, and keep their number until somebody needs it. */
  drop: string[];
  /** Who gets which slice now. */
  add: Array<{ pub: string; number: number }>;
  live: number;
}

/** Slices that count: the largest set of them, near enough, with no number and no person twice. A person with several counts for the one fewest others have. */
export function countSlices(holders: Iterable<string>, numberOf: (pub: string) => number | undefined, domainOf: (pub: string) => string | undefined): Set<string> {
  const all = [...holders].flatMap(pub => { const number = numberOf(pub), domain = domainOf(pub); return number === undefined || domain === undefined ? [] : [{ pub, number, domain }]; });
  const atNumber = new Map<number, number>(), atDomain = new Map<string, number>();
  for (const h of all) { atNumber.set(h.number, (atNumber.get(h.number) ?? 0) + 1); atDomain.set(h.domain, (atDomain.get(h.domain) ?? 0) + 1); }
  const numbers = new Set<number>(), domains = new Set<string>(), counted = new Set<string>();
  // Who has no alternative first, or one person's second slice would push out somebody else's only one.
  for (const h of all.sort((a, b) => atNumber.get(a.number)! + atDomain.get(a.domain)! - atNumber.get(b.number)! - atDomain.get(b.domain)!)) {
    if (numbers.has(h.number) || domains.has(h.domain)) continue;
    numbers.add(h.number);
    domains.add(h.domain);
    counted.add(h.pub);
  }
  return counted;
}

/**
 * `numbers`: every number this owner ever gave out for the file, the latest last, also to people who are gone: they may come back with it. `placed`: the file had all its slices once, so a few missing ones can wait.
 * `candidates`: in the order of preference.
 */
export function planSlices({ holders, numbers, isLive, candidates, domainOf, placed, aim = SLICES_AIM, repairAt = SLICES_REPAIR_AT }: {
  holders: Iterable<string>; numbers: ReadonlyMap<string, number>; isLive: (pub: string) => boolean; candidates: readonly string[];
  domainOf: (pub: string) => string | undefined; placed: boolean; aim?: number; repairAt?: number;
}): SlicePlan {
  const all = [...holders], there = all.filter(isLive), drop = all.filter(p => !isLive(p));
  const counted = countSlices(there, p => numbers.get(p), domainOf), live = counted.size, add: SlicePlan['add'] = [];
  if (live >= aim || (placed && live > repairAt)) return { drop, add, live };
  const held = new Set(there), domains = new Set([...counted].map(p => domainOf(p)!)), taken = new Set([...counted].map(p => numbers.get(p)!));
  // Numbers nobody has; then those of people who are gone, the longest first.
  const gone = [...numbers].filter(([p]) => !held.has(p)).map(([, n]) => n), once = new Set(numbers.values());
  const free = [...Array.from({ length: SLICES_MAX }, (_, n) => n).filter(n => !once.has(n)), ...new Set(gone)];
  for (const pub of candidates) {
    if (live + add.length >= aim) break;
    const domain = domainOf(pub);
    if (held.has(pub) || domain === undefined || domains.has(domain)) continue;
    // Who had one and is back may still have it: then nothing is sent.
    const before = numbers.get(pub), number = before !== undefined && !taken.has(before) ? before : free.find(n => !taken.has(n));
    if (number === undefined) break;
    domains.add(domain);
    taken.add(number);
    add.push({ pub, number });
  }
  return { drop, add, live };
}

/** A number for each of `pubs` who has none, of those none of `among` has: to be named in a list, before anybody is asked. As many as there are. */
export function numbersFor(pubs: readonly string[], numbers: ReadonlyMap<string, number>, among: readonly string[]): SlicePlan['add'] {
  const taken = new Set(among.flatMap(p => numbers.get(p) ?? [])), once = new Set(numbers.values());
  const free = Array.from({ length: SLICES_MAX }, (_, n) => n).filter(n => !taken.has(n)).sort((a, b) => Number(once.has(a)) - Number(once.has(b)) || a - b);
  return pubs.filter(p => !numbers.has(p)).slice(0, free.length).map((pub, i) => ({ pub, number: free[i]! }));
}

/** Written down when they are asked: the latest last, and only the last one of each number, so there are never more than {@link SLICES_MAX}. */
export function giveNumbers(numbers: Map<string, number>, add: SlicePlan['add']): void {
  for (const { pub, number } of add) {
    for (const [p, n] of numbers) if (n === number) numbers.delete(p);
    numbers.delete(pub);
    numbers.set(pub, number);
  }
}
