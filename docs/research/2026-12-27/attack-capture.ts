// Placement capture by liars: m attacker devices (m humans) declare F GB free and a chosen zone. ASSUMED inputs; DERIVED outputs.
import { PLACES, network, rng, spread, type Device } from '../../../src/engine/sim/placement';
const remote = ['Australia/Sydney', 'Africa/Johannesburg', 'America/Sao_Paulo', 'America/Bogota', 'Asia/Tokyo', 'Asia/Jakarta', 'America/Los_Angeles', 'Africa/Lagos', 'Asia/Kolkata', 'Europe/Moscow'];
function run(m: number, F: number, cap: number, zones: string[], seed = 1) {
  const rand = rng(seed), honest = network(1000, rand);
  const att: Device[] = Array.from({ length: m }, (_, i) => { const p = PLACES.find(x => x.zone === zones[i % zones.length])!; return { place: p, lat: p.lat, lon: p.lon, offered: F, used: 0 }; });
  const all = [...honest, ...att];
  // a cap on the weight: emulate by clamping offered for the draw (free = min(offered,cap) - used)
  const view = all.map(d => ({ d, v: { ...d, offered: Math.min(d.offered, cap) } as Device }));
  const files = 1500; let onAtt = 0, majority = 0;
  for (let f = 0; f < files; f++) {
    for (const x of view) { x.v.offered = Math.min(x.d.offered - x.d.used, cap); x.v.used = 0; }  // weight = min(free, cap); liars are charged for what they get but declare huge offers
    const at = spread(8)(view.map(x => x.v), 10, 5, rand);
    let a = 0;
    for (const v of at) { const d = view.find(x => x.v === v)!.d; if (att.includes(d)) a++; d.used += 5; }
    onAtt += a; if (a >= 5) majority++;
  }
  const honestFree = honest.reduce((s, d) => s + Math.min(d.offered, cap), 0);
  return { m, F, cap, declaredShare: +(m * Math.min(F, cap) / (honestFree + m * Math.min(F, cap))).toFixed(3), copiesOnLiars: +(onAtt / files / 10).toFixed(3), filesHalfOnLiars: +(majority / files).toFixed(3) };
}
for (const [m, F, cap, z] of [[10, 4000, Infinity, remote], [10, 40000, Infinity, remote], [10, 40000, Infinity, ['Europe/Berlin']], [10, 4000, 4000, remote], [10, 40000, 1000, remote], [10, 40000, 100, remote], [30, 40000, 100, remote]] as const)
  console.log(JSON.stringify(run(m, F, cap, [...z])));
