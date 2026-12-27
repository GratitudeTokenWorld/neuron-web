/**
 * The app's own SmokeStore serving from a server's disk (src/storage-node/block-store-served.ts), end to end on one
 * machine: the relay's /smoke-hub code on a private port, the server in a child process on node-datachannel, and a
 * second Node peer reading and pushing through its own SmokeStore. No relay, no browser, no cloud.
 *
 *   npx tsx scripts/storage-node-proof/serve-local.mts <scratchDir> [reads=20]
 *
 * Times reads from two servers running at once, alternating which is asked first, so order and warm-up fall on both:
 * BEFORE = the browser's block handler over plain files (as server.mts served the browser proof), AFTER = SmokeStore +
 * ServedBlocks. Then, on AFTER only: push, push refused when full, a lease kept across a kill, and a disk gone while
 * running answering 503.
 */
import './globals.mts';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Network } from '@sinclair/smoke';
import { attachSmokeHub } from '../../relay/smoke-hub.ts';
import { SmokeStore } from '../../src/network/smoke-store.ts';
import { RelayHub } from '../../src/network/smoke/hubs.ts';
import { SMOKE_BLOCK_PORT, createBlockHandler } from '../../src/network/smoke/block-server.ts';
import { OPFS_WRITE_THRESHOLD } from '../../src/network/smoke/manifest.ts';
import { computeCID } from '../../src/network/smoke/cid.ts';
import { FileSystemBackend } from '../../src/storage/fs-backend.ts';
import { ServedBlocks } from '../../src/storage-node/block-store-served.ts';
import { RecordDir } from '../../src/storage-node/file-records-dir.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const argv = process.argv.slice(2);
const role = argv[0] === 'server' ? argv.shift()! : 'driver';
const [dir = '', arg = ''] = argv;
const say = (...a: unknown[]) => console.log(...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
(globalThis as any).WebSocket ??= (await import('ws')).WebSocket;

function noiseBytes(size: number, seed = ''): Uint8Array {
  const out = Buffer.alloc(size);
  for (let at = 0, i = 0; at < size; at += 32, i++) createHash('sha256').update(`${seed}${size}:${i}`).digest().copy(out, at);
  return new Uint8Array(out);
}
const SIZES = [16 * 1024, 1024 * 1024];

// ── the server ───────────────────────────────────────────────────────────────
async function server(): Promise<void> {
  const hub = process.env.HUB!;
  const mode = arg;
  const blocks: { size: number; cid: string }[] = [];
  let addr: () => Promise<string>;
  let control: (path: string, q: URLSearchParams) => Promise<unknown> = async () => ({ error: 'not in this mode' });
  if (mode === 'before') {
    // The browser's handler over files, as the browser proof's server did (server.mts).
    const fileOf = (cid: string) => join(dir, 'files', cid);
    mkdirSync(join(dir, 'files'), { recursive: true });
    for (const size of SIZES) {
      const data = noiseBytes(size); const cid = await computeCID(data);
      if (!existsSync(fileOf(cid))) writeFileSync(fileOf(cid), data);
      blocks.push({ size, cid });
    }
    const cidOf = (p: string) => p.slice('/blocks/'.length);
    const large = (cid: string) => existsSync(fileOf(cid)) && readFileSync(fileOf(cid)).length >= OPFS_WRITE_THRESHOLD;
    const handler = createBlockHandler({
      fs: {
        exists: async (p: string) => existsSync(fileOf(cidOf(p))) && !large(cidOf(p)),
        read: async (p: string) => new Uint8Array(readFileSync(fileOf(cidOf(p)))),
        write: async (p: string, d: Uint8Array) => writeFileSync(fileOf(cidOf(p)), d),
        readdir: async () => readdirSync(join(dir, 'files')),
      },
      opfs: { read: async () => null, write: async () => {} } as any,
      onReadReceipt: () => undefined,
      onBlockPush: () => ({ admit: () => true, received: () => {} }),
    });
    const rh = new RelayHub(hub);
    const net = new Network({ hub: rh as any });
    net.Http.listen({ port: SMOKE_BLOCK_PORT }, handler);
    addr = () => rh.address();
  } else {
    const served = await ServedBlocks.open(new FileSystemBackend(join(dir, 'blocks')), {
      dir: join(dir, 'index'), limitBytes: Number(process.env.LIMIT), log: (m) => say(m),
    });
    const store = new SmokeStore({ hubUrl: hub, blocks: served, records: await RecordDir.open(join(dir, 'records')) });
    await store.start();
    store.setBlockPushHandler({ admit: () => true, received: (cid, n) => say(`[server] received ${cid.slice(0, 16)}… ${n} B`) });
    store.onCustodyLost = (f) => say(`[server] custody lost: ${f.join(', ')}`);
    for (const size of SIZES) {
      const data = noiseBytes(size);
      const cid = await computeCID(data);
      if (!(await store.hasLocalBlock(cid))) await store.store(data);
      blocks.push({ size, cid });
    }
    addr = async () => (await store.getSmokeHostname())!;
    control = async (path, q) => {
      if (path === '/state') return { state: served.keeper.state(), leases: served.keeper.leases(), used: await store.storageUsedBytes() };
      if (path === '/lease') return { notHeld: await store.noteLease(q.get('file')!, q.get('cids')!.split(',')) };
      if (path === '/vanish') { renameSync(join(dir, 'blocks'), join(dir, `blocks-gone-${Date.now()}`)); return {}; }
      return { error: 'unknown' };
    };
  }
  createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    try {
      if (url.pathname === '/info') return res.end(JSON.stringify({ addr: await addr(), blocks }));
      if (url.pathname === '/kill') { process.kill(process.pid, 'SIGKILL'); return; }
      res.end(JSON.stringify(await control(url.pathname, url.searchParams)));
    } catch (e) { res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) })); }
  }).listen(Number(process.env.CONTROL), '127.0.0.1', () => say('READY'));
}

// ── the driver: hub, server child, and a reading peer ───────────────────────
async function driver(): Promise<void> {
  const READS = Number(arg || 20);
  // 2 MB offered: the seeds and one push (1.27 MB) leased leave too little room for a 1 MB push, enough for 600 KB.
  const LIMIT = 2 * 1024 * 1024;
  const HUB_PORT = 19392, CONTROL = 19393, CONTROL_BEFORE = 19394;
  const hubServer = createServer((_q, r) => { r.statusCode = 404; r.end(); });
  attachSmokeHub(hubServer);
  await new Promise<void>((ok) => hubServer.listen(HUB_PORT, '127.0.0.1', ok));
  const HUB = `ws://127.0.0.1:${HUB_PORT}/smoke-hub`;
  const control = async (path: string, port = CONTROL) => (await fetch(`http://127.0.0.1:${port}${path}`)).json() as Promise<any>;
  const start = async (mode: string, data: string, limit: number, port = CONTROL) => {
    const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), 'server', data, mode], {
      env: { ...process.env, HUB, CONTROL: String(port), LIMIT: String(limit) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout!.on('data', (d) => { for (const l of String(d).trim().split('\n')) if (!/^\[(SmokeStore|SmokeHub)\]/.test(l)) say('  ', l); });
    child.stderr!.on('data', (d) => say('  [server!]', String(d).trim().slice(0, 300)));
    for (let i = 0; ; i++) {
      try { return await control('/info', port); } catch { if (i > 600) throw new Error('server did not start'); await sleep(100); }
    }
  };
  const stop = async (port = CONTROL) => { await control('/kill', port).catch(() => {}); await sleep(500); };

  const readerDir = join(dir, 'reader');
  const reader = new SmokeStore({
    hubUrl: HUB,
    blocks: await ServedBlocks.open(new FileSystemBackend(join(readerDir, 'blocks')), { dir: join(readerDir, 'index'), limitBytes: 64 << 20 }),
    records: await RecordDir.open(join(readerDir, 'records')),
  });
  const quiet = console.log; console.log = (...a: unknown[]) => { if (!/^\[(SmokeStore|SmokeHub)\]/.test(String(a[0]))) quiet(...a); };
  await reader.start();
  const results: string[] = [];
  const check = (name: string, ok: boolean, detail = '') => { results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); say(results.at(-1)); };
  const at = (v: number[], q: number) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * q))]!;
  const spread = (v: number[]) => `median ${at(v, 0.5).toFixed(1)} ms, p95 ${at(v, 0.95).toFixed(1)} ms (n=${v.length})`;

  const timings: Record<string, string> = {};
  const servers = {
    before: await start('before', join(dir, 'before'), LIMIT, CONTROL_BEFORE),
    after: await start('after', join(dir, 'after'), LIMIT),
  };
  for (const [mode, info] of Object.entries(servers)) {
    // First contact: the dial, kept out of the samples.
    const t0 = performance.now();
    await reader.fetchBlockFromProvider(info.addr, info.blocks[0].cid, 30_000);
    say(`${mode}: server at ${info.addr.slice(0, 16)}…, first read incl. dial ${(performance.now() - t0).toFixed(0)} ms`);
  }
  for (let s = 0; s < SIZES.length; s++) {
    const ms: Record<string, number[]> = { before: [], after: [] };
    const diff: number[] = [];
    for (let i = 0; i < READS; i++) {
      const pair: Record<string, number> = {};
      for (const mode of i % 2 ? ['before', 'after'] : ['after', 'before']) {
        const b = servers[mode as 'before' | 'after'].blocks[s];
        const t = performance.now();
        const data = await reader.fetchBlockFromProvider(servers[mode as 'before' | 'after'].addr, b.cid, 30_000);
        pair[mode] = performance.now() - t;
        if ((await computeCID(data)) !== b.cid) throw new Error(`${mode}: wrong bytes for ${b.size}`);
        ms[mode]!.push(pair[mode]!);
      }
      diff.push(pair.after! - pair.before!);
    }
    for (const mode of ['before', 'after']) timings[`${mode} whole ${SIZES[s]! / 1024} KB`] = spread(ms[mode]!);
    const sorted = [...diff].sort((a, b) => a - b);
    timings[`after - before, paired, ${SIZES[s]! / 1024} KB`] = `median ${at(diff, 0.5).toFixed(1)} ms, middle half ${at(sorted, 0.25).toFixed(1)} to ${at(sorted, 0.75).toFixed(1)} ms (n=${diff.length})`;
  }
  for (const [mode, info] of Object.entries(servers)) {
    const big = info.blocks[1];
    const probe = await reader.fetchRangeTimed(info.addr, big.cid, 16 * 1024);
    check(`${mode}: 16 KB probe of the 1 MB block`, probe.bytes === 16384 && probe.total === big.size, `${probe.bytes} of ${probe.total}`);
  }
  await stop(CONTROL_BEFORE);
  {
    const mode = 'after', info = servers.after;

    // ── AFTER only ──
    const pushed = noiseBytes(200 * 1024, 'push'); const pushedCid = await computeCID(pushed);
    await reader.pushBlock(info.addr, pushedCid, pushed);
    const s1 = await control('/state');
    check('push stored and counted', s1.used === 16384 + 1048576 + pushed.length, `used ${s1.used}`);
    const back = await reader.fetchBlockFromProvider(info.addr, pushedCid);
    check('pushed block reads back', (await computeCID(back)) === pushedCid);
    // Held as spares, they would be evicted to make room: leased, nothing can be.
    const all = [...info.blocks.map((b: any) => b.cid), pushedCid];
    const lease = await control(`/lease?file=${all[1]}&cids=${all.join(',')}`);
    check('lease recorded', lease.notHeld?.length === 0);
    const pushes = [noiseBytes(1024 * 1024, 'big'), noiseBytes(600 * 1024, 'fits')];
    const outcomes: string[] = [];
    for (const d of pushes) {
      try { await reader.pushBlock(info.addr, await computeCID(d), d); outcomes.push('200'); } catch (e) { outcomes.push(String((e as Error).message).match(/returned (\d+)/)?.[1] ?? String(e)); }
    }
    const s2 = await control('/state');
    let refusedThere = '';
    try { await reader.fetchBlockFromProvider(info.addr, await computeCID(pushes[0]!), 30_000); refusedThere = '200'; } catch (e) { refusedThere = String((e as Error).message).match(/returned (\d+)/)?.[1] ?? String(e); }
    check('1 MB push past the space offered refused (507) and not kept; a 600 KB one taken',
      outcomes.join(',') === '507,200' && refusedThere === '404' && s2.used === s1.used + 600 * 1024 && s2.state.charged <= s2.state.limit,
      `outcomes ${outcomes.join(',')}, refused block answers ${refusedThere}, used ${s2.used}, charged ${s2.state.charged} of ${s2.state.limit}`);

    await stop();
    const again = await start('after', join(dir, mode), LIMIT);
    const s3 = await control('/state');
    check('lease kept across a kill', JSON.stringify(s3.leases) === JSON.stringify(s2.leases), JSON.stringify(s3.leases).slice(0, 60));
    const re = await reader.fetchBlockFromProvider(again.addr, pushedCid, 30_000);
    check('blocks served after the restart', (await computeCID(re)) === pushedCid);
    await control('/vanish');
    let status = '';
    try { await reader.fetchBlockFromProvider(again.addr, pushedCid, 30_000); status = '200'; } catch (e) { status = String((e as Error).message).match(/returned (\d+)/)?.[1] ?? String(e); }
    check('disk gone while running: 503, not 404', status === '503', status);
    // Pushes then: refused as an outage, the held one included, and the leases are not touched.
    const pushStatus = async (d: Uint8Array) => {
      try { await reader.pushBlock(again.addr, await computeCID(d), d); return '200'; } catch (e) { return String((e as Error).message).match(/returned (\d+)/)?.[1] ?? String(e); }
    };
    const pushedGone = [await pushStatus(pushed), await pushStatus(noiseBytes(1000, 'while-gone'))];
    const s4 = await control('/state');
    check('disk gone while running: pushes 503, leases untouched', pushedGone.join(',') === '503,503' && JSON.stringify(s4.leases) === JSON.stringify(s2.leases),
      `${pushedGone.join(',')}, ${s4.leases?.length} lease(s)`);
    const never = noiseBytes(100, 'never');
    try { await reader.fetchBlockFromProvider(again.addr, await computeCID(never), 30_000); status = '200'; } catch (e) { status = String((e as Error).message).match(/returned (\d+)/)?.[1] ?? String(e); }
    check('a block never held: still 404', status === '404', status);
    await stop();
  }
  console.log = quiet;
  say('\nTimings (MEASURED, this PC, loopback, one reader):');
  for (const [k, v] of Object.entries(timings)) say(`  ${k}: ${v}`);
  say(`\n${results.filter((r) => r.startsWith('PASS')).length}/${results.length} passed`);
  await reader.stop();
  hubServer.close();
  process.exit(results.every((r) => r.startsWith('PASS')) ? 0 : 1);
}

process.on('unhandledRejection', (e) => console.error('UNHANDLED', e instanceof Error ? e.message : e));
if (!dir) throw new Error('usage: serve-local.mts <scratchDir> [reads]');
await (role === 'server' ? server() : driver());
