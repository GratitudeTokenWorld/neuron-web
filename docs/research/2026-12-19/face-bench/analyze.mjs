// Summarise a run.sh output directory: node analyze.mjs out > out/summary.json
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] || 'out';
const lines = (f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const r2 = (v) => +v.toFixed(2);
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.ceil(0.5 * s.length) - 1] : null; };
const p95 = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.ceil(0.95 * s.length) - 1] : null; };

const out = {};
const stages = JSON.parse(fs.readFileSync(path.join(dir, 'stages.json'), 'utf8'));
out.stages = {
  info: stages.info, maxRssMB: stages.maxRssMB, jpegQ80Bytes: stages.jpegQ80Bytes,
  table: stages.results.map((s) => ({ stage: s.stage, n: s.n, median: s.median, p95: s.p95, mean: s.mean, cpuCoreFrac: s.cpuCoreFrac, leaked: s.leakedTensors })),
};

function sysSummary(tag) {
  const f = `sys-${tag}.jsonl`;
  if (!fs.existsSync(path.join(dir, f))) return null;
  const rows = lines(f).filter((r) => r.ts);
  const aborts = lines(f).filter((r) => r.abort);
  const win = [];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    const tot = (k) => b[k] - a[k];
    const total = ['user', 'nice', 'sys', 'idle', 'iowait', 'irq', 'softirq', 'steal'].reduce((s, k) => s + tot(k), 0);
    if (total <= 0) continue;
    win.push({ t: b.ts - rows[0].ts, busy: (total - tot('idle') - tot('iowait') - tot('steal')) / total, steal: tot('steal') / total, idle: tot('idle') / total });
  }
  const span = rows.length ? rows[rows.length - 1].ts - rows[0].ts : 0;
  const first = win.filter((w) => w.t <= 60), last = win.filter((w) => w.t > span - 60);
  const avg = (a, k) => (a.length ? r2(100 * a.reduce((s, w) => s + w[k], 0) / a.length) : null);
  const relay = rows.map((r) => r.relayInfo.split(' ')).map(([code, t]) => ({ code, ms: 1000 * Number(t) }));
  return {
    samples: rows.length, spanS: span, aborts,
    busyPct: { all: avg(win, 'busy'), firstMin: avg(first, 'busy'), lastMin: avg(last, 'busy') },
    stealPct: { all: avg(win, 'steal'), firstMin: avg(first, 'steal'), lastMin: avg(last, 'steal'), maxWindow: win.length ? r2(100 * Math.max(...win.map((w) => w.steal))) : null },
    minAvailMB: Math.min(...rows.map((r) => r.availMB)), maxBenchRssMB: Math.max(...rows.map((r) => r.benchRssMB)),
    maxLoad1: Math.max(...rows.map((r) => r.load1)),
    relayInfo: { n: relay.length, non200: relay.filter((x) => x.code !== '200').length, medianMs: r2(med(relay.map((x) => x.ms))), p95Ms: r2(p95(relay.map((x) => x.ms))), maxMs: r2(Math.max(...relay.map((x) => x.ms))) },
  };
}
out.sys = { stages: sysSummary('stages') };

for (const tag of fs.readdirSync(dir).filter((f) => /^check-c\d+-p\d+\.jsonl$/.test(f)).map((f) => f.match(/^check-(c\d+)-/)[1]).filter((v, i, a) => a.indexOf(v) === i)) {
  const recs = fs.readdirSync(dir).filter((f) => f.startsWith(`check-${tag}-p`) && f.endsWith('.jsonl')).flatMap((f) => lines(f));
  const ends = recs.filter((r) => r.kind === 'end');
  const wins = recs.filter((r) => r.kind === 'win');
  const dur = Math.max(...ends.map((e) => e.seconds));
  const ids = [...new Set(wins.map((w) => w.id))];
  const perCheck = ids.map((id) => {
    const w = wins.filter((x) => x.id === id);
    const fpsOf = (a) => (a.length ? r2(a.reduce((s, x) => s + x.frames, 0) / (a.length * 10)) : null);
    const e = ends.find((x) => x.id === id);
    return { id, fpsAll: e?.fps, fpsFirstMin: fpsOf(w.filter((x) => x.tS <= 60)), fpsLastMin: fpsOf(w.filter((x) => x.tS > dur - 60)), latMedian: e?.lat.median, latP95: e?.lat.p95, frames: e?.frames };
  });
  const sum = (k) => r2(perCheck.reduce((s, c) => s + (c[k] ?? 0), 0));
  const procWins = wins.filter((w) => w.mem);
  out[tag] = {
    checks: ids.length, processes: new Set(wins.map((w) => w.id.split('.')[0])).size, durationS: dur,
    boxFps: { all: sum('fpsAll'), firstMin: sum('fpsFirstMin'), lastMin: sum('fpsLastMin') },
    perCheck,
    procCpuCoreFrac: { median: r2(med(procWins.map((w) => w.procCpuCoreFrac))) },
    maxProcRssMB: Math.max(...procWins.map((w) => w.mem.rss), ...ends.map((e) => e.maxRssMB)),
    sys: sysSummary(tag),
  };
}
for (const f of ['pm2-before.jsonl', 'pm2-after.jsonl']) out[f.replace('.jsonl', '')] = fs.existsSync(path.join(dir, f)) ? lines(f) : null;
console.log(JSON.stringify(out, null, 1));
