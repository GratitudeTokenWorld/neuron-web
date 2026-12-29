// Two real browser pages, WebRTC between them, the app's own SmokeStore on both: one is drawn to check the other, with proofs.  node docs/research/2026-12-29/day-live.mjs <repo> <scratch folder>
import { createRequire } from 'node:module'; import { pathToFileURL } from 'node:url'; import { join } from 'node:path';
const repo = process.argv[2], req = createRequire(join(repo, 'package.json')), load = m => import(pathToFileURL(req.resolve(m)).href);
const { createServer } = await import(pathToFileURL(join(repo, 'node_modules/vite/dist/node/index.js')).href), pw = await load('@playwright/test');
const chromium = pw.chromium ?? pw.default.chromium;
const vite = await createServer({ configFile: false, root: repo, cacheDir: join(process.argv[3], 'vite-cache'), server: { port: 5199, strictPort: true }, logLevel: 'error', appType: 'custom',
  plugins: [{ name: 'page', configureServer(s) { s.middlewares.use((q, r, n) => q.url === '/blank' ? (r.setHeader('content-type', 'text/html'), r.end('<!doctype html><title>t</title>')) : n()); } }] });
await vite.listen();
const browser = await chromium.launch(), pages = [];
try {
  const topics = [];
  for (let i = 0; i < 2; i++) {
    const page = await (await browser.newContext()).newPage(); pages.push(page);
    page.on('pageerror', e => console.log(`page ${i}:`, e.message));
    await page.exposeFunction('send', (topic, data) => { const to = topics.findIndex(t => t.has(topic)); if (to >= 0) return pages[to].evaluate(([t, d, f]) => window.deliver(t, d, f), [topic, data, `peer${i}`]); });
    topics.push(new Set()); await page.exposeFunction('sub', t => { topics[i].add(t); });
    await page.goto('http://localhost:5199/blank');
    await page.evaluate(async (i) => {
      const { SmokeStore } = await import('/src/network/smoke-store.ts');
      const ls = new Set();
      window.deliver = (topic, data, from) => { for (const l of ls) l({ detail: { topic, data: new Uint8Array(data), from } }); };
      window.store = new SmokeStore();
      await window.store.start({ peerId: `peer${i}`, networkId: 'testnet', subscribe: t => { window.sub(t); }, unsubscribe() {}, removeEventListener() {},
        addEventListener: (_, l) => { ls.add(l); }, publish: (t, d) => { window.send(t, [...d]); } });
    }, i);
  }
  const [a, b] = pages;
  const kit = async () => {
    const at = p => import(p), [keys, day, shelf, checks, draw, sums] = await Promise.all(['/src/engine/core/keys.ts', '/src/engine/content/day-check.ts', '/src/network/storage/day-shelf.ts', '/src/network/storage/day-checks.ts',
      '/src/engine/content/checker-draw.ts', '/src/network/storage-signing.ts'].map(at));
    window.kit = { ...keys, ...day, ...shelf, ...checks, ...draw, ...sums };
  };
  await a.evaluate(kit); await b.evaluate(kit);
  const [referee, checker] = await a.evaluate(() => [window.kit.generateKeyPair(), window.kit.generateKeyPair()]);
  const held = await b.evaluate(async ({ referee, people }) => {
    const { generateKeyPair, sign, DayShelfKeeper, dayOf } = window.kit, me = generateKeyPair(), ms = {}, store = window.store;
    for (let i = 0; i < 60; i++) {
      const n = i < 4 ? 8 << 20 : 300_000 + i * 7000, d = new Uint8Array(n); for (let o = 0; o < n; o += 65536) crypto.getRandomValues(d.subarray(o, Math.min(n, o + 65536)));
      const cid = await store.store(d);
      await store.cache(cid, Date.now(), undefined, { uploaderPub: `owner${i % people}`, publishedAt: Date.now() });
    }
    const keeper = window.keeper = new DayShelfKeeper({ store, network: () => 'testnet', me: () => me.pub, sign: p => sign(p, me.priv), referees: () => new Set([referee.pub]), personOf: o => o });
    store.onDayAsk = raw => keeper.admit(raw);
    let from = performance.now(); await keeper.round(); ms.first = Math.round(performance.now() - from);
    const again = new DayShelfKeeper(keeper.deps); from = performance.now(); await again.round(); ms.again = Math.round(performance.now() - from);
    const s = keeper.signedOn(dayOf(Date.now()));
    return { pub: me.pub, addr: await store.getSmokeHostname(), root: s?.root, same: again.signedOn(dayOf(Date.now()))?.sig === s?.sig, ms };
  }, { referee, people: 25 });
  console.log('the shelf:', held);
  const check = () => a.evaluate(async ({ held, referee, checker }) => {
    const { DayChecker, signSeat, giveNumber, sign, dayOf, decodeWalk } = window.kit, kept = window.kept ??= new Map(), out = [], ask = window.store.askWalk.bind(window.store);
    let sizes;
    const c = new DayChecker({ store: { isStarted: () => true, askWalk: async (...x) => { const r = await ask(...x); sizes = { proofKB: Math.round((r.proof?.byteLength ?? 0) / 1024), steps: r.proof && decodeWalk(r.proof)?.length, pingMs: Math.round(r.pingMs) }; return r; } },
      network: () => 'testnet', me: () => checker.pub, sign: p => sign(p, checker.priv), number: s => giveNumber(s, checker.priv), referees: () => new Set([referee.pub]),
      seats: async () => [[signSeat({ network: 'testnet', day: dayOf(Date.now()), holder: held.pub, checker: checker.pub, person: checker.pub }, referee)]],
      report: async r => { out.push({ verdict: r.verdict, why: r.why, ms: r.ms }); }, findAddresses: async () => {}, addrOf: () => held.addr, memory: { get: k => kept.get(k) ?? null, set: (k, v) => { kept.set(k, v); } }, random: () => 0 });
    return { checked: await c.round(), out, ...sizes };
  }, { held, referee, checker });
  console.log('checked:', await check()); console.log('again the same day:', await check());
} finally { await browser.close(); await vite.close(); }
