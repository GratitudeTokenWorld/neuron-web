/**
 * How full is the network, when what a device offers is only its word? (DECISIONS 2026-12-29 night: near a critical point everybody is asked to
 * offer more; docs/research/2026-12-30/network-fill.md.) Three measures, over what the relays already have each day: the bytes each device was
 * shown to keep (on its owners' lines, and passed), and the space it states.
 *
 *   sum       all that is kept over all that is offered: what anybody would write first
 *   people    the share of persons whose space is as good as full
 *   median    the fill of the device in the middle, each counting as much as it was SHOWN to keep, a person at most `COUNTED_GB`
 *
 * Attacked by a share of the people: `hide` (state 100 times what they have, so that nobody notices a shortage), `feign` (state only what is
 * full, so that others pay more) and `stuff`: hide, and keep a terabyte of made-up files for each other, which needs no disk (they can be
 * computed again when asked) and costs the tenth that is burned, to count for more.
 */

/** What of a person's space counts, in the placing of copies too (network/storage/selection.ts). */
export const CLIP_GB = 1_000;
/** What of a person's kept bytes counts in the median. Less: a rich liar counts less; more: somebody who just came counts less. */
export const COUNTED_GB = 30;

export interface Device { real: number; stated: number; held: number; liar: boolean }

export const bySum = (ds: readonly Device[]): number => ds.reduce((s, d) => s + d.held, 0) / Math.max(1e-9, ds.reduce((s, d) => s + d.stated, 0));
export const byPeople = (ds: readonly Device[], full = 0.9): number => ds.filter(d => d.held >= full * d.stated).length / ds.length;
export function byMedian(ds: readonly Device[], counted = COUNTED_GB): number {
  const xs = ds.map(d => ({ fill: Math.min(1, d.held / Math.max(1e-9, d.stated)), w: Math.min(counted, d.held) })).sort((a, b) => a.fill - b.fill);
  let left = xs.reduce((s, x) => s + x.w, 0) / 2;
  for (const x of xs) if ((left -= x.w) <= 0) return x.fill;
  return 0;
}

export interface Setting {
  people: number;
  /** Of them, who lie. */
  liars: number;
  attack: 'none' | 'hide' | 'feign' | 'stuff';
  counted?: number;
  /** Of the honest people's space, how much is full in the end. */
  target: number;
  /** Of the people, how many leave and are replaced by empty ones in each of the steps in which the files come. */
  churn: number;
}

export interface Reading { truth: number; sum: number; people: number; median: number; liarsHold: number }

const STEPS = 100;

export function run(s: Setting, random: () => number): Reading {
  const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const hides = s.attack === 'hide' || s.attack === 'stuff';
  const born = (liar: boolean): Device => {
    const real = Math.min(20_000, Math.max(5, 50 * Math.exp(1.5 * normal())));   // ASSUMED: half the people offer under 50 GB, a few a server
    return { real, stated: liar && hides ? 100 * real : real, held: 0, liar: liar && s.attack !== 'none' };
  };
  const ds = Array.from({ length: s.people }, (_, i) => born(i < s.liars * s.people));
  // Files come until the honest space is as full as asked; whoever leaves gives theirs back to be placed again.
  for (let step = 1; step <= STEPS; step++) {
    for (let i = 0; i < ds.length; i++) if (random() < s.churn) ds[i] = born(ds[i]!.liar);
    const real = ds.reduce((n, d) => n + d.real, 0);
    let todo = s.target * (step / STEPS) * real - ds.reduce((n, d) => n + d.held, 0);
    // By stated free space, as copies are placed; what a device has no room for goes on to the next round.
    for (let round = 0; round < 50 && todo > 1e-6 * real; round++) {
      const free = ds.map(d => (d.liar && hides && d.held >= d.real ? 0 : Math.min(CLIP_GB, Math.max(0, d.stated - d.held))));   // one that refuses is not asked again
      const all = free.reduce((a, b) => a + b, 0);
      if (all <= 0) break;
      const now = Math.min(todo, all / 4);
      ds.forEach((d, i) => { const got = Math.min(d.real - d.held, now * free[i]! / all); d.held += got; todo -= got; });
    }
  }
  if (s.attack === 'feign') for (const d of ds) if (d.liar) d.stated = d.held;
  const kept = ds.reduce((n, d) => n + d.held, 0), truth = kept / ds.reduce((n, d) => n + d.real, 0);
  if (s.attack === 'stuff') for (const d of ds) if (d.liar) { d.held = CLIP_GB; d.stated = 100 * CLIP_GB; }
  return { truth, sum: bySum(ds), people: byPeople(ds), median: byMedian(ds, s.counted), liarsHold: ds.filter(d => d.liar).reduce((n, d) => n + d.held, 0) / ds.reduce((n, d) => n + d.held, 0) };
}
