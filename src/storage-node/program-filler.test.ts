import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileSystemBackend } from '../storage/fs-backend';
import { fillerTight, KEEP_FREE_BYTES } from './program-dirs';
import { FillerDir } from './program-filler';

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'filler-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
const name = (i: number): string => `${'ab'.repeat(8)}filler${String(i).padStart(6, '0')}`;

describe('a server\'s filler', () => {
  it('is kept beside the blocks and never among them; a write cut short is no block', async () => {
    const f = new FillerDir(root), blocks = new FileSystemBackend(root);
    expect([await f.list(), await f.bytes()]).toEqual([[], 0]);
    await f.write(name(1), new Uint8Array(3_000).fill(7));
    await blocks.put('ab'.repeat(32), new Uint8Array(5));
    await fs.writeFile(join(f.dir, `${name(2)}.tmp`), 'half');
    await fs.writeFile(join(f.dir, 'notes.txt'), 'the operator\'s');
    expect([await f.list(), await new FileSystemBackend(root).bytesUsed(), await blocks.list()]).toEqual([[name(1)], 5, ['ab'.repeat(32)]]);
    expect((await fs.readdir(f.dir)).sort()).toEqual([name(1), 'notes.txt']);
    expect(await f.read(name(1), 1_000, 1_004)).toEqual(new Uint8Array(4).fill(7));
    expect(await f.read(name(5), 0, 4)).toBeNull();
    await f.drop(name(1));
    expect(await f.list()).toEqual([]);
    await f.write(name(3), new Uint8Array(3));
    await f.clear();
    expect(await fs.readdir(f.dir)).toEqual(['notes.txt']);
    await fs.rm(join(f.dir, 'notes.txt'));
    await f.clear();
    await expect(fs.readdir(f.dir)).rejects.toThrow();
  });

  it('leaves its folder for nobody\'s name, and gives way before the node would pause', async () => {
    const f = new FillerDir(root);
    for (const bad of ['../x', `${name(1)}/..`, 'x']) { await expect(f.write(bad, new Uint8Array(1))).rejects.toThrow(/not a name/); await expect(f.read(bad, 0, 1)).rejects.toThrow(/not a name/); }
    expect([undefined, KEEP_FREE_BYTES * 1.5, KEEP_FREE_BYTES * 2].map(free => fillerTight(root, free))).toEqual([false, true, false]);
  });
});
