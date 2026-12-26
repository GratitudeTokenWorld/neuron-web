/**
 * Can a real browser read blocks from a Node server over the app's own block
 * protocol? Results: docs/research/2026-12-26/storage-node-browser-proof.md.
 *
 *   # once, on the Linux side: mkdir ~/neuron-browser-proof && cd there && npm i node-datachannel@0.32.3
 *   # a local stack in another shell (PowerShell: $env:LOCAL_ONLY='1'; $env:JUDGE='0'; npm run dev)
 *   npx tsx scripts/storage-node-proof/run.mts [chromium,firefox] [dial,reload,read,many,raw,reverse,restart,visitors]
 *
 * SERVER_SHELL (default: wsl.exe -d Ubuntu -- bash -lc) runs the server. PATH_: forward (default, see forward.mts),
 * loop = the server's own 127.0.0.1 (Chromium only), plain = the server's own addresses, for one that shares none.
 * RTT_MS: round trip added by the forwarder.
 */
import { spawn, execFileSync } from 'node:child_process';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { LOOP_PORT, PUBLIC_PORT, forward } from './forward.mts';
import { chromium, firefox, type Browser, type Page } from '@playwright/test';

/* eslint-disable @typescript-eslint/no-explicit-any */
const browsers = (process.argv[2] || 'chromium,firefox').split(',');
const phases = (process.argv[3] || 'dial,reload,read,many,raw,reverse,restart,visitors').split(',');
const DIALS = Number(process.env.DIALS || 50); const RELOADS = Number(process.env.RELOADS || 10);
const VISITORS = Number(process.env.VISITORS || 200);
const APP = process.env.APP || 'http://localhost:5173'; const PORT = process.env.CONTROL || '9890'; const CONTROL = `http://127.0.0.1:${PORT}`;
const EXTRA = process.env.SERVER_ENV || ''; const RTT = Number(process.env.RTT_MS || 0);
const PATH_ = process.env.PATH_ || 'forward';
const LAN = Object.values(networkInterfaces()).flat().find((a) => a?.family === 'IPv4' && !a.internal)!.address;
const ENV = { forward: `BIND=${LAN} FORWARDED=1`, loop: 'BIND=127.0.0.1', plain: '' }[PATH_];
if (PATH_ === 'forward') forward(LAN, PUBLIC_PORT, '127.0.0.1', LOOP_PORT, '0.0.0.0', RTT / 2);
const [shell, ...shellArgs] = (process.env.SERVER_SHELL || 'wsl.exe -d Ubuntu -- bash -lc').split(' ');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const get = async (path: string) => (await fetch(CONTROL + path)).json() as Promise<any>;
const at = (v: number[], q: number) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * q))] ?? NaN;
const spread = (v: number[], d = 0) => `median ${at(v, 0.5).toFixed(d)}, p95 ${at(v, 0.95).toFixed(d)}, max ${Math.max(...v).toFixed(d)} (n=${v.length})`;
const say = (...a: unknown[]) => console.log(...a);

async function bundle() {
  for (const name of ['server', 'forward']) {
    const outfile = join(tmpdir(), `neuron-proof-${name}.mjs`);
    await build({ entryPoints: [fileURLToPath(new URL(`./${name}.mts`, import.meta.url))], outfile,
      bundle: true, platform: 'node', format: 'esm', target: 'node20', external: ['node-datachannel'], logLevel: 'warning',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } });
    execFileSync(shell!, [...shellArgs, `cat > ~/neuron-browser-proof/${name}.mjs`], { input: readFileSync(outfile) });
  }
}
/** Start the server and wait until it answers; ms from launch to ready. */
async function startServer(): Promise<number> {
  const t = Date.now();
  const p = spawn(shell!, [...shellArgs, `cd ~/neuron-browser-proof && CONTROL=${PORT} ${ENV} ${EXTRA} exec node --expose-gc server.mjs data`],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  p.stderr.on('data', (d) => say('[server]', String(d).trim()));
  for (;;) { try { await get('/info'); return Date.now() - t; } catch { await sleep(100); } }
}
const stopServer = (how: '/stop' | '/kill') => get(how).catch(() => {}).then(() => sleep(500));

async function open(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.addInitScript('globalThis.__name = (f) => f');   // tsx names functions; the page has no such helper
  if (process.env.VERBOSE) page.on('console', (m) => say('  [page]', m.text()));
  // Vite may reload the first page once, after preparing the app's packages.
  await boot(page).catch(async () => { await sleep(3000); await boot(page); });
  return page;
}
/** Load the app itself and wait for its own node; the tests then use its store. */
async function boot(page: Page): Promise<void> {
  await page.goto(APP);
  await page.evaluate(async () => {
    const { node } = await import('/src/ui/state.ts' as any);
    while (!node?.store?.isStarted() || node.net.libp2p.getConnections().length === 0) await new Promise((r) => setTimeout(r, 50));
    const w = window as any;
    w.store = node.store; w.smoke = node.store.network; w.me = node.net.libp2p.peerId.toString();
    // The dial smoke makes for every request (net/net.mjs), and nothing else.
    w.dial = async (net: any, peer: string) => {
      const t = performance.now();
      const [, dc] = await net.WebRtc.connect(peer, 5891, { ordered: true, maxRetransmits: 16 });
      const ms = performance.now() - t; dc.close(); return ms;
    };
    w.attempt = async (f: () => Promise<number>) => { try { return { ms: await f() }; } catch (e: any) { return { error: String(e?.message ?? e) }; } };
  });
}
type Try = { ms?: number; error?: string };
const ok = (r: Try[]) => r.filter((x) => x.error === undefined).map((x) => x.ms!);
function report(what: string, r: Try[], d = 0) {
  const bad = r.filter((x) => x.error !== undefined);
  say(`${what}: ${ok(r).length}/${r.length} ok, ms ${spread(ok(r), d)}${bad.length ? ` FAILED: ${bad.slice(0, 3).map((b) => b.error).join(' | ')}` : ''}`);
}

for (const name of browsers) {
  await bundle();
  say(`\n== ${name}; server ready after ${await startServer()} ms`);
  const info = await get('/info'); const peer: string = info.peerId; const cid = (size: number) => info.blocks.find((b: any) => b.size === size).cid;
  const browser = name === 'firefox'
    ? await firefox.launch()
    : await chromium.launch({ channel: 'chromium' });
  say(`browser ${browser.version()}, server Node ${info.node} ${info.arch}, path ${PATH_}, added round trip ${RTT} ms`);
  let page = await open(browser);
  const probe16 = (p: Page) => p.evaluate(async ([to, c]) => {
    const w = window as any;
    return w.attempt(async () => { const t = performance.now(); await w.store.blockSource(c, 'proof').probe(to); return performance.now() - t; });
  }, [peer, cid(262144)] as const) as Promise<Try>;
  report('first probe after the app booted (dial included)', [await probe16(page)]);
  say('server', JSON.stringify(await get('/stats')));

  if (phases.includes('dial')) {
    const r = await page.evaluate(async ([to, n]) => {
      const w = window as any; const out = [];
      for (let i = 0; i < n; i++) {
        await w.smoke.WebRtc.terminate(to); await new Promise((s) => setTimeout(s, 300));
        out.push(await w.attempt(() => w.dial(w.smoke, to)));
      }
      return out;
    }, [peer, DIALS] as const);
    report('fresh dial, same page, both ends dropped the last connection', r);
    say('server', JSON.stringify(await get('/stats')));
  }
  if (phases.includes('reload')) {
    // At once = the moment the page has a relay connection. Ready = once its gossip also knows the relay
    // forwards the server's topic, without which the first signal is published to nobody.
    for (const ready of [false, true]) {
      const r: Try[] = []; const waits: number[] = [];
      for (let i = 0; i < RELOADS; i++) {
        await boot(page);
        if (ready) waits.push(await page.evaluate(async (to) => {
          const { node } = await import('/src/ui/state.ts' as any); const t = performance.now();
          while (node.net.libp2p.services.pubsub.getSubscribers(`neuronchain/testnet/ws/${to}`).length === 0) await new Promise((s) => setTimeout(s, 20));
          return performance.now() - t;
        }, peer));
        r.push(await probe16(page));
      }
      report(`page reload, then first probe ${ready ? 'once gossip is ready' : 'at once'} (new identity, no goodbye)`, r);
      if (ready) say(`   gossip ready after ms ${spread(waits)}`);
    }
    say('server at once', JSON.stringify(await get('/stats'))); await sleep(45_000);
    say('server 45 s later', JSON.stringify(await get('/stats')));
  }
  if (phases.includes('read')) {
    const probes: Try[] = []; for (let i = 0; i < 40; i++) probes.push(await probe16(page));
    report('16 KB probe on an open connection', probes, 1);
    // The app reads until the channel closes; how long after the last byte is that?
    const tail = await page.evaluate(async ([to, c]) => {
      const w = window as any; const out: number[][] = [];
      for (let i = 0; i < 20; i++) {
        const t = performance.now(); const r = (await w.store.peerFetch(to, `http://${to}:5891/block/${c}`)).body.getReader(); let got = 0; let last = 0;
        const head = performance.now() - t;
        for (;;) { const { done, value } = await r.read(); if (done) break; got += value.byteLength; if (got === 262144) last = performance.now() - t; }
        out.push([head, last, performance.now() - t]);
      }
      return out;
    }, [peer, cid(262144)] as const) as number[][];
    ['headers', 'last byte', 'channel closed'].forEach((what, i) => say(`256 KB, ms until ${what}: ${spread(tail.map((x) => x[i]!), 1)}`));
    for (const [size, n] of [[262144, 20], [1048576, 20], [8388608, 8]] as const) {
      const r = await page.evaluate(async ([to, c, n]) => {
        const w = window as any; const out = [];
        for (let i = 0; i < n; i++) out.push(await w.attempt(async () => {
          const t = performance.now(); await w.store.blockSource(c, 'proof').whole(to, () => {}); return performance.now() - t; }));
        return out;
      }, [peer, cid(size), n] as const) as Try[];
      report(`whole ${size / 1024} KB, hash checked by the app`, r); say(`   MB/s ${spread(ok(r).map((ms) => size / 1e3 / ms), 2)}`);
    }
    for (const size of [262144, 1048576, 1048577]) {
      const r = await page.evaluate(async ([to, size]) => {
        const w = window as any; const out = []; const { computeCID } = await import('/src/network/smoke/cid.ts' as any);
        for (let i = 0; i < (size > 1048576 ? 1 : 10); i++) {
          const data = new Uint8Array(size); for (let k = 0; k < size; k += 65536) crypto.getRandomValues(data.subarray(k, Math.min(size, k + 65536)));
          const c = await computeCID(data);
          out.push(await w.attempt(async () => { const t = performance.now(); await w.store.pushBlock(to, c, data); return performance.now() - t; }));
        }
        return out;
      }, [peer, size] as const) as Try[];
      report(`push ${size} bytes`, r); if (ok(r).length) say(`   MB/s ${spread(ok(r).map((ms) => size / 1e3 / ms), 2)}`);
    }
  }
  if (phases.includes('many')) {
    say('server before', JSON.stringify(await get('/stats')));
    for (const round of [1, 2]) {
      const r = await page.evaluate(async ([to, c]) => {
        const w = window as any; const out: any[] = []; const source = w.store.blockSource(c, 'proof');
        const lane = async () => { for (let i = 0; i < 50; i++) out.push(await w.attempt(async () => { const t = performance.now(); await source.probe(to); return performance.now() - t; })); };
        await Promise.all(Array.from({ length: 20 }, lane)); return out;
      }, [peer, cid(262144)] as const) as Try[];
      report(`1,000 probes on one connection, 20 at a time, round ${round}`, r); await sleep(2_000);
      say('server', JSON.stringify(await get('/stats')));
    }
    await page.evaluate((to) => (window as any).smoke.WebRtc.terminate(to), peer); await sleep(3_000);
    say('server, connection dropped', JSON.stringify(await get('/stats')));
  }
  if (phases.includes('raw')) {
    // The same connection without smoke's NetSocket; first its settings, then others.
    for (const [msg, queue, poll] of [[32768, 32766, true], [32768, 32766, false], [32768, 262144, false], [32768, 1048576, false], [65536, 4194304, false]] as const) {
      const r = await page.evaluate(async ([to, msg, queue, poll]) => {
        const w = window as any; const out = [];
        for (let i = 0; i < 5; i++) out.push(await w.attempt(async () => {
          const bytes = 8388608;
          const [, dc] = await w.smoke.WebRtc.connect(to, 5999, { ordered: true, maxRetransmits: 16 });
          dc.binaryType = 'arraybuffer'; let got = 0; const t = performance.now();
          await new Promise<void>((done, fail) => {
            dc.onmessage = (e: any) => { got += e.data.byteLength; if (got >= bytes) done(); };
            dc.onclose = () => fail(new Error(`closed after ${got}`)); setTimeout(() => fail(new Error(`stalled after ${got}`)), 30000);
            dc.send(JSON.stringify({ bytes, msg, queue, poll }));
          });
          const ms = performance.now() - t; dc.onclose = null; dc.close(); return ms;
        }));
        return out;
      }, [peer, msg, queue, poll] as const) as Try[];
      report(`raw channel 8 MB, ${msg / 1024} KB messages, queue ${Math.round(queue / 1024)} KB, ${poll ? 'timer before every message, as smoke' : 'event'}`, r);
      if (ok(r).length) say(`   MB/s ${spread(ok(r).map((ms) => 8388608 / 1e3 / ms), 1)}`);
    }
  }
  if (phases.includes('reverse')) {
    const own = await page.evaluate(async () => {
      const w = window as any; const c = await w.store.store(crypto.getRandomValues(new Uint8Array(65536))); return { me: w.me, cid: String(c) };
    });
    // The word to drop travels by gossip, about a second; arriving late it would end the NEXT connection.
    const drop = async () => { await page.evaluate((to) => (window as any).smoke.WebRtc.terminate(to), peer); await sleep(2_000); };
    const pulls: Try[] = []; const both: Try[] = [];
    for (let i = 0; i < 20; i++) { await drop(); const p = await get(`/pull?peer=${own.me}&cid=${own.cid}`); pulls.push(p.ok ? { ms: p.ms } : { error: p.error ?? 'wrong hash' }); }
    report('server dials the browser and reads 64 KB from it', pulls);
    for (let i = 0; i < 20; i++) {
      await drop(); const [p, q] = await Promise.all([get(`/pull?peer=${own.me}&cid=${own.cid}`), probe16(page)]);
      both.push(p.ok ? { ms: p.ms } : { error: `server: ${p.error}` }, q);
    }
    report('both dial at the same moment', both);
  }
  if (phases.includes('restart')) {
    for (const how of ['/stop', '/kill'] as const) {
      await probe16(page); await stopServer(how); const up = await startServer();
      const r = await page.evaluate(async ([to, c]) => {
        const w = window as any; const t = performance.now(); const errors: string[] = [];
        for (;;) { try { await w.store.fetchBlockFromProvider(to, c); return { ms: performance.now() - t, errors }; } catch (e: any) { errors.push(String(e.message ?? e)); if (errors.length > 40) return { errors }; await new Promise((s) => setTimeout(s, 250)); } }
      }, [peer, cid(262144)] as const) as any;
      say(`restart ${how}: server back after ${up} ms, then first good read after ${r.ms?.toFixed(0)} ms, ${r.errors.length} failed tries: ${[...new Set(r.errors)].join(' | ')}`);
    }
  }
  if (phases.includes('visitors')) {
    // Each visitor is a new address with its own connection, over the relay's /smoke-hub.
    const hub: string = (await get('/info')).hubAddress;   // new after a restart
    say('server before', JSON.stringify(await get('/stats')));
    const visit = (to: string, c: string, n: number, leave: boolean) => page.evaluate(async ([to, c, n, leave]) => {
      const w = window as any; const out: any[] = [];
      const { RelayHub } = await import('/src/network/smoke/hubs.ts' as any);
      const Smoke = w.smoke.constructor;
      const one = async () => {
        const h = new RelayHub(`ws://${location.host}/smoke-hub`); await h.address(); const net = new Smoke({ hub: h });
        out.push(await w.attempt(async () => {
          const t = performance.now(); const [, dc] = await net.WebRtc.connect(to, 5891, { ordered: true, maxRetransmits: 16 }); const ms = performance.now() - t;
          dc.close(); const r = await net.Http.fetch(`http://${to}:5891/block/${c}`, { headers: { Range: 'bytes=0-16383' } });
          if ((await r.arrayBuffer()).byteLength !== 16384) throw new Error('short probe'); return ms;
        }));
        if (leave) { net.WebRtc.dispose(); net.dispose(); } else (w.kept ??= []).push(net);
      };
      for (let i = 0; i < n; i += 5) await Promise.all(Array.from({ length: Math.min(5, n - i) }, one));
      return out;
    }, [to, c, n, leave] as const) as Promise<Try[]>;
    for (const half of [1, 2]) {
      report(`visitors ${half}/2, 5 at a time, each dials, probes and hangs up`, await visit(hub, cid(262144), VISITORS / 2, true));
      await sleep(5000); say('server 5 s later', JSON.stringify(await get('/stats')));
    }
    report('visitors that stay', await visit(hub, cid(262144), 20, false));
    say('server', JSON.stringify(await get('/stats')));
    await browser.close();   // the tab dies without a word
    for (const s of [5, 15, 30]) { await sleep(s * 1000); say(`browser gone, +${s} s`, JSON.stringify(await get('/stats'))); }
  }
  await browser.close().catch(() => {});
  await stopServer('/stop');
}
process.exit(0);
