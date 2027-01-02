import { TEST_DATA_DIR } from './test-data-dir.js';
import { spawn } from 'child_process';
import { createServer, type Server } from 'net';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, expect, it } from 'vitest';

// Windows has no SIGTERM to send: a line on stdin stands for it, twice, and the last step, the exit itself, is only said.
// A name is taken just before, in no file yet; the timer that writes it otherwise is set never to come.
const STOPPABLE = `data:text/javascript,${encodeURIComponent(`
  const every = setInterval; globalThis.setInterval = (f, ms, ...a) => every(f, ms === 5000 ? 2 ** 30 : ms, ...a);
  process.stdin.once('data', async () => {
    const names = await import('${new URL('./usernames.ts', import.meta.url).href}');
    names.usernameRegistry.set('testnet:late', { accountId: 'key-late', nid: 'n' }); names.markUsernamesDirty();
    process.exit = () => console.log('STORES WRITTEN'); process.emit('SIGTERM'); process.emit('SIGINT');
  })`)}`;
const started: { kill: () => void; ended: Promise<unknown> }[] = [];
/** The real relay program on `dir`; `ended` gives its exit code. */
function relay(dir: string) {
  const p = spawn(process.execPath, ['--import', 'tsx', '--import', STOPPABLE, fileURLToPath(new URL('./server.ts', import.meta.url))], {
    env: { ...process.env, RELAY_DATA_DIR: dir, PORT: '39390', RELAY_LISTEN: '127.0.0.1', JUDGE: '0' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const r = { said: '', stop: () => p.stdin.write('stop\n'), kill: () => p.kill('SIGKILL'), ended: new Promise(ok => p.once('close', ok)) };
  p.stdout.on('data', d => { r.said += d; });
  p.stderr.on('data', d => { r.said += d; });
  started.push(r);
  return r;
}
const until = async (ok: () => boolean | Promise<boolean>) => { while (!await ok()) await new Promise(r => setTimeout(r, 200)); };
afterEach(async () => { for (const r of started.splice(0)) { r.kill(); await r.ended; } });
const dirOf = (name: string) => { const d = join(TEST_DATA_DIR, name); mkdirSync(d); return d; };

it('a relay that cannot read its archive says so and ends with code 1', async () => {
  const dir = dirOf('broken'), file = join(dir, '.relay-engine-blocks-testnet.bin');
  writeFileSync(file, 'not an archive');
  const r = relay(dir);
  expect(await r.ended).toBe(1);
  expect(r.said).toMatch(/FATAL: not started: .*relay-engine-blocks-testnet\.bin is unreadable/);
  expect(readFileSync(file, 'utf8')).toBe('not an archive');
}, 150_000);

it('a second relay beside a running one ends before it opens a store, and the first goes on', async () => {
  const dir = dirOf('shared'), first = relay(dir);
  const answers = () => fetch('http://127.0.0.1:39392/relay-info').then(r => r.status, () => 0);
  await until(() => /HTTP\/face-verify server listening/.test(first.said));
  expect(await answers()).toBe(200);
  const second = relay(dir);
  expect(await second.ended).toBe(1);
  expect(second.said).toMatch(/FATAL: HTTP API cannot listen on port 39392/);
  expect(second.said).not.toMatch(/Loaded|Generated/);   // its keys are the first thing it reads
  expect(await answers()).toBe(200);
}, 150_000);

it('a relay told to stop keeps the port until its stores are written: one started meanwhile must not read them', async () => {
  const dir = dirOf('stopping'), names = join(dir, '.relay-usernames.json'), generation = join(dir, '.relay-generation.json');
  // A wipe of the testnet was cut off: it is finished before anybody is answered, and no other relay is there to ask.
  writeFileSync(generation, '{"generation":3,"wipingTo":4}');
  writeFileSync(names, JSON.stringify(['testnet', 'mainnet'].map(n => [`${n}:alice`, { accountId: `key-${n}`, nid: 'n' }])));
  const r = relay(dir);
  await until(() => fetch('http://127.0.0.1:39392/relay-info').then(async a => {
    const info = await a.json() as { ready?: boolean; generation: number };
    expect([info.generation, readFileSync(generation, 'utf8'), /key-testnet/.test(readFileSync(names, 'utf8')), /key-mainnet/.test(readFileSync(names, 'utf8'))]).toEqual([4, '4', false, true]);
    return info.ready === true;
  }, () => false));
  r.stop();
  await until(() => r.said.includes('STORES WRITTEN'));
  const taken = await new Promise(ok => {
    const s = createServer().once('error', (e: NodeJS.ErrnoException) => ok(e.code)).listen(39392, '127.0.0.1', () => s.close(() => ok('free')));
  });
  expect(taken).toBe('EADDRINUSE');
  expect(readFileSync(names, 'utf8')).toContain('key-late');
  await new Promise(ok => setTimeout(ok, 1_000));
  expect(r.said.match(/STORES WRITTEN/g)).toHaveLength(1);
}, 150_000);

it('a relay without libp2p writes its stores too when it is told to stop', async () => {
  const held = await Promise.all([39390, 39391].map(port => new Promise<Server>(ok => { const s = createServer().listen(port, '127.0.0.1', () => ok(s)); })));
  try {
    const dir = dirOf('alone'), r = relay(dir);
    await until(() => r.said.includes('libp2p failed to start'));
    r.stop();
    await until(() => r.said.includes('STORES WRITTEN'));
    expect(readFileSync(join(dir, '.relay-usernames.json'), 'utf8')).toContain('key-late');
  } finally { await Promise.all(held.map(s => new Promise(ok => s.close(ok)))); }
}, 150_000);
