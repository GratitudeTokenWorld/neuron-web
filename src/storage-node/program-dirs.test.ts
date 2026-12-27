import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, promises as fs, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GB_BYTES } from '../engine/content/storage-settlement';
import { computeCID } from '../network/smoke/cid';
import type { ServedBlocks } from './block-store-served';
import { openDataDir } from './data-dir';
import { ConfigError } from './program-config';
import {
  BLOCKS_MARK, DATA_MARK, INDEX_MARK, KEEP_FREE_BYTES, diskPaused, freeBytes, lockStoreDirs, offerError, openBlocks,
  openStore, prepareStoreDirs, spaceOpenError, watchDisk,
} from './program-dirs';

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'program-dirs-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

/** What openDataDir leaves after init: its marker. */
const markData = async (dataDir: string) => { await (await openDataDir(dataDir, { init: true })).close(); };

describe('the block and index directories', () => {
  it('are created with their markers by init only, mode 0700', async () => {
    const d = { dataDir: join(root, 'data'), blocksDir: join(root, 'disk', 'blocks'), indexDir: join(root, 'data', 'index') };
    expect(() => prepareStoreDirs(d, false)).toThrow(/does not exist/);
    expect(existsSync(d.blocksDir) || existsSync(d.indexDir)).toBe(false);
    prepareStoreDirs(d, true);
    expect([existsSync(join(d.blocksDir, BLOCKS_MARK)), existsSync(join(d.indexDir, INDEX_MARK)), existsSync(d.dataDir)]).toEqual([true, true, true]);
    if (process.platform !== 'win32') for (const dir of [d.blocksDir, d.indexDir]) expect(statSync(dir).mode & 0o777).toBe(0o700);
    await markData(d.dataDir);
    prepareStoreDirs(d, false);
    prepareStoreDirs(d, true);   // init again on a whole setup changes nothing
  });

  it('the data directory marker is the one data-dir.ts writes', async () => {
    await markData(join(root, 'data'));
    expect(existsSync(join(root, 'data', DATA_MARK))).toBe(true);
  });

  it('blocks on their own mount, not mounted: the empty mount point is refused, by run and by init', async () => {
    const d = { dataDir: join(root, 'data'), blocksDir: join(root, 'mnt-blocks'), indexDir: join(root, 'data', 'index') };
    prepareStoreDirs(d, true);
    await markData(d.dataDir);
    rmSync(d.blocksDir, { recursive: true });
    mkdirSync(d.blocksDir);   // the bare mount point
    expect(() => prepareStoreDirs(d, false)).toThrow(/mnt-blocks is not a blocks directory \(no neuron-blocks file; a volume not mounted\?\)/);
    expect(() => prepareStoreDirs(d, true)).toThrow(/not a blocks directory/);
    expect(existsSync(join(d.blocksDir, BLOCKS_MARK))).toBe(false);
  });

  it('the index alone lost is refused the same way', async () => {
    const d = { dataDir: join(root, 'data'), blocksDir: join(root, 'b'), indexDir: join(root, 'data', 'index') };
    prepareStoreDirs(d, true);
    await markData(d.dataDir);
    rmSync(join(d.indexDir, INDEX_MARK));
    expect(() => prepareStoreDirs(d, false)).toThrow(/not an index directory/);
    expect(() => prepareStoreDirs(d, true)).toThrow(/not an index directory/);
  });

  it('everything on one mount, not mounted: refused, and nothing is created on the disk beneath', async () => {
    const mnt = join(root, 'mnt');
    const d = { dataDir: join(mnt, 'data'), blocksDir: join(mnt, 'blocks'), indexDir: join(mnt, 'data', 'index') };
    prepareStoreDirs(d, true);
    await markData(d.dataDir);
    rmSync(mnt, { recursive: true });
    mkdirSync(mnt);
    expect(() => prepareStoreDirs(d, false)).toThrow(/data does not exist \(a volume not mounted\?\)/);
    expect(await fs.readdir(mnt)).toEqual([]);
  });

  it('a data directory that exists but was never initialised is refused without init', () => {
    const d = { dataDir: join(root, 'data'), blocksDir: join(root, 'b'), indexDir: join(root, 'data', 'index') };
    mkdirSync(d.dataDir);
    expect(() => prepareStoreDirs(d, false)).toThrow(/not a data directory/);
  });
});

describe('the offer against the disk', () => {
  it('measures free space, and says not known instead of guessing', () => {
    expect(freeBytes(root)).toBeGreaterThan(0);
    expect(freeBytes(root, () => ({ bavail: 10, bsize: 4096 }))).toBe(40_960);
    expect(freeBytes(root, () => ({ bavail: 10, bsize: 4096, frsize: 1024 }) as never)).toBe(10_240);
    expect(freeBytes(root, () => { throw new Error('EIO'); })).toBeUndefined();
  });

  it('refuses more than the disk can hold, saying what is free; what this node holds counts as room', () => {
    const at = (offer: number, free: number | undefined, held = 0, leased = 0) =>
      offerError(offer, { free: free === undefined ? undefined : free * GB_BYTES, held: held * GB_BYTES, leased: leased * GB_BYTES }, '/srv/b');
    expect(at(2, 3)).toBeUndefined();
    expect(at(2.75, 3)).toBeUndefined();          // all but what watchDisk keeps free: a promise that can be filled
    expect(at(2.76, 3)).toMatch(/at most 2.75: not started$/);
    expect(at(5, 3)).toBe('offerGB is 5 GB, but the disk under /srv/b has 3.0 GB free (0.3 GB of it is kept free): lower offerGB to at most 2.75: not started');
    expect(at(4.5, 3, 2)).toBeUndefined();
    expect(at(6, 3, 2)).toMatch(/and this node holds 2.0 GB there: lower offerGB to at most 4.75/);
    expect(at(5, 0, 5, 1)).toBeUndefined();       // a full disk: what is held already has its place
    expect(at(1, undefined)).toMatch(/could not be measured/);
  });

  it('on a full disk what one message names is accepted: the two limits never contradict each other', () => {
    const G = GB_BYTES;
    // Many small blocks are charged more than their bytes (MIN_CHARGE), so leased can pass held.
    for (const [free, held, leased] of [[0.3, 60.5, 60.5], [0, 60.503, 60.503], [0.1, 1, 1.4], [0, 0.001, 0.0011]] as const) {
      const d = { free: free * G, held: held * G, leased: leased * G };
      const named = (offer: number) => Number(/(?:at most|offerGB at) ([\d.]+?)(?::| or more)/.exec(offerError(offer, d, '/b')!)![1]);
      const least = named(leased / 2), most = named(1_000);
      expect(least).toBeLessThanOrEqual(most);
      expect([offerError(least, d, '/b'), offerError(most, d, '/b')]).toEqual([undefined, undefined]);
    }
  });
});

describe('one blocks directory per node', () => {
  const node = (name: string, blocksDir = join(root, name, 'blocks')) =>
    ({ dataDir: join(root, name), blocksDir, indexDir: join(root, name, 'index') });

  it('init names the node in both markers', () => {
    const a = node('a');
    prepareStoreDirs(a, true);
    const id = (p: string) => /^node ([0-9a-f]{32})$/m.exec(readFileSync(p, 'utf8'))?.[1];
    expect(id(join(a.blocksDir, BLOCKS_MARK))).toMatch(/^[0-9a-f]{32}$/);
    expect(id(join(a.blocksDir, BLOCKS_MARK))).toBe(id(join(a.indexDir, INDEX_MARK)));
    const b = node('b');
    prepareStoreDirs(b, true);
    expect(id(join(b.blocksDir, BLOCKS_MARK))).not.toBe(id(join(a.blocksDir, BLOCKS_MARK)));
  });

  it("a second node's init on the first's blocksDir is refused, and so is its run", async () => {
    const a = node('a', join(root, 'disk'));
    prepareStoreDirs(a, true);
    await markData(a.dataDir);
    const b = node('b', a.blocksDir);
    expect(() => prepareStoreDirs(b, true)).toThrow(ConfigError);
    expect(() => prepareStoreDirs(b, true)).toThrow(/disk is the blocks directory of another node/);
    expect(existsSync(b.indexDir)).toBe(false);
    // Its own index made some other way (copied settings, an older init): run refuses too.
    prepareStoreDirs({ ...b, blocksDir: join(root, 'b-own') }, true);
    await markData(b.dataDir);
    expect(() => prepareStoreDirs(b, false)).toThrow(/another node/);
    prepareStoreDirs(a, false);
  });

  it('a kill between the two markers: init again finishes the same node', () => {
    const a = node('a');
    prepareStoreDirs(a, true);
    rmSync(join(a.blocksDir, BLOCKS_MARK));
    prepareStoreDirs(a, true);
    expect(readFileSync(join(a.blocksDir, BLOCKS_MARK), 'utf8')).toBe(readFileSync(join(a.indexDir, INDEX_MARK), 'utf8').replace('index', 'blocks'));
  });

  it('an init that fails half way can be run again: the index is marked before the blocks', () => {
    const a = node('a');
    mkdirSync(a.dataDir, { recursive: true });
    writeFileSync(a.indexDir, 'in the way');
    expect(() => prepareStoreDirs(a, true)).toThrow();
    rmSync(a.indexDir);
    prepareStoreDirs(a, true);
    expect(existsSync(join(a.blocksDir, BLOCKS_MARK))).toBe(true);
  });

  it('a marker that names no node is refused', async () => {
    const a = node('a');
    prepareStoreDirs(a, true);
    await markData(a.dataDir);
    writeFileSync(join(a.blocksDir, BLOCKS_MARK), 'neuron blocks directory\n');
    expect(() => prepareStoreDirs(a, false)).toThrow(/names no node/);
  });

  it('the blocks directory is locked as well as the index', async () => {
    const a = node('a', join(root, 'disk'));
    prepareStoreDirs(a, true);
    const lock = await lockStoreDirs(a);
    try {
      const b = { ...node('b'), blocksDir: a.blocksDir };
      mkdirSync(b.indexDir, { recursive: true });
      await expect(lockStoreDirs(b)).rejects.toThrow(/disk is in use by another process/);
      // The index it took first was given back.
      mkdirSync(join(root, 'other'));
      await (await lockStoreDirs({ ...b, blocksDir: join(root, 'other') })).release();
    } finally { await lock.release(); }
  });
});

describe('opening the blocks with the offer', () => {
  let served: ServedBlocks | undefined;
  afterEach(async () => { await served?.close().catch(() => {}); served = undefined; });
  const dirs = () => ({ dataDir: join(root, 'data'), blocksDir: join(root, 'blocks'), indexDir: join(root, 'data', 'index') });
  const plenty = () => 100 * GB_BYTES;
  async function hold(s: ServedBlocks, n: number, lease: boolean) {
    for (let i = 0; i < n; i++) {
      const bytes = new Uint8Array(randomBytes(200_000));
      const cid = await computeCID(bytes);
      await s.write(cid, bytes);
      if (lease) expect(await s.lease(`file-${i}`, [cid])).toEqual([]);
    }
  }

  it('a lowered offer below what is leased for files is refused, and every held block stays', async () => {
    served = await openBlocks({ ...dirs(), offerGB: 2, free: plenty });
    await hold(served, 3, true);
    await served.close(); served = undefined;
    const e = await openBlocks({ ...dirs(), offerGB: 0.0001, free: plenty }).then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as Error).message).toMatch(/offerGB is 0.0001 GB, but this node holds 0.0 GB for files it keeps: a lower offer would delete them. Keep offerGB at 0.01 or more/);
    served = await openBlocks({ ...dirs(), offerGB: 2, free: plenty });
    expect(served.keeper.state()).toMatchObject({ leased: 3, files: 3 });
  });

  it('a lowered offer still above what is leased starts, and only the unleased blocks over it go', async () => {
    served = await openBlocks({ ...dirs(), offerGB: 2, free: plenty });
    await hold(served, 2, true);
    const spares = await openSpare(served, 3);
    await served.close(); served = undefined;
    served = await openBlocks({ ...dirs(), offerGB: 500_000 / GB_BYTES, free: plenty });
    expect(served.keeper.state()).toMatchObject({ leased: 2, files: 2, spare: 0 });
    expect(served.keeper.state().limit).toBe(500_000);
    for (const cid of spares) expect(await served.has(cid)).toBe(false);
  });

  it('the offer is the limit applied, and an offer past the disk is refused', async () => {
    served = await openBlocks({ ...dirs(), offerGB: 2, free: plenty });
    expect(served.keeper.state().limit).toBe(2 * GB_BYTES);
    await served.close(); served = undefined;
    await expect(openBlocks({ ...dirs(), offerGB: 200, free: plenty })).rejects.toThrow(/offerGB is 200 GB, but the disk under .* has 100.0 GB free/);
    await expect(openBlocks({ ...dirs(), offerGB: 2, free: () => undefined })).rejects.toThrow(ConfigError);
  });

  it('an index lost over held blocks is a setting to fix (exit 78), and names only what the operator can do', async () => {
    served = await openBlocks({ ...dirs(), offerGB: 2, free: plenty });
    await hold(served, 1, false);
    await served.close(); served = undefined;
    await fs.rm(dirs().indexDir, { recursive: true });
    const e = await openBlocks({ ...dirs(), offerGB: 2, free: plenty }).then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as Error).message).toMatch(/holds no space index, but .* holds blocks whose leases are not known: restore the index directory, or move the blocks/);
    expect((e as Error).message).not.toMatch(/adopt/);
    const other = new Error('EIO');
    expect(spaceOpenError(other, dirs())).toBe(other);
  });
});

async function openSpare(s: ServedBlocks, n: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const bytes = new Uint8Array(randomBytes(200_000));
    const cid = await computeCID(bytes);
    await s.write(cid, bytes);
    out.push(cid);
  }
  return out;
}

describe('the disk while running', () => {
  it('takes nothing new once less than the kept free space is left, and again once there is room; not known changes nothing', () => {
    expect(diskPaused(KEEP_FREE_BYTES - 1, false)).toBe(true);
    expect(diskPaused(KEEP_FREE_BYTES, true)).toBe(false);
    expect(diskPaused(undefined, true)).toBe(true);
    expect(diskPaused(undefined, false)).toBe(false);
  });

  it('re-measures on a timer and pauses the store without evicting anything', async () => {
    let free = 10 * GB_BYTES;
    const store = { paused: false };
    const logs: string[] = [];
    const stop = watchDisk(store, '/srv/b', m => logs.push(m), () => free, 20);
    try {
      expect(store.paused).toBe(false);
      free = 1_000;
      await new Promise(r => setTimeout(r, 80));
      expect(store.paused).toBe(true);
      expect(logs.at(-1)).toMatch(/has 0.0 GB free: taking in nothing new/);
      free = 10 * GB_BYTES;
      await new Promise(r => setTimeout(r, 80));
      expect(store.paused).toBe(false);
    } finally { stop(); }
  });
});

describe('the store as run opens it', () => {
  it('holds both locks and watches the disk until it is closed', async () => {
    const d = { dataDir: join(root, 'data'), blocksDir: join(root, 'disk'), indexDir: join(root, 'data', 'index') };
    let free = 10 * GB_BYTES;
    const open = () => openStore({ ...d, offerGB: 1, free: () => free, everyMs: 20 });
    prepareStoreDirs(d, true);
    const store = await open();
    try {
      mkdirSync(join(root, 'b-index'));
      await expect(lockStoreDirs({ ...d, indexDir: join(root, 'b-index') })).rejects.toThrow(/disk is in use by another process/);
      expect(store.blocks.store.paused).toBe(false);
      free = 0;
      await new Promise(r => setTimeout(r, 80));
      expect(store.blocks.store.paused).toBe(true);
    } finally { await store.close(); }
    free = 0;
    await expect(openStore({ ...d, offerGB: 1, free: () => free })).rejects.toThrow(ConfigError);   // refused, and unlocked again
    free = 10 * GB_BYTES;
    await (await open()).close();
  });
});
