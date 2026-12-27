import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordDir } from './file-records-dir.js';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'records-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const bytes = (s: string) => new TextEncoder().encode(s);

describe('RecordDir: SmokeStore\'s record files on a server', () => {
  it('writes, reads back after a reopen, lists and deletes; a missing file reads empty, as smoke answers', async () => {
    let r = await RecordDir.open(dir);
    await r.mkdir('/cached-meta');
    await r.write('/cached-meta/bafkreiabc', bytes('{"claims":[]}'));
    await r.write('/cached/bafkreiabc', new Uint8Array(0));
    r = await RecordDir.open(dir);
    expect(await r.exists('/cached-meta/bafkreiabc')).toBe(true);
    expect(new TextDecoder().decode(await r.read('/cached-meta/bafkreiabc'))).toBe('{"claims":[]}');
    expect(await r.readdir('/cached')).toEqual(['bafkreiabc']);
    expect(await r.read('/cached/none')).toEqual(new Uint8Array(0));
    await r.delete('/cached/bafkreiabc');
    await r.delete('/cached/bafkreiabc');
    expect(await r.exists('/cached/bafkreiabc')).toBe(false);
    expect(await r.readdir('/absent')).toEqual([]);
  });

  it('refuses any path that would leave its folders', async () => {
    const r = await RecordDir.open(dir);
    for (const p of ['/../x', '/cached/../../x', '/cached/a/b', 'cached/x', '/cached/.hidden', '/cached/a\\..\\b', '/']) {
      await expect(r.write(p, bytes('x'))).rejects.toThrow(/bad path/);
    }
    await expect(r.read('/../secret')).rejects.toThrow(/bad path/);
  });

  it('at start removes the temp files of its own cut-short writes, and nothing else', async () => {
    await fs.mkdir(join(dir, 'cached-meta'), { recursive: true });
    const own = join(dir, 'cached-meta', '.bafkreiabc.tmp');
    // Documents: the operator named a folder that holds other things.
    await fs.mkdir(join(dir, 'Documents'));
    const keep = [join(dir, 'cached-meta', 'bafkreiabc.tmp'), join(dir, 'cached-meta', '.notes'), join(dir, '.top.tmp'), join(dir, 'Documents', '.draft.tmp')];
    for (const p of [own, ...keep]) await fs.writeFile(p, 'x');
    const r = await RecordDir.open(dir);
    await expect(fs.access(own)).rejects.toThrow();
    for (const p of keep) await fs.access(p);
    expect(await r.readdir('/cached-meta')).toEqual(['bafkreiabc.tmp']);
  });

  it('uses of one record take turns: each write lands whole, each read sees one version, a failed one stops nobody', async () => {
    const r = await RecordDir.open(dir);
    const P = '/cached-meta/bafkreiabc';
    await r.write(P, bytes('v0'));
    const seen: string[] = [];
    let writing = true;
    const reading = Promise.all([1, 2].map(async () => { while (writing) seen.push(new TextDecoder().decode(await r.read(P))); }));
    try { for (let i = 1; i <= 40; i++) await r.write(P, bytes(`v${i}`)); } finally { writing = false; }
    await reading;
    expect(seen.every(v => /^v\d+$/.test(v))).toBe(true);
    expect(new TextDecoder().decode(await r.read(P))).toBe('v40');

    const long = 'x'.repeat(50_000);
    await Promise.all(['a', 'b', 'c'].map(c => r.write(P, bytes(c + long))));
    expect(new TextDecoder().decode(await r.read(P))).toBe(`c${long}`);
    const [, , last] = await Promise.all([r.write(P, bytes('d')), r.delete(P), r.read(P)]);
    expect(last.byteLength).toBe(0);

    await fs.mkdir(join(dir, 'cached-meta', 'bafkreidir'));   // a folder where a record should be: this write fails
    const bad = r.write('/cached-meta/bafkreidir', bytes('x')), next = r.exists('/cached-meta/bafkreidir');
    await expect(bad).rejects.toThrow();
    expect(await next).toBe(true);
    await expect(r.delete('/cached-meta/bafkreidir')).rejects.toThrow();
    expect((r as unknown as { busy: Map<string, unknown> }).busy.size).toBe(0);
  });
});
