import { TEST_DATA_DIR } from './test-data-dir.js';
import { spawn } from 'child_process';
import { createServer } from 'net';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, expect, it } from 'vitest';

// Windows has no SIGTERM to send: a line on stdin stands for it, and the last step, the exit itself, is only said.
const STOPPABLE = `data:text/javascript,${encodeURIComponent("process.stdin.once('data', () => { process.exit = () => console.log('STORES WRITTEN'); process.emit('SIGTERM'); })")}`;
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
  const r = relay(dirOf('stopping'));
  await until(() => fetch('http://127.0.0.1:39392/relay-info').then(async a => (await a.json() as { ready?: boolean }).ready === true, () => false));
  r.stop();
  await until(() => r.said.includes('STORES WRITTEN'));
  const taken = await new Promise(ok => {
    const s = createServer().once('error', (e: NodeJS.ErrnoException) => ok(e.code)).listen(39392, '127.0.0.1', () => s.close(() => ok('free')));
  });
  expect(taken).toBe('EADDRINUSE');
}, 150_000);
