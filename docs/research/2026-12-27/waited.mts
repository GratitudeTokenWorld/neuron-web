// Which evidence of waiting can a picker use? Same network as src/engine/sim/placement.ts. DERIVED.
// Run from the repository: npx tsx docs/research/2026-12-27/waited.mts (about a minute)
import { network, rng, km, PLACES } from '../../../src/engine/sim/placement.ts';
type D = { lat: number; lon: number; offered: number; used: number; since?: number; ring?: boolean; place: any };
const free = (d: D) => d.offered - d.used;
const drawBy = (xs: D[], w: (d: D) => number, rand: () => number) => { let t = 0; for (const x of xs) t += w(x); let r = rand() * t; for (const x of xs) { r -= w(x); if (r < 0) return x; } return xs[xs.length - 1]!; };
type Mode = 'none' | 'global' | 'stated' | 'own' | 'own-far' | 'emptiest';
function pick(ds: D[], mode: Mode, mine: Map<D, number>, now: number, rand: () => number, lie: boolean, near = 0.5) {
  const stated = (d: D) => lie && d.ring ? d.offered : free(d);          // a liar states an empty disk
  const left = ds.filter(d => free(d) >= 1), out: D[] = [];
  while (out.length < 10 && left.length) {
    const seen = new Set<D>(); for (let i = 0; i < 16; i++) seen.add(drawBy(left, stated, rand));
    const far = [...seen].map(c => ({ c, km: out.length ? Math.min(...out.map(x => km(x, c))) : 0 }));
    const most = Math.max(...far.map(x => x.km));
    const score = (x: { c: D; km: number }) => {
      const c = x.c;
      switch (mode) {
        case 'none': return x.km;
        case 'global': return (now - (c.since ?? 0)) * free(c);
        case 'stated': return lie && c.ring ? Infinity : (now - (c.since ?? 0)) * free(c);
        case 'own': return (now - (mine.get(c) ?? 0)) * stated(c);
        case 'own-far': return -(mine.get(c) ?? -1) * 1e9 + x.km;          // never given by me first, then the farthest
        case 'emptiest': return stated(c) / c.offered;
      }
    };
    const pool = mode === 'none' ? far : far.filter(x => x.km >= near * most);
    const best = pool.reduce((a, x) => score(x) > score(a) ? x : a).c;
    left.splice(left.indexOf(best), 1); best.since = now; mine.set(best, now); out.push(best);
  }
  return out;
}
function run(mode: Mode, o: { ring?: number; lie?: boolean; owners: number; files: number; seed: number }) {
  const rand = rng(o.seed), ds: D[] = network(1000 - (o.ring ?? 0), rand), owners = Array.from({ length: o.owners }, () => new Map<D, number>());
  let got = 0, half = 0, apart = 0, one = 0, n = 0, wait = 0;
  for (let f = 1; f <= o.files; f++) {
    if (o.ring && f === Math.floor(o.files / 2)) for (let i = 0; i < o.ring; i++) { const p = PLACES[i % PLACES.length]; ds.push({ place: p, lat: p.lat, lon: p.lon, offered: 1000, used: 0, since: f, ring: true }); }
    const at = pick(ds, mode, owners[Math.floor(rand() * o.owners)]!, f, rand, !!o.lie);
    for (const d of at) d.used += 1;
    if (f < o.files / 2) continue;
    n++; const r = at.filter(d => d.ring).length; got += r / 10; if (r >= 5) half++;
    apart += at.reduce((a, d) => a + Math.min(...at.filter(x => x !== d).map(x => km(x, d))), 0) / at.length;
    const by = new Map<string, number>(); for (const d of at) by.set(d.place.area, (by.get(d.place.area) ?? 0) + 1); if (Math.max(...by.values()) > 5) one++;
  }
  // How long ago the honest devices last got a file, in files, the worst twentieth of those with room.
  const last = ds.filter(d => !d.ring && free(d) >= 1).map(d => o.files - (d.since ?? 0)).sort((a, b) => a - b);
  const fill = (xs: D[]) => 100 * xs.reduce((a, d) => a + d.used, 0) / xs.reduce((a, d) => a + d.offered, 0);
  return { apart: Math.round(apart / n), one: (100 * one / n).toFixed(1), small: fill(ds.filter(d => !d.ring && d.offered < 100)).toFixed(0), server: fill(ds.filter(d => !d.ring && d.offered >= 1000)).toFixed(0), p95wait: last[Math.floor(last.length * 0.95)], longest: last[last.length - 1], ringCopies: (100 * got / n).toFixed(0), ringHalf: (100 * half / n).toFixed(0) };
}
for (const mode of ['none', 'global', 'own', 'own-far', 'emptiest', 'stated'] as Mode[]) {
  console.log(mode.padEnd(9), 'honest', JSON.stringify(run(mode, { owners: 300, files: 5000, seed: 1 })));
  console.log(mode.padEnd(9), 'ring lies', JSON.stringify(run(mode, { owners: 300, files: 5000, seed: 1, ring: 50, lie: true })));
}
