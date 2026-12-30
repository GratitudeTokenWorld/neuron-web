/**
 * `npm run lib-smoke [-- username]`: the package of `npm run build:lib` as somebody else's project has it, in an
 * empty directory outside this repository, against the live relays. It only reads: no account is made, nothing is signed.
 * A relay's answer is a number of files, 0 too; nobody answering is null. With a username, that account must be found as well.
 */
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = fileURLToPath(new URL('..', import.meta.url)), who = process.argv[2] ?? '';
const app = mkdtempSync(join(tmpdir(), 'neuron-lib-')), at = (...p: string[]) => join(app, ...p);
let bad = 0;
const found = (pub: unknown): boolean => !who || /^[0-9a-f]{40,}$/.test(String(pub));
const check = (what: string, ok: boolean, more: unknown = '') => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what} ${ok ? '' : String(more)}`); };
const until = async <T,>(ms: number, probe: () => Promise<T | undefined> | T | undefined): Promise<T | undefined> => {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = await probe(); if (v) return v; await new Promise(r => setTimeout(r, 300)); }
  return undefined;
};

mkdirSync(at('node_modules'));
cpSync(join(root, 'dist-lib'), at('node_modules/neuron-web'), { recursive: true });
cpSync(join(root, 'node_modules/node-datachannel'), at('node_modules/node-datachannel'), { recursive: true });
writeFileSync(at('package.json'), '{"type":"module","private":true}');

async function types(): Promise<void> {
  writeFileSync(at('use.ts'), `import { NeuronChainAPI, parseUNIT, type AccountView } from 'neuron-web/api';
import { WalletAPI } from 'neuron-web/wallet';
import { openNode } from 'neuron-web/node';
const api = new NeuronChainAPI({ network: 'testnet', relays: ['x'] });
const a: AccountView = api.getAccount('k');
const n: number | undefined = a.balance;
api.on('auto:received', ({ amount }) => { const m: number = amount; void m; });
void api.send({ from: 'a', to: 'b', amount: parseUNIT('1') });
void new WalletAPI('testnet').signUp; void openNode({ dataDir: 'x' }).then(x => x.pub.length); void n;
// @ts-expect-error a payment needs an amount
void api.send({ from: 'a', to: 'b' });
// @ts-expect-error there is no such event
api.on('nothing', () => {});
// @ts-expect-error the name is a text
const w: number = api.getAccount('k').username; void w;
`);
  for (const [module, moduleResolution] of [['nodenext', 'nodenext'], ['esnext', 'bundler']]) {
    const r = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--skipLibCheck', '--target', 'es2022', '--lib', 'es2022,dom,dom.iterable', '--types', 'node', '--typeRoots', join(root, 'node_modules/@types'), '--module', module!, '--moduleResolution', moduleResolution!, 'use.ts'], { cwd: app, encoding: 'utf8' });
    check(`types, ${moduleResolution} resolution`, r.status === 0, r.stdout);
  }
}

async function inNode(): Promise<void> {
  writeFileSync(at('read.js'), `import { openNode } from 'neuron-web/node';
await openNode({ dataDir: 'missing' }).then(() => console.log('OPENED'), e => console.log('refused', e.message));
const n = await openNode({ dataDir: 'data', create: true, markDir: 'mark' });
const until = async (f) => { for (const end = Date.now() + 15000; Date.now() < end && !f();) await new Promise(r => setTimeout(r, 200)); };
await until(() => n.api.getStats().peerCount > 0);
const pub = process.argv[2] ? await n.api.resolveAccount(process.argv[2]) : '';
console.log('RESULT ' + JSON.stringify({ pub, files: await n.api.countFiles(), peers: n.api.getStats().peerCount, stats: n.api.getStats().status, joined: n.joined(), request: n.joinRequest('shop').length > 40, unjoined: await n.api.send({ from: n.pub, to: 'x', amount: 1 }).then(() => 'sent', e => e.code) }));
await n.stop();
`);
  const began = Date.now();
  const r = await new Promise<{ code: number | null; out: string }>(ok => {
    const p = spawn(process.execPath, ['read.js', who], { cwd: app }); let out = '';
    const slow = setTimeout(() => p.kill(), 60_000);
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
    p.once('close', code => { clearTimeout(slow); ok({ code, out }); });
  });
  const said = /RESULT (.*)/.exec(r.out)?.[1], v = said ? JSON.parse(said) as Record<string, unknown> : {};
  check('Node: a missing directory is refused', /refused .*does not exist/.test(r.out) && !existsSync(at('missing')), r.out.slice(0, 500));
  check(`Node: relays answer (${v.files} files), connected to ${v.peers}`, typeof v.files === 'number' && Number(v.peers) > 0 && found(v.pub), r.out.slice(-1500));
  check('Node: runs, not joined, cannot pay', v.stats === 'running' && v.joined === false && v.request === true && v.unjoined === 'UNKNOWN_ACCOUNT', said);
  check(`Node: the program ends by itself (${Math.round((Date.now() - began) / 1000)} s)`, r.code === 0, r.code);
}

async function overHttp(): Promise<void> {
  const p = spawn(process.execPath, [at('node_modules/neuron-web/node/neuron-node.js'), '--data', at('cli'), '--create', 'bot'], { cwd: app, env: { ...process.env, HOME: app, USERPROFILE: app } });
  let out = '', err = '';
  p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
  const ended = new Promise<number | null>(ok => p.once('close', ok));
  try {
    const door = await until(40_000, () => existsSync(at('cli/api.json')) ? JSON.parse(readFileSync(at('cli/api.json'), 'utf8')) as { url: string; token: string } : undefined);
    check('neuron-node: listens', !!door, err.slice(-800));
    if (!door) return;
    const call = async (name: string, args: unknown[] = []) => (await (await fetch(`${door.url}/v1/${name}`, { method: 'POST', body: JSON.stringify(args), headers: { Authorization: `Bearer ${door.token}` } })).json()) as { result?: unknown };
    check('neuron-node: relays answer', typeof (await call('countFiles')).result === 'number' && (!who || found((await call('resolveAccount', [who])).result)));
    check('neuron-node: prints the join request alone', out.trim().split('\n').some(l => l.length > 40) && (await call('joined')).result === false, out);
  } finally { p.kill('SIGTERM'); await ended; }
}

async function inPage(): Promise<void> {
  const TYPES: Record<string, string> = { '.js': 'text/javascript', '.html': 'text/html' };
  writeFileSync(at('page.html'), '<!doctype html><title>x</title>');
  const asked: string[] = [];
  const server = createServer((q, s) => {
    asked.push(q.url!);
    const file = at(q.url!.split('?')[0]!);
    if (!existsSync(file)) { s.writeHead(404).end(); return; }
    s.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
  });
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage(), errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://localhost:${(server.address() as AddressInfo).port}/page.html`);
    const r = await page.evaluate(async (name) => {
      const { NeuronChainAPI } = await import(String('/node_modules/neuron-web/browser/api.js')) as typeof import('../src/lib/api');
      const t = performance.now(), api = new NeuronChainAPI({ network: 'testnet' });
      await api.start();
      const started = Math.round(performance.now() - t), pub = name ? await api.resolveAccount(name) : '';
      const end = Date.now() + 15_000;
      while (Date.now() < end && !api.listRelays().some(r => r.connected)) await new Promise(ok => setTimeout(ok, 200));
      const v = { pub, files: await api.countFiles(), started, connected: api.listRelays().filter(r => r.connected).length };
      await api.stop();
      return v;
    }, who);
    check(`page: relays answer (${r.files} files), connected to ${r.connected}, started in ${r.started} ms`, typeof r.files === 'number' && r.connected > 0 && found(r.pub), JSON.stringify(r));
    const own = asked.filter(u => !u.startsWith('/node_modules/') && u !== '/page.html' && u !== '/favicon.ico');
    check('page: its own web server is asked nothing', own.length === 0, own);
    check('page: no uncaught errors', errors.length === 0, errors);
  } finally { await browser.close(); server.close(); }
}

try { await Promise.all([types(), inNode()]); await Promise.all([overHttp(), inPage()]); } finally { rmSync(app, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
console.log(bad ? `${bad} failed` : 'the package works');
process.exit(bad ? 1 : 0);
