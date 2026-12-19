// Simulated judged checks: frames arrive at FPS with ONE frame in flight per
// check (the next is accepted no earlier than the camera cadence and no earlier
// than the previous verdict), each decoded + detected (320) + 68 landmarks;
// every DESC_EVERY-th frame of a check also computes a descriptor (capture).
// CHECKS > 1 multiplexes that many checks onto this one process (one detection
// thread serving several checks; used where one process per check would not
// fit in RAM next to the live relay). Emits one JSON line per check per
// WINDOW_S window: achieved fps, latency, process CPU, memory.
// Usage: node check-sim.mjs   (env: FPS=10 DURATION_S=300 ID=1 CHECKS=1 DESC_EVERY=40 WINDOW_S=10; FPS=0 = back to back)
import { init, synthFrame, encodeJpeg, decodeSharp, detect, landmarks, descriptor, stats } from './common.mjs';

const FPS = Number(process.env.FPS ?? 10);
const DURATION_S = Number(process.env.DURATION_S ?? 300);
const ID = process.env.ID ?? '1';
const CHECKS = Number(process.env.CHECKS ?? 1);
const DESC_EVERY = Number(process.env.DESC_EVERY ?? 40);
const WINDOW_S = Number(process.env.WINDOW_S ?? 10);
const interval = FPS > 0 ? 1000 / FPS : 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const memMB = () => Object.fromEntries(Object.entries(process.memoryUsage()).map(([k, v]) => [k, Math.round(v / 1048576)]));

const info = await init();
const pool = await Promise.all(Array.from({ length: 8 }, (_, i) => encodeJpeg(synthFrame(i + 1, 4), 80)));
// Warm-up outside the measured span (first inference compiles kernels).
for (let i = 0; i < 5; i++) { const t = await decodeSharp(pool[i]); await detect(t, 320); await landmarks(t); await descriptor(t); t.dispose(); }
console.log(JSON.stringify({ id: ID, kind: 'start', fps: FPS, seconds: DURATION_S, checks: CHECKS, descEvery: DESC_EVERY, info, wallStart: Date.now() }));

const start = performance.now();
let cpu0 = process.cpuUsage(), cpuWin0 = start;

async function runCheck(cid) {
  let next = performance.now() + (interval * cid) / CHECKS;   // stagger the cadence
  let frameNo = 0, winStart = start, lat = [];
  const allLat = [];
  while (performance.now() - start < DURATION_S * 1000) {
    const now = performance.now();
    if (now < next) await sleep(next - now);
    const t0 = performance.now();
    const t = await decodeSharp(pool[(frameNo + cid) % pool.length]);
    try {
      await detect(t, 320);
      await landmarks(t);
      if (DESC_EVERY > 0 && frameNo % DESC_EVERY === 0) await descriptor(t);
    } finally { t.dispose(); }
    const t1 = performance.now();
    lat.push(t1 - t0); allLat.push(t1 - t0);
    frameNo++;
    next = Math.max(t0 + interval, t1);
    if (t1 - winStart >= WINDOW_S * 1000) {
      const wall = t1 - winStart;
      const line = {
        id: `${ID}.${cid}`, kind: 'win', tS: +((t1 - start) / 1000).toFixed(1), frames: lat.length,
        fps: +(lat.length / (wall / 1000)).toFixed(2), lat: stats(lat),
      };
      if (cid === 0) {   // process-wide figures once per window
        const cpu = process.cpuUsage(cpu0);
        line.procCpuCoreFrac = +(((cpu.user + cpu.system) / 1000) / (t1 - cpuWin0)).toFixed(3);
        line.mem = memMB();
        cpu0 = process.cpuUsage(); cpuWin0 = t1;
      }
      console.log(JSON.stringify(line));
      winStart = t1; lat = [];
    }
  }
  const total = (performance.now() - start) / 1000;
  return { id: `${ID}.${cid}`, kind: 'end', seconds: +total.toFixed(1), frames: allLat.length, fps: +(allLat.length / total).toFixed(2), lat: stats(allLat) };
}

const ends = await Promise.all(Array.from({ length: CHECKS }, (_, c) => runCheck(c)));
for (const e of ends) console.log(JSON.stringify({ ...e, maxRssMB: Math.round(process.resourceUsage().maxRSS / 1024) }));
