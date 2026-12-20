/**
 * The same curve as throughput-curve.mts over a WebRTC data channel (the
 * transport smoke serves blocks on), loopback in headless Chromium: one warm
 * association, the receiver timing (bytes − first message) / (last − first
 * message) per transfer. Loopback has no RTT, so this measures the SCTP/DTLS
 * path's own ceiling and where in-flight buffering stops dominating, not a WAN.
 *
 *   npx tsx scripts/throughput-curve-rtc.mts [reps]
 */
import { chromium } from '@playwright/test';

const reps = Number(process.argv[2] ?? 5);
const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage();
// Browser code as a string: tsx's keepNames would inject a helper the page lacks.
const BROWSER = `async (reps) => {
  const a = new RTCPeerConnection(); const b = new RTCPeerConnection();
  a.onicecandidate = e => { if (e.candidate) void b.addIceCandidate(e.candidate); };
  b.onicecandidate = e => { if (e.candidate) void a.addIceCandidate(e.candidate); };
  const ch = a.createDataChannel('x', { ordered: true });
  const rx = new Promise(r => { b.ondatachannel = e => r(e.channel); });
  await a.setLocalDescription(); await b.setRemoteDescription(a.localDescription);
  await b.setLocalDescription(); await a.setRemoteDescription(b.localDescription);
  const recv = await rx; recv.binaryType = 'arraybuffer';
  await new Promise(r => { if (ch.readyState === 'open') r(); else ch.onopen = () => r(); });
  const MSG = 64 * 1024;
  async function transfer(bytes) {
    return await new Promise(resolve => {
      let got = 0; let first = 0; let firstBytes = 0;
      recv.onmessage = (e) => {
        const now = performance.now();
        if (got === 0) { first = now; firstBytes = e.data.byteLength; }
        got += e.data.byteLength;
        if (got >= bytes) resolve(now > first ? (got - firstBytes) / ((now - first) / 1000) : Infinity);
      };
      const buf = new Uint8Array(MSG);
      (async () => {
        for (let sent = 0; sent < bytes; sent += MSG) {
          while (ch.bufferedAmount > 4 * 1024 * 1024) await new Promise(r => setTimeout(r, 1));
          ch.send(buf.subarray(0, Math.min(MSG, bytes - sent)));
        }
      })();
    });
  }
  await transfer(1024 * 1024);   // untimed warm-up
  const out = [];
  for (const kib of [16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192]) {
    const r = [];
    for (let i = 0; i < reps; i++) r.push(await transfer(kib * 1024));
    const f = r.filter(Number.isFinite).sort((x, y) => x - y);
    out.push({ kib, med: f.length ? f[Math.floor((f.length - 1) / 2)] : Infinity, min: f[0] ?? Infinity, max: f[f.length - 1] ?? Infinity });
  }
  return out;
}`;
const rows = await page.evaluate(`(${BROWSER})(${reps})`) as Array<{ kib: number; med: number; min: number; max: number }>;
await browser.close();
console.log('size KiB | afb median MiB/s | min–max');
for (const r of rows) {
  const m = (x: number) => Number.isFinite(x) ? (x / 1_048_576).toFixed(1) : 'inf';
  console.log(`${String(r.kib).padStart(5)} | ${m(r.med)} | ${m(r.min)}–${m(r.max)}`);
}
