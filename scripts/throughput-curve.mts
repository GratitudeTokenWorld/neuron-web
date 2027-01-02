/**
 * How many bytes a throughput sample needs before setup stops dominating it
 * (D11 large-file half, ARCHITECTURE §8.3). Times ranged GETs of one static
 * file over real WAN HTTPS, three ways per sample:
 *   total  = bytes / (end − request start)         — dial + RTT inside
 *   hdr    = bytes / (end − response headers)
 *   afb    = (bytes − first chunk) / (end − first chunk)   — what calibration signs
 * on a cold connection (new TCP+TLS each) and a warm one (keep-alive, after one
 * untimed fetch — calibration-book's warm-up). Prints medians per size.
 *
 *   npx tsx scripts/throughput-curve.mts https://185-104-183-235.nip.io/assets/index-XXXX.js [reps]
 */
import https from 'node:https';

const url = new URL(process.argv[2] ?? '');
const reps = Number(process.argv[3] ?? 5);
const SIZES = [16, 32, 64, 128, 256, 512, 1024, 2048, 3000].map(k => k * 1024);

interface Sample { bytes: number; total: number; hdr: number; afb: number; firstChunk: number }

function get(agent: https.Agent, bytes: number): Promise<Sample> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = https.get(url, { agent, headers: { Range: `bytes=0-${bytes - 1}`, 'Accept-Encoding': 'identity' } }, res => {
      const tHdr = performance.now();
      let tFirst = 0; let first = 0; let n = 0;
      res.on('data', (c: Buffer) => {
        if (n === 0) { tFirst = performance.now(); first = c.length; }
        n += c.length;
      });
      res.on('end', () => {
        const tEnd = performance.now();
        resolve({
          bytes: n, firstChunk: first,
          total: n / ((tEnd - t0) / 1000),
          hdr: n / ((tEnd - tHdr) / 1000),
          afb: tEnd > tFirst ? (n - first) / ((tEnd - tFirst) / 1000) : Infinity,
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor((s.length - 1) / 2)]!; };
const mbs = (x: number) => Number.isFinite(x) ? (x / 1_048_576).toFixed(2) : 'inf';

for (const mode of ['cold', 'warm'] as const) {
  console.log(`\n${mode}: size KiB | n | median MiB/s total / hdr / afb | afb min–max | median first chunk B`);
  for (const size of SIZES) {
    const out: Sample[] = [];
    for (let i = 0; i < reps; i++) {
      const agent = new https.Agent({ keepAlive: mode === 'warm', maxSockets: 1 });
      if (mode === 'warm') await get(agent, 64 * 1024);   // untimed: the dial
      out.push(await get(agent, size));
      agent.destroy();
    }
    const afb = out.map(s => s.afb).filter(Number.isFinite);
    console.log(`${(size / 1024).toString().padStart(5)} | ${out.length} | ${mbs(med(out.map(s => s.total)))} / ${mbs(med(out.map(s => s.hdr)))} / ${mbs(afb.length ? med(afb) : Infinity)}`
      + ` | ${afb.length ? `${mbs(Math.min(...afb))}–${mbs(Math.max(...afb))}` : '-'} | ${med(out.map(s => s.firstChunk))}`);
  }
}
