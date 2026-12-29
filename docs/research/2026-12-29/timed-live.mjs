// Two real browser pages, WebRTC between them, the app's own SmokeStore on both: one times the other.  node docs/research/2026-12-29/timed-live.mjs <repo> <scratch folder>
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
  const held = await b.evaluate(async () => {
    window.store.mayAskTimed = async () => ({ human: true, mine: async () => true });
    const cids = [];
    for (let i = 0; i < 40; i++) { const n = i < 4 ? 8 << 20 : 300_000 + i * 7000, d = new Uint8Array(n); for (let o = 0; o < n; o += 65536) crypto.getRandomValues(d.subarray(o, Math.min(n, o + 65536))); cids.push(await window.store.store(d)); }
    return { addr: await window.store.getSmokeHostname(), cids };
  });
  console.log('stored', held.cids.length);
  for (let n = 0; n < 4; n++) console.log(await a.evaluate(async ([{ addr, cids }, n]) => {
    try {
      const { TIMED_STEPS } = await import('/src/network/smoke/timed.ts'), q = { owner: `owner${n}`, to: addr, ts: Date.now(), blocks: n === 3 ? [...cids, 'missing'] : cids, sig: 'x' };
      const r = await window.store.askTimed(addr, q), places = r.shelf.retrace(r.nonce, r.hash, r.pieces);
      return { ms: Math.round(r.ms), pingMs: Math.round(r.pingMs), mb: Math.round(r.shelf.total / 1048576), retraced: places?.length === TIMED_STEPS, sizes: r.shelf.sizes.length };
    } catch (e) { return String(e); }
  }, [held, n]));
  console.log('again for the same owner:', await a.evaluate(async ({ addr, cids }) => window.store.askTimed(addr, { owner: 'owner0', to: addr, ts: 1, blocks: cids, sig: 'x' }).then(() => 'answered', e => `${e.constructor.name}: ${e.message}`), held));
} finally { await browser.close(); await vite.close(); }
