/**
 * Where copies go (Lucian, 2026-12-27: even geographic spread first, then the most free space, and a popular file's
 * extra copies where its demand is). Compares placement rules on a modelled network.
 *
 * ASSUMED: the places and their shares (rough internet population), the device sizes, positions within ~400 km of a
 * place. Everything returned is DERIVED from them: it ranks rules, it predicts no real network.
 */

export interface Place { zone: string; area: string; lat: number; lon: number; share: number }

/** Shares are rough and only their order of magnitude matters. */
export const PLACES: readonly Place[] = [
  ['Europe/London', 'EU', 51.5, -0.1, 3], ['Europe/Paris', 'EU', 48.9, 2.4, 3], ['Europe/Berlin', 'EU', 52.5, 13.4, 4],
  ['Europe/Madrid', 'EU', 40.4, -3.7, 2], ['Europe/Rome', 'EU', 41.9, 12.5, 2], ['Europe/Bucharest', 'EU', 44.4, 26.1, 2],
  ['Europe/Stockholm', 'EU', 59.3, 18.1, 1], ['Europe/Moscow', 'EU', 55.8, 37.6, 3],
  ['America/New_York', 'NA', 40.7, -74, 5], ['America/Chicago', 'NA', 41.9, -87.6, 3], ['America/Los_Angeles', 'NA', 34.1, -118.2, 3],
  ['America/Mexico_City', 'NA', 19.4, -99.1, 3], ['America/Sao_Paulo', 'SA', -23.6, -46.6, 5], ['America/Bogota', 'SA', 4.7, -74.1, 2],
  ['Africa/Lagos', 'AF', 6.5, 3.4, 4], ['Africa/Cairo', 'AF', 30, 31.2, 3], ['Africa/Johannesburg', 'AF', -26.2, 28, 1],
  ['Asia/Kolkata', 'AS', 22.6, 80, 17], ['Asia/Shanghai', 'AS', 31.2, 121.5, 19], ['Asia/Jakarta', 'AS', -6.2, 106.8, 6],
  ['Asia/Tokyo', 'AS', 35.7, 139.7, 3], ['Asia/Dubai', 'AS', 25.2, 55.3, 3], ['Australia/Sydney', 'OC', -33.9, 151.2, 1],
].map(([zone, area, lat, lon, share]) => ({ zone, area, lat, lon, share }) as Place);

export interface Device {
  place: Place; lat: number; lon: number; offered: number; used: number;
  /** When it last got a file, or joined: its place in the line (`line`). */
  since?: number;
  /** What it got lately, a count that halves (`least`). */
  got?: number; gotAt?: number;
  /** One of a group that joined to get whole files among themselves (`ringCapture`). */
  ring?: boolean;
  /** Says it has waited for ever, whatever it got (`ringCapture` with `lie`). */
  liar?: boolean;
}

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}

export function km(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = Math.PI / 180, s = Math.sin((b.lat - a.lat) * r / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin((b.lon - a.lon) * r / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(s)));
}

function draw<T>(xs: readonly T[], weight: (x: T) => number, rand: () => number): T | undefined {
  let total = 0;
  for (const x of xs) total += weight(x);
  if (total <= 0) return undefined;
  let r = rand() * total;
  for (const x of xs) { r -= weight(x); if (r < 0) return x; }
  return undefined;
}

/** 80 % small devices (10-50 GB), 15 % computers (100-500), 5 % servers (1-4 TB). ASSUMED. */
export function network(n: number, rand: () => number): Device[] {
  return Array.from({ length: n }, () => {
    const place = draw(PLACES, p => p.share, rand)!, k = rand();
    const offered = k < 0.8 ? 10 + 40 * rand() : k < 0.95 ? 100 + 400 * rand() : 1000 + 3000 * rand();
    return { place, lat: place.lat + (rand() - 0.5) * 7, lon: place.lon + (rand() - 0.5) * 7, offered, used: 0 };
  });
}

export type Rule = (devices: readonly Device[], copies: number, size: number, rand: () => number) => Device[];
const free = (d: Device) => d.offered - d.used;

/** The app until 2026-12-29: one per time zone in turn, by offered space up to 100 GB. */
export const today: Rule = (ds, copies, size, rand) => {
  const zones = new Map<string, Device[]>();
  for (const d of ds) if (free(d) >= size) (zones.get(d.place.zone) ?? zones.set(d.place.zone, []).get(d.place.zone)!).push(d);
  const groups = [...zones.values()].sort(() => rand() - 0.5), out: Device[] = [];
  while (out.length < copies) {
    const before = out.length;
    for (const g of groups) {
      if (out.length >= copies) break;
      const d = draw(g.filter(x => !out.includes(x)), x => Math.min(x.offered, 100), rand);
      if (d) out.push(d);
    }
    if (out.length === before) break;
  }
  return out;
};

/** The most free space first, wherever it is. */
export const mostFree: Rule = (ds, copies, size) =>
  ds.filter(d => free(d) >= size).sort((a, b) => free(b) - free(a)).slice(0, copies);

/** Geography alone: every copy as far as possible from the others. */
export const farthest: Rule = (ds, copies, size, rand) => spread(Infinity)(ds, copies, size, rand);

/**
 * The app (network/storage/selection.ts → pickSpread, with 16). Lucian's order made into one rule: for each copy, draw `d` devices by FREE space and keep the one farthest from the
 * copies already placed. `d` is the balance: 1 = free space only, all = geography only.
 */
export const spread = (d: number): Rule => (ds, copies, size, rand) => {
  const pool = ds.filter(x => free(x) >= size), out: Device[] = [];
  while (out.length < copies) {
    const left = pool.filter(x => !out.includes(x));
    if (!left.length) break;
    let best: Device | undefined, far = -1;
    const tries = out.length === 0 ? 1 : Math.min(d, left.length);
    for (let i = 0; i < tries; i++) {
      const c = d >= left.length && out.length ? left[i]! : draw(left, free, rand)!;
      const near = out.length ? Math.min(...out.map(o => km(o, c))) : 0;
      if (near > far) { far = near; best = c; }
    }
    out.push(best!);
  }
  return out;
};

/**
 * First in, first out, under the even spread and the free space (Lucian, 2026-12-28): for each copy draw `d` devices by
 * free space, keep those at least `near` times as far as the farthest of them, and of these the one that has waited
 * longest gets it. `near` 1 is `spread`. Waiting is counted times the free space: a server is due more often than a
 * phone, and by plain waiting the small devices fill up twice as fast (`space` false).
 */
export function queued(d = 16, near = 0.5, space = true): Rule {
  let now = 0;
  const waited = (x: Device) => x.liar ? Infinity : (now - (x.since ?? 0)) * (space ? free(x) : 1);
  return (ds, copies, size, rand) => {
    now++;
    const left = ds.filter(x => free(x) >= size), out: Device[] = [];
    while (out.length < copies && left.length) {
      const seen = new Set<Device>();
      for (let i = 0; i < d; i++) seen.add(draw(left, free, rand)!);
      const far = [...seen].map(c => ({ c, km: out.length ? Math.min(...out.map(x => km(x, c))) : 0 }));
      const most = Math.max(...far.map(x => x.km));
      const best = far.filter(x => x.km >= near * most).reduce((a, x) => waited(x.c) > waited(a.c) ? x : a).c;
      left.splice(left.indexOf(best), 1);
      best.since = now;
      out.push(best);
    }
    return out;
  };
}

/**
 * The app (network/storage/selection.ts → pickSpread; engine/content/intake.ts): `queued` with a line others keep. Of the drawn that are far enough, the one
 * that got least lately for its free space, in steps of `step`; within a step the farthest. `halfLife` in files placed. A `liar` hides what it got.
 */
export function least(halfLife = 700, d = 16, near = 0.5, step = 0.05, top = 4): Rule {
  let now = 0;
  const load = (x: Device) => (x.liar ? 0 : Math.floor((x.got ?? 0) * 0.5 ** ((now - (x.gotAt ?? 0)) / halfLife) / free(x) / step));
  return (ds, copies, size, rand) => {
    now++;
    const left = ds.filter(x => free(x) >= size), out: Device[] = [];
    while (out.length < copies && left.length) {
      const seen = new Set<Device>();
      for (let i = 0; i < d; i++) seen.add(draw(left, free, rand)!);
      const far = [...seen].map(c => ({ c, load: load(c), km: out.length ? Math.min(...out.map(x => km(x, c))) : 0 }));
      const most = Math.max(...far.map(x => x.km));
      const best = far.filter(x => x.km >= near * most).sort((a, b) => b.km - a.km).slice(0, top).reduce((a, x) => (x.load < a.load || (x.load === a.load && x.km > a.km) ? x : a)).c;
      left.splice(left.indexOf(best), 1);
      best.got = (best.got ?? 0) * 0.5 ** ((now - (best.gotAt ?? 0)) / halfLife) + size;
      best.gotAt = now;
      out.push(best);
    }
    return out;
  };
}

/**
 * The line alone: of the `head` devices that waited longest (times their free space, unless `space` is false) the one
 * farthest from the copies already placed. Kept because it was measured and is worse: see the test.
 */
export function line(o: { head?: number; space?: boolean } = {}): Rule {
  let now = 0;
  return (ds, copies, size) => {
    now++;
    const out: Device[] = [], turn = (d: Device) => (now - (d.since ?? 0)) * (o.space === false ? 1 : free(d));
    const left = ds.filter(x => free(x) >= size).map(d => ({ d, t: turn(d) })).sort((a, b) => b.t - a.t).map(x => x.d);
    while (out.length < copies && left.length) {
      const near = (c: Device) => Math.min(...out.map(x => km(x, c)));
      const best = out.length ? left.slice(0, o.head ?? 8).reduce((a, c) => near(c) > near(a) ? c : a) : left[0]!;
      left.splice(left.indexOf(best), 1);
      best.since = now;
      out.push(best);
    }
    return out;
  };
}

/**
 * A group of `ring` devices among `devices`, joining together in the middle of the run, one in each place in turn, each
 * offering 1 TB. Of the files placed after that: the share of all copies the group got, and of files where it got at
 * least half, or all, of the copies (such a file needs no real copy anywhere).
 */
export function ringCapture(rule: Rule, o: { devices?: number; ring?: number; files?: number; size?: number; seed?: number; lie?: boolean } = {}): { copies: number; half: number; all: number } {
  const { devices = 1000, ring = 20, files = 3000, size = 1, seed = 1 } = o;
  const rand = rng(seed), ds = network(devices - ring, rand);
  let got = 0, half = 0, all = 0;
  for (let f = 0; f < files * 2; f++) {
    if (f === files) for (let i = 0; i < ring; i++) {
      const place = PLACES[i % PLACES.length]!;
      ds.push({ place, lat: place.lat, lon: place.lon, offered: 1000, used: 0, since: f, ring: true, liar: o.lie });
    }
    const at = rule(ds, 10, size, rand);
    for (const d of at) d.used += size;
    if (f < files) continue;
    const n = at.filter(d => d.ring).length;
    got += n / 10; if (n >= 5) half++; if (n === 10) all++;
  }
  return { copies: got / files, half: half / files, all: all / files };
}

export interface PlacementResult {
  /** Mean distance between a copy and the nearest other copy of its file. */
  apartKm: number;
  /** Mean distance from a person anywhere to the nearest copy. */
  readerKm: number;
  /** Files with more than half their copies on one continent. */
  oneContinent: number;
  /** Share of offered space in use: small devices and servers, and the fullest and emptiest continent. */
  fillSmall: number; fillServer: number; fillMostArea: number; fillLeastArea: number;
  placed: number;
}

/** Fill `target` of the offered space with files of `size` GB, ten copies each. */
export function fillNetwork(rule: Rule, o: { devices?: number; copies?: number; size?: number; target?: number; seed?: number } = {}): PlacementResult {
  const { devices = 2000, copies = 10, size = 5, target = 0.5, seed = 1 } = o;
  const rand = rng(seed), ds = network(devices, rand), files = Math.floor(ds.reduce((a, d) => a + d.offered, 0) * target / size / copies);
  let apart = 0, reader = 0, one = 0, placed = 0;
  for (let f = 0; f < files; f++) {
    const at = rule(ds, copies, size, rand);
    for (const d of at) d.used += size;
    placed += at.length;
    apart += at.reduce((a, d) => a + Math.min(...at.filter(x => x !== d).map(x => km(x, d))), 0) / at.length;
    const who = draw(PLACES, p => p.share, rand)!;
    reader += Math.min(...at.map(d => km(d, who)));
    const by = new Map<string, number>();
    for (const d of at) by.set(d.place.area, (by.get(d.place.area) ?? 0) + 1);
    if (Math.max(...by.values()) > copies / 2) one++;
  }
  const fill = (xs: Device[]) => xs.reduce((a, d) => a + d.used, 0) / xs.reduce((a, d) => a + d.offered, 0);
  const areas = [...new Set(PLACES.map(p => p.area))].map(a => fill(ds.filter(d => d.place.area === a)));
  return {
    apartKm: apart / files, readerKm: reader / files, oneContinent: one / files,
    fillSmall: fill(ds.filter(d => d.offered < 100)), fillServer: fill(ds.filter(d => d.offered >= 1000)),
    fillMostArea: Math.max(...areas), fillLeastArea: Math.min(...areas), placed: placed / (files * copies),
  };
}

/** A popular file: `share` of its readers live in one place, the rest anywhere. */
export interface HotFile { hot: string; share: number; copies: number }

/**
 * Extra copies by heat: each goes to the place whose readers have the most reads per copy near them, and there to a
 * device drawn by free space. The first ten are placed by `spread` and never moved, so a cold day keeps the spread.
 */
export function heatCopies(ds: readonly Device[], base: readonly Device[], h: HotFile, rand: () => number): Device[] {
  const all = PLACES.reduce((a, p) => a + p.share, 0);
  const out = [...base], heat = PLACES.map(p => ({ p, reads: (1 - h.share) * p.share / all + (p.zone === h.hot ? h.share : 0) }));
  const nearCopies = (p: Place) => out.filter(d => d.place === p).length;
  while (out.length < h.copies) {
    const at = heat.reduce((b, x) => x.reads / (nearCopies(x.p) + 1) > b.reads / (nearCopies(b.p) + 1) ? x : b);
    const d = draw(ds.filter(x => x.place === at.p && !out.includes(x)), x => Math.max(0, free(x)), rand);
    if (!d) { at.reads = 0; if (heat.every(x => x.reads === 0)) break; continue; }
    out.push(d);
  }
  return out;
}

/** Readers use the least busy copy within 1,500 km of the nearest one. Returns the mean distance and the busiest copy's load over the mean. */
export function serve(copies: readonly Device[], h: HotFile, reads: number, rand: () => number): { readerKm: number; busiest: number } {
  const load = new Map<Device, number>(copies.map(d => [d, 0]));
  let total = 0;
  for (let i = 0; i < reads; i++) {
    const p = rand() < h.share ? PLACES.find(x => x.zone === h.hot)! : draw(PLACES, x => x.share, rand)!;
    const ds = copies.map(d => ({ d, far: km(d, p) })), near = Math.min(...ds.map(x => x.far));
    const best = ds.filter(x => x.far <= near + 1500).reduce((a, x) => load.get(x.d)! < load.get(a.d)! ? x : a);
    load.set(best.d, load.get(best.d)! + 1);
    total += best.far;
  }
  return { readerKm: total / reads, busiest: Math.max(...load.values()) / (reads / copies.length) };
}
