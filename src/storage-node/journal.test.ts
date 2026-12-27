import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs, copyFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMPACT_AT, FileKv, frameBatch, Journal } from './journal';

// Hundreds of durable writes: about 5 ms each on a Linux disk.
vi.setConfig({ testTimeout: 60_000 });

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(join(tmpdir(), 'neuron-journal-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const anyObject = (_t: string, _k: string, v: unknown) => typeof v === 'object';
const open = () => Journal.open(dir, 't', anyObject);
const log = () => join(dir, 't.log');
const snap = () => join(dir, 't.snap');

describe('Journal', () => {
  it('puts, deletes and bytes come back after a reopen', async () => {
    let j = open();
    await Promise.all([j.put('a', 'k1', { n: 1 }), j.put('a', 'k2', { n: 2 }), j.put('b', 'k1', { bytes: new Uint8Array([0, 255, 7]) })]);
    await j.put('a', 'k1', undefined);
    j.close();
    j = open();
    expect(j.get('a', 'k1')).toBeUndefined();
    expect(j.get('a', 'k2')).toEqual({ n: 2 });
    expect(j.get('b', 'k1')).toEqual({ bytes: new Uint8Array([0, 255, 7]) });
    j.close();
  });

  it('a torn last line is dropped and cut off, and the next write follows the last whole one', async () => {
    let j = open();
    await j.put('a', 'k', { n: 1 });
    j.close();
    await fs.appendFile(log(), '[2,"a","k2",{"n"');
    j = open();
    expect(j.get('a', 'k2')).toBeUndefined();
    await j.put('a', 'k3', { n: 3 });
    j.close();
    j = open();
    expect(j.get('a', 'k3')).toEqual({ n: 3 });
    j.close();
  });

  it('what is dropped is kept beside the journal, so damage to an acknowledged last flush destroys nothing', async () => {
    let j = open();
    await j.put('a', 'k1', { n: 1 });
    const first = readFileSync(log()).length;
    await j.put('a', 'k2', { n: 2 });
    j.close();
    const text = readFileSync(log(), 'utf8');
    writeFileSync(log(), text.replace('{"n":2}', '{"n":3}'));
    const said: string[] = [];
    j = Journal.open(dir, 't', anyObject, { log: m => said.push(m) });
    expect(j.get('a', 'k2')).toBeUndefined();
    expect(readFileSync(`${log()}.dropped`, 'utf8')).toBe(text.replace('{"n":2}', '{"n":3}').slice(first));
    expect(said.join()).toContain('t.log.dropped');
    j.close();
  });

  it('a line after the last commit is an unfinished flush: dropped, whether or not it parses', async () => {
    let j = open();
    await j.put('a', 'k', { n: 1 });
    j.close();
    await fs.appendFile(log(), '[2,"a","k2",{"n":2}]\ngarbage\n');
    j = open();
    expect(j.get('a', 'k2')).toBeUndefined();
    expect(j.get('a', 'k')).toEqual({ n: 1 });
    j.close();
  });

  it('the last flush with an earlier page lost (zeros, power cut mid-flush) is dropped; the same in an earlier flush stops the open', async () => {
    let j = open();
    await j.put('a', 'acked', { ok: true });
    j.close();
    const acked = readFileSync(log());
    const batch = frameBatch([2, 3, 4].map(n => JSON.stringify([n, 'a', `u${n}`, { pad: 'y'.repeat(2500) }]) + '\n').join(''));
    batch.fill(0, 0, 4096);
    writeFileSync(log(), Buffer.concat([acked, batch]));
    j = open();
    expect(j.get('a', 'acked')).toEqual({ ok: true });
    expect(j.get('a', 'u2')).toBeUndefined();
    await j.put('a', 'after', { n: 2 });
    j.close();
    expect(open().get('a', 'after')).toEqual({ n: 2 });
    // Damage followed by a later flush was synced before that one was written: real damage.
    writeFileSync(log(), Buffer.concat([acked, batch, frameBatch('[2,"a","z",{}]\n')]));
    expect(() => open()).toThrow(/unreadable/);
  });

  it.each([
    ['a damaged line before the last', (t: string) => t.replace('"n":1', '"n":1,,')],
    ['a committed line that does not parse', (t: string) => `${t}${frameBatch('garbage\n')}`],
    ['a committed record the table refuses', (t: string) => `${t}${frameBatch('[3,"a","x",5]\n')}`],
    ['a committed record without a key', (t: string) => `${t}${frameBatch('[3,"a","",{}]\n')}`],
    ['a gap in the sequence', (t: string) => `${t}${frameBatch('[4,"a","x",{}]\n')}`],
    ['a commit whose length is wrong', (t: string) => t.replace(/"n":(\d+)\}/, (_m, n) => `"n":${Number(n) + 1}}`)],
    ['no header', (t: string) => t.slice(t.indexOf('\n') + 1)],
  ])('%s stops the open and changes nothing', async (_name, damage) => {
    const j = open();
    await j.put('a', 'k', { n: 1 });
    await j.put('a', 'k2', { n: 2 });
    j.close();
    await fs.writeFile(log(), damage(await fs.readFile(log(), 'utf8')));
    const before = await fs.readFile(log());
    expect(() => open()).toThrow(/unreadable/);
    expect(await fs.readFile(log())).toEqual(before);
  });

  it('a snapshot cut short, not a snapshot, or holding a deletion stops the open', async () => {
    open().close();
    await fs.writeFile(snap(), '{"v":1,"seq":1}\n[1,"a","k",{}]');
    expect(() => open()).toThrow(/cut short/);
    await fs.writeFile(snap(), '{"v":9}\n');
    expect(() => open()).toThrow(/not a snapshot/);
    await fs.writeFile(snap(), '{"v":1,"seq":1}\n[1,"a","k",null]\n');
    expect(() => open()).toThrow(/t\.snap is unreadable \(line 2\)/);
  });

  const compacted = async (j: Journal, from: number, n: number) => {
    for (let i = from; i < from + n; i++) await j.put('a', `k${i}`, { i, pad: 'x'.repeat(2000) });
  };

  it('a missing snapshot stops the open, even with nothing journalled since', async () => {
    const j = open();
    await compacted(j, 0, 60);
    j.close();
    await fs.rm(snap());
    expect(() => open()).toThrow(/t\.snap is unreadable \(missing\)/);
    // Right after a compaction the journal holds no record, only the snapshot it follows.
    writeFileSync(log(), `${JSON.stringify({ v: 1, from: 60 })}\n`);
    expect(() => open()).toThrow(/missing/);
  });

  it('a snapshot restored from an older copy stops the open', async () => {
    let j = open();
    await compacted(j, 0, 40);
    j.close();
    copyFileSync(snap(), join(dir, 'old.snap'));
    j = open();
    await compacted(j, 40, 60);
    j.close();
    copyFileSync(join(dir, 'old.snap'), snap());
    expect(() => open()).toThrow(/older than its journal/);
  });

  it('a missing journal beside a snapshot, or an older copy of it, stops the open', async () => {
    let j = open();
    await compacted(j, 0, 40);
    j.close();
    const oldLog = readFileSync(log());
    j = open();
    await compacted(j, 40, 60);
    j.close();
    writeFileSync(log(), oldLog);
    expect(() => open()).toThrow(/older than its snapshot/);
    await fs.rm(log());
    expect(() => open()).toThrow(/t\.log is unreadable \(missing\)/);
  });

  it('a write that fails breaks the journal: onBroken is told once, later writes refuse, close still works', async () => {
    const broken: Error[] = [];
    const j = Journal.open(dir, 't', anyObject, { onBroken: e => broken.push(e) });
    await j.put('a', 'k', { n: 1 });
    // A full disk: the journal's file closed under it, so the next write fails.
    const fs2 = await import('node:fs');
    fs2.closeSync((j as unknown as { fd: number }).fd);
    await expect(j.put('a', 'k2', { n: 2 })).rejects.toThrow(/could not be written/);
    expect(broken).toHaveLength(1);
    await expect(j.put('a', 'k3', { n: 3 })).rejects.toThrow(/could not be written/);
    expect(j.get('a', 'k3')).toBeUndefined();
    expect(() => j.putNow('a', 'k4', {})).toThrow(/could not be written/);
    expect(broken).toHaveLength(1);
    (j as unknown as { fd: number }).fd = -1;
    const back = open();
    expect(back.get('a', 'k')).toEqual({ n: 1 });
    expect(back.get('a', 'k2')).toBeUndefined();
    back.close();
  });

  it('a write after close is refused', async () => {
    const j = open();
    j.close();
    await expect(j.put('a', 'k', {})).rejects.toThrow(/closed/);
    expect(() => j.putNow('a', 'k', {})).toThrow(/closed/);
  });

  it('a value JSON cannot hold changes nothing, in memory or on the disk', async () => {
    const j = open();
    await expect(j.put('a', 'k', { n: 1n })).rejects.toThrow();
    expect(j.get('a', 'k')).toBeUndefined();
    await j.put('a', 'k2', { n: 2 });
    j.close();
    expect(open().get('a', 'k2')).toEqual({ n: 2 });
  });

  it('stored objects keep their shape: a caller\'s {$b: …} or $-keys do not read back as bytes', async () => {
    let j = open();
    const v = { pub: 'p', username: { $b: 'AAAA' }, $$x: { $o: 1 }, bytes: new Uint8Array([1]) };
    await j.put('a', 'p', v);
    j.close();
    j = open();
    expect(j.get('a', 'p')).toEqual(v);
    j.close();
  });

  it('refuses to write what it would refuse to read', async () => {
    const j = open();
    await expect(j.put('a', 'k', 5)).rejects.toThrow(/refused/);
    expect(() => j.putNow('a', '', {})).toThrow(/refused/);
    expect(j.get('a', 'k')).toBeUndefined();
    j.close();
  });

  it('overwrites stay bounded: files within twice the live data plus COMPACT_AT', async () => {
    const j = open();
    const value = { pad: 'x'.repeat(500) };
    // Ten puts per flush: the same bytes with a tenth of the syncs, which made this slow under load.
    for (let i = 0; i < 2000; i += 10) await Promise.all(Array.from({ length: 10 }, (_, k) => j.put('a', `k${(i + k) % 20}`, value)));
    j.close();
    const live = 20 * (JSON.stringify(value).length + 20);
    const total = statSync(log()).size + statSync(snap()).size;
    expect(total).toBeLessThanOrEqual(2 * live + COMPACT_AT + 1024);
    const k = open();
    expect([...k.values('a')]).toHaveLength(20);
    k.close();
  });

  it('a kill between the snapshot and emptying the journal replays nothing twice', async () => {
    let j = open();
    for (let i = 0; i < 400; i++) await j.put('a', `k${i % 3}`, { i, pad: 'y'.repeat(200) });
    j.close();
    // The journal as it was before the last compaction replaced it: records the snapshot already holds.
    const head = (await fs.readFile(snap(), 'utf8')).split('\n')[0]!;
    const seq = (JSON.parse(head) as { seq: number }).seq;
    writeFileSync(log(), Buffer.concat([Buffer.from(`{"v":1,"from":${seq - 2}}\n`), frameBatch(`[${seq - 1},"a","k0",{"stale":true}]\n[${seq},"a","k0",{"stale":true}]\n`)]));
    j = open();
    expect(j.get('a', 'k0')).not.toHaveProperty('stale');
    await j.put('a', 'k0', { fresh: true });
    j.close();
    expect(open().get('a', 'k0')).toEqual({ fresh: true });
  });

  it.skipIf(process.platform === 'win32')('files are mode 0600', async () => {
    const j = open();
    for (let i = 0; i < 300; i++) await j.put('a', `k${i}`, { pad: 'z'.repeat(300) });
    j.close();
    expect(statSync(log()).mode & 0o777).toBe(0o600);
    expect(statSync(snap()).mode & 0o777).toBe(0o600);
  });
});

describe('FileKv', () => {
  it('each set is on the disk when it returns; only strings are read back', async () => {
    const kv = FileKv.open(dir);
    expect(kv.get('neuronchain_device_id')).toBeNull();
    kv.set('neuronchain_device_id', 'abc');
    // Read by a second handle without closing the first: nothing waits in memory.
    const other = FileKv.open(dir);
    expect(other.get('neuronchain_device_id')).toBe('abc');
    other.close(); kv.close();
    await fs.appendFile(join(dir, 'kv.log'), frameBatch('[2,"kv","n",7]\n'));
    expect(() => FileKv.open(dir)).toThrow(/unreadable/);
  });
});
