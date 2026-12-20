/**
 * Measure presence re-post gaps on the LOCAL stack — the evidence for
 * DISCOVERY_LISTED_MS (relay/presence.ts; method in sim/presence-repost-gaps.ts).
 *
 *   $env:LOCAL_ONLY='1'; $env:TEST_FACE='1'; $env:STORAGE_TIMING='fast'; npm run dev
 *   npx tsx scripts/presence-gaps.mts [providers=3] [minutes=40] [out.json]
 *
 * Opens N fresh synthetic-face accounts (e2e/device.ts), makes each a provider,
 * and records every POST /presence each page sends: when it was answered, its
 * status, and the beacon's own ts. A provider's gap = arrival of a taken beacon
 * − min(ts, arrival) of the previous taken one, in re-post periods — exactly
 * what the relay's listing window is compared against.
 *
 * What it can and cannot say (MEASURED vs not):
 * - Loopback: nothing is lost in transit, so this measures the CLIENT's timer
 *   and await chain (H-G1), not field loss. Field loss is read from the relay's
 *   `[Presence]` log line on the boxes.
 * - Foreground only: Playwright reports `visibilityState` 'visible' and runs
 *   timers unthrottled whatever the window state (headless or headed, minimised,
 *   a second tab, or a plain Chrome attached over CDP — all tried 2026-12-20),
 *   so background throttling is NOT simulated here.
 * - Fast clock: the period is 15 s, not 30 min. A delay that is absolute (a
 *   slow await) weighs 120× more here than in production — conservative.
 */
import { writeFileSync } from 'node:fs';
import { closeAllDevices, newAccountDevice, serveStorage, testFaceAvailable, TEST_FACE_HINT, type Device } from '../e2e/device.js';
import { chooseListingWindow, formatGapSummary, summarizeGaps } from '../src/engine/sim/presence-repost-gaps.js';
import { applyStorageTiming } from '../src/engine/content/provider-ledger.js';
import { presenceRepostMs } from '../src/engine/content/presence.js';

const providers = Number(process.argv[2] ?? 3);
const minutes = Number(process.argv[3] ?? 40);
const outPath = process.argv[4];

applyStorageTiming(process.env.PRESENCE_GAPS_TIMING ?? 'fast');
const PERIOD = presenceRepostMs();

interface Post { pub: string; ts: number; at: number; status: number }
const posts: Post[] = [];

function record(d: Device) {
  d.page.on('response', async (res) => {
    const req = res.request();
    if (req.method() !== 'POST' || !req.url().endsWith('/presence')) return;
    try {
      const env = JSON.parse(req.postData() ?? '{}') as { beacon?: { pub?: string; ts?: number } };
      if (!env.beacon?.pub || typeof env.beacon.ts !== 'number') return;
      posts.push({ pub: env.beacon.pub, ts: env.beacon.ts, at: Date.now(), status: res.status() });
    } catch { /* not a beacon */ }
  });
}

if (!(await testFaceAvailable())) { console.error(TEST_FACE_HINT); process.exit(1); }
const devices: Device[] = [];
try {
  for (let i = 0; i < providers; i++) {
    const d = await newAccountDevice(`gap${i}`);
    record(d);
    await serveStorage(d);
    devices.push(d);
    console.log(`[gaps] provider ${i + 1}/${providers} serving`);
  }
  const start = Date.now();
  const end = start + minutes * 60_000;
  while (Date.now() < end) {
    await new Promise(r => setTimeout(r, 60_000));
    console.log(`[gaps] ${Math.round((Date.now() - start) / 60_000)}/${minutes} min, ${posts.length} posts`);
  }
} finally {
  await closeAllDevices();
}

const gaps: number[] = [];
const statuses = new Map<number, number>();
const byPub = new Map<string, Post[]>();
for (const p of posts) {
  statuses.set(p.status, (statuses.get(p.status) ?? 0) + 1);
  if (p.status !== 200) continue;
  const list = byPub.get(p.pub) ?? [];
  list.push(p);
  byPub.set(p.pub, list);
}
for (const list of byPub.values()) {
  list.sort((a, b) => a.ts - b.ts);
  for (let i = 1; i < list.length; i++) {
    if (list[i].ts === list[i - 1].ts) continue;   // a retry of the same beacon
    gaps.push((list[i].at - Math.min(list[i - 1].ts, list[i - 1].at)) / PERIOD);
  }
}
const summary = summarizeGaps(gaps);
console.log(`[gaps] period ${PERIOD} ms, ${byPub.size} provider(s), statuses ${JSON.stringify(Object.fromEntries(statuses))}`);
console.log(`[gaps] ${formatGapSummary(summary)}`);
for (const target of [0.01, 0.001]) console.log(`[gaps] window at target ${target}: ${JSON.stringify(chooseListingWindow(gaps, target))}`);
if (outPath) writeFileSync(outPath, JSON.stringify({ period: PERIOD, providers: byPub.size, minutes, statuses: Object.fromEntries(statuses), gaps }, null, 1));
