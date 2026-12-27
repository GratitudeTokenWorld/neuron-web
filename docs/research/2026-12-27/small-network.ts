// Ten copies in a small network with the proposed placement rule. DERIVED from placement.ts's ASSUMED places and sizes; 200 networks each.
import { km, network, rng, spread } from '../../../src/engine/sim/placement';
for (const n of [3, 5, 10, 20, 30, 50, 100, 300]) {
  let copies = 0, near = 0, all = 0, fail = 0, k = 0; const T = n > 60 ? 40 : 200;
  for (let t = 0; t < T; t++) { const r = rng(t + 1), ds = network(n, r);
    for (let f = 0; f < 5; f++) { const at = spread(8)(ds, 10, 1, r); copies += at.length; k++; for (const d of at) { all++; if (at.some(x => x !== d && km(x, d) < 1000)) near++; }
      const c = new Map<string, number>(); for (const d of at) c.set(d.place.area, (c.get(d.place.area) ?? 0) + 1); if (Math.max(...c.values()) > at.length / 2) fail++; } }
  console.log(`${String(n).padStart(3)} devices: ${(copies / k).toFixed(1)} copies per file, ${Math.round(100 * near / all)} % of copies have another within 1,000 km, ${Math.round(100 * fail / k)} % of files mostly on one continent, checkers outside the holder: ${Math.min(3, n - 1)} of 3`);
}
