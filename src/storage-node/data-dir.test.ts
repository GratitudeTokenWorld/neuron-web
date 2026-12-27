import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockDataDir, openDataDir } from './data-dir';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(join(tmpdir(), 'neuron-datadir-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const child = fileURLToPath(new URL('./records-kill-child.ts', import.meta.url));

/** A second process that opens `where` and holds it. */
async function holder(where: string): Promise<ChildProcess> {
  const p = spawn(process.execPath, ['--import', 'tsx', child, where, 'hold'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr!.on('data', (d: Buffer) => { err += d; });
  await new Promise<void>((go, fail) => {
    p.stdout!.on('data', (d: Buffer) => { if (String(d).includes('HOLD')) go(); });
    p.on('exit', (code) => fail(new Error(`holder ended (${code}): ${err}`)));
  });
  p.removeAllListeners('exit');
  return p;
}
const kill = async (p: ChildProcess) => { const gone = new Promise(go => p.on('exit', go)); p.kill('SIGKILL'); await gone; };

describe('data directory lock', () => {
  it('a second open in the same process is refused until the first closes', async () => {
    const a = await openDataDir(dir, { init: true });
    await expect(openDataDir(dir)).rejects.toThrow(/in use by another process/);
    await a.close();
    const b = await openDataDir(dir);
    await b.close();
  });

  it('another path to the same directory names the same lock', async () => {
    const target = join(dir, 'data'), link = join(dir, 'link');
    await fs.mkdir(target);
    await fs.symlink(target, link, 'junction');
    const a = await lockDataDir(target);
    await expect(lockDataDir(link)).rejects.toThrow(/in use/);
    await a.release();
  });

  it('a second process is refused; once the first is killed, the lock is free', async () => {
    const p = await holder(dir);
    try {
      await expect(openDataDir(dir)).rejects.toThrow(/in use by another process/);
    } finally { await kill(p); }
    const dd = await openDataDir(dir);
    dd.kv.set('k', 'v');
    await dd.close();
  }, 60_000);

  it('a write that fails reaches onBroken (a server stops there)', async () => {
    const broken: string[] = [];
    const dd = await openDataDir(dir, { init: true, onBroken: e => broken.push(e.message) });
    const r = dd.records('testnet');
    await r.open();
    const j = (r as unknown as { j: { fd: number } }).j;
    (await import('node:fs')).closeSync(j.fd);
    await expect(r.saveTrackedCid({ cid: 'c', ownerPub: 'o', additionalCids: [], confirmedProviders: [], lastDistributed: 0 })).rejects.toThrow();
    expect(broken).toHaveLength(1);
    j.fd = -1;
    await dd.close();
  });

  it('an unreadable file stops the open and frees the lock', async () => {
    await (await openDataDir(dir, { init: true })).close();
    await fs.writeFile(join(dir, 'kv.log'), '[1,"kv","k","v"]\nnot json\n');
    await expect(openDataDir(dir)).rejects.toThrow(/unreadable/);
    await fs.writeFile(join(dir, 'kv.log'), '{"v":1,"from":0}\n');
    const dd = await openDataDir(dir);
    await dd.close();
  });

  it('a missing directory, or one never initialised, is refused: an unmounted volume does not start fresh', async () => {
    const missing = join(dir, 'mnt', 'neuron');
    await expect(openDataDir(missing)).rejects.toThrow(/does not exist/);
    await expect(fs.stat(missing)).rejects.toThrow();
    await expect(openDataDir(dir)).rejects.toThrow(/not a data directory/);
    expect(await fs.readdir(dir)).toEqual([]);
    const dd = await openDataDir(missing, { init: true });
    dd.kv.set('k', 'v');
    await dd.close();
    const again = await openDataDir(missing);
    expect(again.kv.get('k')).toBe('v');
    await again.close();
  });

  it('a lost key-value file stops the open', async () => {
    await (await openDataDir(dir, { init: true })).close();
    await fs.rm(join(dir, 'kv.log'));
    await expect(openDataDir(dir)).rejects.toThrow(/kv\.log is missing/);
  });

  it('records lost whole stop the open: the chain they held must not be begun again', async () => {
    const save = async (dd: Awaited<ReturnType<typeof openDataDir>>, network: string) => { const r = dd.records(network); await r.open(); };
    const dd = await openDataDir(dir, { init: true });
    await save(dd, 'testnet');
    await dd.close();
    await fs.rm(join(dir, 'records-testnet.log'));
    const back = await openDataDir(dir);
    await expect(save(back, 'testnet')).rejects.toThrow(/records-testnet\.log is missing/);
    await save(back, 'mainnet');   // another network's first use still starts empty
    await back.close();
    expect(await fs.readdir(dir)).not.toContain('records-testnet.log');
  });

  it('the generation goes to its network\'s records file: losing or restoring kv.log leaves it with the records', async () => {
    const dd = await openDataDir(dir, { init: true });
    const oldKv = await fs.readFile(join(dir, 'kv.log'));
    dd.kv.set('neuronchain_generation_testnet', '9');
    dd.kv.set('other', 'x');
    expect(dd.records('testnet').getMeta('neuronchain_generation_testnet')).toBe('9');
    await dd.close();
    await fs.writeFile(join(dir, 'kv.log'), oldKv);
    const back = await openDataDir(dir);
    expect(back.kv.get('neuronchain_generation_testnet')).toBe('9');
    expect(back.kv.get('other')).toBeNull();
    await back.close();
  });

  it('close closes the records: a later write is refused', async () => {
    const dd = await openDataDir(dir, { init: true });
    const r = dd.records('testnet');
    await r.open();
    await dd.close();
    await expect(r.saveTrackedCid({ cid: 'c', ownerPub: 'o', additionalCids: [], confirmedProviders: [], lastDistributed: 0 })).rejects.toThrow(/not open/);
  });

  it('the records of one network are one object, so one writer', async () => {
    const dd = await openDataDir(dir, { init: true });
    expect(dd.records('testnet')).toBe(dd.records('testnet'));
    expect(() => dd.records('../x')).toThrow(/bad network/);
    await dd.close();
  });
});
