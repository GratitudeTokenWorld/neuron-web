/**
 * Measures the judge's detector cost (D14) where it runs: per-frame time at
 * each input size, worker CPU and memory, and a digest of the outputs so two
 * boxes can be compared for determinism (a checker re-judges frames the judge
 * analysed — if the detectors disagree, honest people fail).
 *
 *   npx tsx scripts/judge-bench.mts <frame.jpg> [more.jpg …]
 *
 * Frames must already be ≤ 640×1280 JPEGs (what a client streams). Starts its
 * own one-worker pool beside the relay, so the numbers include the relay's
 * memory pressure as it really is. CPU and RSS come from /proc (Linux only).
 */
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { JudgePool } from '../relay/judge/pool.js';
import type { Analysis } from '../relay/judge/analyzer.js';

const paths = process.argv.slice(2);
if (!paths.length) { console.error('usage: judge-bench.mts <frame.jpg> …'); process.exit(2); }
const frames = paths.map(p => new Uint8Array(readFileSync(p)));

const TICK = 100; // USER_HZ on Linux
function procStat(pid: number): { cpuMs: number; rssMb: number; hwmMb: number } | null {
  if (!existsSync(`/proc/${pid}/stat`)) return null;
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const cpuMs = ((Number(f[11]) + Number(f[12])) / TICK) * 1000;
  const st = readFileSync(`/proc/${pid}/status`, 'utf8');
  const kb = (k: string) => Number(st.match(new RegExp(`${k}:\\s+(\\d+)`))?.[1] ?? 0) / 1024;
  return { cpuMs, rssMb: kb('VmRSS'), hwmMb: kb('VmHWM') };
}

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]!;
const round = (x: number) => Math.round(x * 1e4) / 1e4;
function digestOf(out: Analysis[]): string {
  const h = createHash('sha256');
  for (const a of out) {
    h.update(JSON.stringify(a ? { c: a.count, p: a.pts?.map(q => [round(q.x), round(q.y)]), d: a.descriptor?.map(round) } : null));
  }
  return h.digest('hex').slice(0, 16);
}

const t0 = performance.now();
const pool = await JudgePool.start(1, () => {});
const startMs = performance.now() - t0;
const pid = pool.pids[0]!;
console.log(`worker ready in ${startMs.toFixed(0)} ms; after load: ${JSON.stringify(procStat(pid))}`);
for (let i = 0; i < 5; i++) await pool.analyze(frames[i % frames.length]!, 320, true);   // warm-up (first-call compile)

async function phase(name: string, n: number, inputSize: number, withDescriptor: boolean) {
  const before = procStat(pid);
  const times: number[] = [];
  const out: Analysis[] = [];
  const w0 = performance.now();
  for (let i = 0; i < n; i++) {
    const s = performance.now();
    out.push(await pool.analyze(frames[i % frames.length]!, inputSize, withDescriptor));
    times.push(performance.now() - s);
  }
  const wall = performance.now() - w0;
  const after = procStat(pid);
  const faces = out.filter(a => a && a.count >= 1).length;
  console.log(`${name}: n=${n} median=${pct(times, 0.5).toFixed(1)}ms p95=${pct(times, 0.95).toFixed(1)}ms `
    + `fps=${(n / (wall / 1000)).toFixed(1)} faces=${faces}/${n}`
    + (before && after ? ` workerCpu/frame=${((after.cpuMs - before.cpuMs) / n).toFixed(1)}ms rss=${after.rssMb.toFixed(0)}MB peak=${after.hwmMb.toFixed(0)}MB` : '')
    + ` digest=${digestOf(out.slice(0, frames.length))}`);
}

await phase('detect+landmarks @320', 200, 320, false);
await phase('detect+landmarks @224', 200, 224, false);
await phase('detect+landmarks+descriptor @320', 60, 320, true);
console.log(`final: ${JSON.stringify(procStat(pid))}; relay-side bench process rss=${(process.memoryUsage().rss / 1048576).toFixed(0)}MB`);
await pool.close();
process.exit(0);
