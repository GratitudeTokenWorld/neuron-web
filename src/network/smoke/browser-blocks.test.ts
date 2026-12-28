import { describe, expect, it, vi } from 'vitest';
import { BrowserBlocks } from './browser-blocks';
import { OPFS_WRITE_THRESHOLD } from './manifest';

/** The smoke FS and OPFS in memory, each holding what was written to it: where a block lands is the point. */
function browser() {
  const small = new Map<string, Uint8Array>(), large = new Map<string, Uint8Array>();
  const fs = {
    exists: async (p: string) => small.has(p),
    read: async (p: string) => small.get(p)!,
    readable: (p: string, s?: number, e?: number) => new Blob([small.get(p)! as BlobPart]).slice(s, e).stream(),
    delete: async (p: string) => { if (!small.delete(p)) throw new Error('ENOENT'); },
    readdir: async () => [...small.keys()].map(p => p.slice('/blocks/'.length)),
    stat: async (p: string) => ({ type: 'file', size: small.get(p)!.byteLength }),
  };
  const opfs = {
    available: true,
    open: vi.fn(async () => {}),
    exists: async (c: string) => large.has(c),
    read: async (c: string) => (large.has(c) ? new Blob([large.get(c)! as BlobPart]) as File : null),
    write: async (c: string, d: Uint8Array) => { large.set(c, d); },
    delete: async (c: string) => { large.delete(c); },
    clear: async () => large.clear(),
    totalBytes: async () => [...large.values()].reduce((n, d) => n + d.byteLength, 0),
  };
  const blocks = new BrowserBlocks({ fs: () => fs as never, opfs: () => opfs as never, write: async (p, d) => { small.set(p, d); } });
  return { blocks, small, large, opfs };
}
const bytes = (n: number) => new Uint8Array(n).map((_, i) => i % 251);

describe('BrowserBlocks — where the browser keeps a block', () => {
  it('by size when no place is named: under the threshold in the smoke FS, from it in OPFS', async () => {
    const t = browser();
    await t.blocks.write('s', bytes(10));
    await t.blocks.write('l', bytes(OPFS_WRITE_THRESHOLD));
    expect([[...t.small.keys()], [...t.large.keys()]]).toEqual([['/blocks/s'], ['l']]);
  });

  it('a named place wins over size: an own upload small, its stream chunks large', async () => {
    const t = browser();
    await t.blocks.write('big-but-small', bytes(OPFS_WRITE_THRESHOLD), 'small');
    await t.blocks.write('tiny-but-large', bytes(10), 'large');
    expect([[...t.small.keys()], [...t.large.keys()]]).toEqual([['/blocks/big-but-small'], ['tiny-but-large']]);
  });

  it('reads from either store, whole or the range asked; null when in neither', async () => {
    const t = browser();
    await t.blocks.write('s', bytes(100), 'small');
    await t.blocks.write('l', bytes(100), 'large');
    for (const c of ['s', 'l']) {
      expect(await t.blocks.read(c)).toEqual(bytes(100));
      expect(await t.blocks.read(c, 10, 20)).toEqual(bytes(100).subarray(10, 20));
      expect(await t.blocks.read(c, 90)).toEqual(bytes(100).subarray(90));
      expect(await t.blocks.has(c)).toBe(true);
      expect(await t.blocks.size(c)).toBe(100);
    }
    expect(await t.blocks.size('none')).toBeUndefined();
    t.opfs.available = false;   // large blocks cannot be looked up: not the same as not held
    await expect(t.blocks.size('none')).rejects.toThrow();
    expect(await t.blocks.size('s')).toBe(100);
    expect(await t.blocks.read('none')).toBeNull();
    expect(await t.blocks.has('none')).toBe(false);
  });

  it('counts both stores, deletes from both, clears both, and opens OPFS', async () => {
    const t = browser();
    await t.blocks.open();
    expect(t.opfs.open).toHaveBeenCalledTimes(1);
    await t.blocks.write('s', bytes(30), 'small');
    await t.blocks.write('l', bytes(70), 'large');
    await t.blocks.write('both', bytes(5), 'small'); await t.blocks.write('both', bytes(5), 'large');
    expect(await t.blocks.bytesUsed()).toBe(110);
    await t.blocks.delete('both');
    expect([t.small.has('/blocks/both'), t.large.has('both')]).toEqual([false, false]);
    await t.blocks.clear();
    expect([t.small.size, t.large.size, await t.blocks.bytesUsed()]).toEqual([0, 0, 0]);
  });
});
