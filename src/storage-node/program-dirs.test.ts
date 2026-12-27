import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, promises as fs, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeS3, type FaultRule } from '../storage/fake-s3-server';
import type { BudgetLimits } from '../storage/transfer-budget';
import { OWNER_NOTE } from './program-account';
import { GB_BYTES } from '../engine/content/storage-settlement';
import { computeCID } from '../network/smoke/cid';
import type { ServedBlocks } from './block-store-served';
import { openDataDir } from './data-dir';
import { ConfigError } from './program-config';
import {
  BLOCKS_MARK, DATA_MARK, DiskInFront, INDEX_MARK, KEEP_FREE_BYTES, LISTING_WAIT_PER_PAGE_MS, MAX_LISTING_WAIT_MS, claimStoreAccount, diskPaused, freeBytes,
  localError, lockStoreDirs, nextListingAt, offerError, openBlocks, openStore, prepareStoreDirs, spaceOpenError, watchDisk, type OpenStore,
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

describe('the store in front of an account', () => {
  const KEY = { accessKeyId: 'AKIDNEURONDIRSTEST1', secretAccessKey: 'dirs/Test+Secret/0123456789/abcdefghijk' };
  let fake: FakeS3 | undefined;
  let store: OpenStore | undefined;
  let now = Date.UTC(2026, 11, 27, 12);
  beforeEach(() => { now = Date.UTC(2026, 11, 27, 12); });
  afterEach(async () => { await store?.close().catch(() => {}); store = undefined; await fake?.close(); fake = undefined; });

  const d = () => ({ dataDir: join(root, 'data'), blocksDir: join(root, 'data', 'blocks'), indexDir: join(root, 'data', 'index') });
  const keyFile = () => {
    const p = join(root, 'key.json');
    if (!existsSync(p)) { writeFileSync(p, JSON.stringify(KEY)); if (process.platform !== 'win32') chmodSync(p, 0o600); }
    return p;
  };
  type Over = { localGB?: number; budget?: Partial<BudgetLimits>; timeoutMs?: number; offerGB?: number; free?: number };
  const account = (f: FakeS3, o: Over = {}) => ({
    s3: { endpoint: f.url, bucket: 'neuron-test', region: 'us-east-1', prefix: 'node-1', pathStyle: true, credentialsFile: keyFile() },
    budget: { period: 'day' as const, downloadBytes: 'unlimited' as const, reads: 'unlimited' as const, writes: 'unlimited' as const, ...o.budget },
    localGB: o.localGB ?? 1, env: {}, now: () => now, timeoutMs: o.timeoutMs ?? 2_000,
  });
  const startFake = async () => (fake = await FakeS3.start({ bucket: 'neuron-test', region: 'us-east-1', keys: { [KEY.accessKeyId]: KEY.secretAccessKey }, now: () => now }));
  /** A node initialised over the fake account, as init leaves it. */
  async function initialised(o: Over = {}): Promise<FakeS3> {
    const f = await startFake();
    prepareStoreDirs(d(), true);
    await markData(d().dataDir);
    await claimStoreAccount({ ...d(), account: account(f, o) });
    return f;
  }
  /** A start that does not go on to run, as `run` failing after the store is open. */
  const start = (f: FakeS3, o: Over = {}, log?: (m: string) => void) =>
    openStore({ ...d(), offerGB: o.offerGB ?? 1, free: () => o.free ?? 100 * GB_BYTES, account: account(f, o), log });
  /** A start that goes on to run. */
  const open = async (f: FakeS3, o: Over = {}, log?: (m: string) => void) => {
    const s = await start(f, o, log);
    await s.running();
    return s;
  };
  async function push(s: OpenStore, size: number): Promise<{ cid: string; bytes: Uint8Array }> {
    const bytes = new Uint8Array(randomBytes(size));
    const cid = await computeCID(bytes);
    await s.blocks.write(cid, bytes);
    return { cid, bytes };
  }
  const get = (s: OpenStore, cid: string) => s.blocks.serve(new Request(`http://node/block/${cid}`));
  const localFiles = () => filesUnder(d().blocksDir).filter(p => !p.endsWith(BLOCKS_MARK)).sort();
  const indexFiles = async () => {
    const out: Record<string, string> = {};
    for (const n of await fs.readdir(d().indexDir)) if (n.startsWith('space.')) out[n] = await fs.readFile(join(d().indexDir, n), 'utf8');
    return out;
  };
  const blockGets = (f: FakeS3) => f.log.filter(l => (l.method === 'GET' || l.method === 'HEAD') && !l.list && !l.note).length;

  it('the offer is not measured against the disk, localGB is; without init the account is not claimed', async () => {
    const f = await startFake();
    prepareStoreDirs(d(), true);
    await markData(d().dataDir);
    const unclaimed = await open(f).then(() => undefined, (e: unknown) => e);
    expect(unclaimed).toBeInstanceOf(ConfigError);
    expect((unclaimed as Error).message).toMatch(/has no neuron-blocks object naming this node .*run init/);
    await claimStoreAccount({ ...d(), account: account(f) });
    store = await open(f, { offerGB: 500, localGB: 2, free: 10 * GB_BYTES });
    expect(store.blocks.keeper.state().limit).toBe(500 * GB_BYTES);
    await store.close(); store = undefined;
    const e = await open(f, { offerGB: 500, localGB: 20, free: 10 * GB_BYTES }).then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as Error).message).toMatch(/localGB is 20 GB, but the disk under .* has 10.0 GB free \(0.3 GB of it is kept free\): lower localGB to at most 9.75/);
    expect(localError(1, { free: undefined, held: 0 }, '/b')).toMatch(/could not be measured/);
  });

  it('another node\'s bucket and prefix is a setting to fix, and nothing is read from it', async () => {
    const f = await initialised();
    f.objects.set(`node-1/${OWNER_NOTE}`, Buffer.from(`neuron blocks bucket\nnode ${'c'.repeat(32)}\n`));
    const e = await open(f).then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as Error).message).toMatch(/holds the blocks of another node \(cccccccc…\)/);
    expect(f.log.some(l => l.list)).toBe(false);
  });

  it('an index that names no node is told to run init, before anything is asked of the account', async () => {
    const f = await initialised();
    rmSync(join(d().indexDir, INDEX_MARK));
    const sent = f.log.length;
    const e = await open(f).then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as Error).message).toMatch(/names no node: run init/);
    expect(f.log).toHaveLength(sent);
  });

  it('a listing that gives indexed blocks another size or leaves one out deletes nothing, forgets nothing and loses no custody', async () => {
    const f = await initialised();
    const localGB = 60_000 / GB_BYTES;   // one block on the disk: the rest are read from the account
    store = await open(f, { localGB });
    const blocks = [];
    for (let i = 0; i < 4; i++) blocks.push(await push(store, 50_000));
    const hex = blocks.map(b => createHash('sha256').update(b.bytes).digest('hex'));
    expect(await store.blocks.lease('file-1', [blocks[0]!.cid, blocks[1]!.cid])).toEqual([]);
    expect(await store.blocks.lease('file-2', [blocks[2]!.cid])).toEqual([]);
    await store.close(); store = undefined;
    const objects = new Map(f.objects);
    // As a store whose listing lags, or anyone on the way of a plain-http endpoint, could answer.
    f.alterListing = (k, size) => k.endsWith(hex[1]!) ? undefined : k.endsWith(hex[0]!) || k.endsWith(hex[2]!) ? size - 1 : size;
    const logs: string[] = [];
    store = await open(f, { localGB }, m => logs.push(m));
    expect(f.log.filter(l => l.method === 'DELETE')).toHaveLength(0);
    expect(f.objects).toEqual(objects);
    expect(store.blocks.keeper.state()).toMatchObject({ leased: 3, files: 2 });
    expect(store.blocks.keeper.leases()).toHaveLength(2);
    expect(logs.filter(l => /deleted|lost|missing|gone/.test(l))).toEqual([]);
    expect(logs.filter(l => /held as recorded/.test(l))).toHaveLength(3);
    for (const b of blocks) {
      const res = await get(store, b.cid);
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(b.bytes);
    }
    expect(await store.blocks.lease('file-3', [blocks[1]!.cid])).toEqual([]);
  });

  it('a start that listed the account and did not go on to run holds the next listing back: restarts cannot spend the write limit', async () => {
    const o: Over = { budget: { writes: 40 } };
    const f = await initialised(o);
    store = await start(f, o);
    await push(store, 1_000);
    await store.close(); store = undefined;
    const sent = f.log.length, written = (await fs.readFile(join(d().indexDir, 'account-budget.json'), 'utf8'));
    for (let i = 0; i < 20; i++) {
      const e = await start(f, o).then(() => undefined, (x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      expect(e).not.toBeInstanceOf(ConfigError);   // retried by the service
      expect((e as Error).message).toMatch(/did not go on to run; the next listing waits until 2026-12-27T12:01:00.000Z.*nothing was changed/);
    }
    expect(f.log).toHaveLength(sent);
    expect(JSON.parse(await fs.readFile(join(d().indexDir, 'account-budget.json'), 'utf8')).counted).toEqual(JSON.parse(written).counted);
    now += LISTING_WAIT_PER_PAGE_MS;
    store = await start(f, o);
    await store.running();
    await store.close(); store = undefined;
    store = await start(f, o);   // after a start that ran: at once
    expect(f.log.filter(l => l.list).length).toBeGreaterThanOrEqual(3);
  });

  it('the wait grows with the listing, is capped, and a clock set back holds nothing back', () => {
    const at = Date.UTC(2026, 11, 27);
    expect(nextListingAt(undefined, at)).toBeUndefined();
    expect(nextListingAt({ at, pages: 1, running: true }, at)).toBeUndefined();
    expect(nextListingAt({ at, pages: 3, running: false }, at + 1)).toBe(at + 3 * LISTING_WAIT_PER_PAGE_MS);
    expect(nextListingAt({ at, pages: 3, running: false }, at + 3 * LISTING_WAIT_PER_PAGE_MS)).toBeUndefined();
    expect(nextListingAt({ at, pages: 10_000, running: false }, at)).toBe(at + MAX_LISTING_WAIT_MS);
    expect(nextListingAt({ at, pages: 1, running: false }, at - 1)).toBeUndefined();
  });

  it('with the read limit used up, a file\'s own manifest is still read from the account; its other blocks are not', async () => {
    const o: Over = { localGB: 60_000 / GB_BYTES, budget: { reads: 40 } };
    const f = await initialised(o);
    store = await open(f, o);
    const root1 = await push(store, 900), part = await push(store, 50_000), spare = await push(store, 900), big = await push(store, 70_000);
    expect(await store.blocks.lease(root1.cid, [root1.cid, part.cid])).toEqual([]);
    expect(await store.blocks.lease(big.cid, [big.cid])).toEqual([]);
    await store.close(); store = undefined;
    for (const p of localFiles()) rmSync(p);   // every copy in front of the account gone: all is cold
    store = await open(f, o);
    while (!store.pause().paused) await store.account!.budget.reserve('read', 0);
    for (const b of [part, spare, big]) expect((await get(store, b.cid)).status).toBe(503);   // big: a "manifest" too large to be one
    const res = await get(store, root1.cid);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(root1.bytes);
    await vi.waitFor(() => expect(localFiles()).toHaveLength(1));
    const asked = blockGets(f);
    expect((await get(store, root1.cid)).status).toBe(200);   // on the disk from then on: a check costs one request, once
    expect(blockGets(f)).toBe(asked);
    expect(store.pause().paused).toBe(true);
  });

  it('pushes go to the account; the disk keeps the ones read; an evicted one is read back through the account', async () => {
    const f = await initialised();
    store = await open(f, { localGB: 250_000 / GB_BYTES });
    const blocks = [];
    for (let i = 0; i < 4; i++) blocks.push(await push(store, 100_000));
    expect([...f.objects.keys()].filter(k => !k.endsWith(OWNER_NOTE))).toHaveLength(4);
    expect(localFiles().length).toBeLessThanOrEqual(2);
    const evicted = blocks.find(b => !localFiles().some(p => p.endsWith(createHash('sha256').update(b.bytes).digest('hex'))))!;
    expect(evicted).toBeDefined();
    const before = blockGets(f);
    const res = await get(store, evicted.cid);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(evicted.bytes);
    expect(blockGets(f)).toBe(before + 1);
    expect(store.blocks.keeper.state()).toMatchObject({ spare: 4 });
    const t = await store.tierState();
    expect(t?.remote?.bytes).toBe(400_000);
    expect(t!.local.bytes).toBeLessThanOrEqual(250_000);
  });

  it('an account out of reach at start: the start fails, to be retried, and nothing is forgotten, evicted, reported lost or deleted', async () => {
    const f = await initialised();
    store = await open(f, { localGB: 250_000 / GB_BYTES });
    const blocks = [await push(store, 100_000), await push(store, 100_000), await push(store, 100_000)];
    expect(await store.blocks.lease('file-1', [blocks[0]!.cid, blocks[1]!.cid])).toEqual([]);
    await store.close(); store = undefined;
    const objects = new Map(f.objects), disk = localFiles(), index = await indexFiles();
    const faults: Array<[string, FaultRule]> = [
      ['cut', { fault: { kind: 'reset' } }], ['stalled', { fault: { kind: 'stall' } }], ['503', { fault: { kind: 'status', status: 503, code: 'ServiceUnavailable' } }],
      ['500', { fault: { kind: 'status', status: 500 } }], ['listing cut', { fault: { kind: 'reset' }, match: r => r.list }],
      ['listing 503', { fault: { kind: 'status', status: 503 }, match: r => r.list }],
    ];
    for (const [name, rule] of faults) {
      f.faults = [rule];
      const logs: string[] = [];
      const e = await open(f, { localGB: 250_000 / GB_BYTES, timeoutMs: 300 }, m => logs.push(m)).then(() => undefined, (x: unknown) => x);
      f.release();
      expect(e, name).toBeInstanceOf(Error);
      expect(e, name).not.toBeInstanceOf(ConfigError);
      expect((e as Error).message, name).toMatch(/could not be asked .*nothing was changed; trying again at the next start/);
      expect(f.objects, name).toEqual(objects);
      expect(localFiles(), name).toEqual(disk);
      expect(await indexFiles(), name).toEqual(index);
      expect(logs.filter(l => /evicted|gone|lost|deleted|reconciled/.test(l)), name).toEqual([]);
      expect(f.log.some(l => l.method === 'DELETE'), name).toBe(false);
    }
    f.faults = [];
    store = await open(f, { localGB: 250_000 / GB_BYTES });
    expect(store.blocks.keeper.state()).toMatchObject({ leased: 2, spare: 1, files: 1 });
    for (const b of blocks) expect((await get(store, b.cid)).status).toBe(200);
  });

  it('an outage while running: 503 for what is not on the disk, the disk still served, nothing forgotten, and back once it answers', async () => {
    const f = await initialised();
    store = await open(f, { localGB: 150_000 / GB_BYTES });
    const a = await push(store, 100_000), b = await push(store, 100_000);
    expect(await store.blocks.lease('file-1', [a.cid, b.cid])).toEqual([]);
    const lost: string[][] = [];
    store.blocks.onCustodyLost = (files) => lost.push(files);
    const [cold, hot] = localFiles().some(p => p.endsWith(createHash('sha256').update(a.bytes).digest('hex'))) ? [b, a] : [a, b];
    f.faults = [{ fault: { kind: 'reset' } }];
    for (let i = 0; i < 4; i++) expect((await get(store, cold.cid)).status).toBe(503);
    expect((await get(store, hot.cid)).status).toBe(200);
    const refused = await push(store, 50_000).then(() => undefined, (e: unknown) => e);
    expect(refused).toMatchObject({ status: 503 });
    expect(store.blocks.keeper.classOf(cold.cid)).toBe('leased');
    expect(lost).toEqual([]);
    expect([...f.objects.keys()].filter(k => !k.endsWith(OWNER_NOTE))).toHaveLength(2);
    f.faults = [];
    // The tier leaves an account that failed alone for a while (tiered-backend.ts): at most a minute.
    await new Promise(r => setTimeout(r, 1_100));
    expect((await get(store, cold.cid)).status).toBe(200);
  });

  it('budget used up: kept and served from the disk, 503 for the rest, nothing new, nothing deleted; a restart keeps the count; the next period resumes', async () => {
    const f = await initialised({ budget: { reads: 3 } });
    store = await open(f, { localGB: 150_000 / GB_BYTES, budget: { reads: 3 } });
    const a = await push(store, 100_000), b = await push(store, 100_000);
    const hotIs = (x: typeof a) => localFiles().some(p => p.endsWith(createHash('sha256').update(x.bytes).digest('hex')));
    const [cold, hot] = hotIs(a) ? [b, a] : [a, b];
    // Each read of the cold block brings it to the disk and pushes the other out: read the cold one until the limit stops it.
    let statuses: number[] = [];
    // Paced: a block's readers share one download until its local copy is written.
    for (let i = 0; i < 6; i++) { statuses.push((await get(store, (i % 2 ? hot : cold).cid)).status); await sleep(50); }
    expect(statuses).toContain(503);
    expect(blockGets(f)).toBeLessThanOrEqual(3);
    expect(store.pause()).toMatchObject({ paused: true, reasons: [{ why: 'budget', counter: 'reads', resetsAt: '2026-12-28T00:00:00.000Z' }] });
    expect(store.blocks.store.paused).toBe(true);
    expect(await push(store, 10_000).then(() => 'taken', (e: unknown) => (e as { status?: number }).status)).toBe(503);
    const onDisk = hotIs(a) ? a : b, offDisk = onDisk === a ? b : a;
    expect((await get(store, onDisk.cid)).status).toBe(200);
    expect((await get(store, offDisk.cid)).status).toBe(503);
    expect(store.blocks.keeper.state()).toMatchObject({ spare: 2 });
    expect([...f.objects.keys()].filter(k => !k.endsWith(OWNER_NOTE))).toHaveLength(2);
    expect(f.log.some(l => l.method === 'DELETE')).toBe(false);

    await store.close(); store = undefined;
    store = await open(f, { localGB: 150_000 / GB_BYTES, budget: { reads: 3 } });
    expect(store.pause()).toMatchObject({ paused: true });
    expect(store.account!.budget.state().reads.used).toBeGreaterThanOrEqual(3);
    expect((await get(store, offDisk.cid)).status).toBe(503);
    expect((await get(store, onDisk.cid)).status).toBe(200);

    now = Date.UTC(2026, 11, 28, 0, 0, 1);
    expect(store.pause()).toEqual({ paused: false, reasons: [] });
    expect(store.blocks.store.paused).toBe(false);
    statuses = [];
    for (const x of [offDisk, onDisk]) statuses.push((await get(store, x.cid)).status);
    expect(statuses).toEqual([200, 200]);
    await push(store, 10_000);
  });

  it('many readers at once cannot pass the read limit together', async () => {
    const f = await initialised({ budget: { reads: 10 } });
    store = await open(f, { localGB: 12_000 / GB_BYTES, budget: { reads: 10 } });
    const blocks = [];
    for (let i = 0; i < 24; i++) blocks.push(await push(store, 10_000));
    const before = blockGets(f);
    const statuses = await Promise.all(blocks.map(b => get(store!, b.cid).then(r => r.status)));
    expect(blockGets(f) - before).toBeLessThanOrEqual(10);
    expect(statuses.filter(s => s === 200).length).toBeLessThanOrEqual(11);   // one may be on the disk
    expect(statuses.every(s => s === 200 || s === 503)).toBe(true);
    expect(store.account!.budget.state().reads.used).toBeLessThanOrEqual(10);
  });

  it('a close waits for the local copies under way, so the lock never goes while this process still writes', async () => {
    const f = await initialised();
    store = await open(f);
    const tier = (store.blocks.store.backend as DiskInFront).tier;
    const local = (tier as unknown as { local: { put(c: string, b: Uint8Array): Promise<number> } }).local, put = local.put.bind(local);
    let writing = 0;
    local.put = async (c, b) => { writing++; await new Promise(r => setTimeout(r, 150)); try { return await put(c, b); } finally { writing--; } };
    const bytes = new Uint8Array(randomBytes(1_000));
    void tier.put(createHash('sha256').update(bytes).digest('hex'), bytes).catch(() => {});
    await vi.waitFor(() => expect(writing).toBe(1));
    await store.close(); store = undefined;
    expect(writing).toBe(0);
    expect(localFiles()).toHaveLength(1);
  });

  it('a local disk gone under the tier is "not there", so nothing is forgotten for it', async () => {
    const f = await initialised();
    store = await open(f);
    expect(await store.blocks.store.present()).toBe(true);
    await fs.rename(d().blocksDir, join(root, 'away'));
    mkdirSync(d().blocksDir);
    expect(await store.blocks.store.present()).toBe(false);
  });

  it('init with an account takes the locks: a running node\'s count is never written by a second process', async () => {
    const f = await initialised();
    store = await open(f);
    await expect(claimStoreAccount({ ...d(), account: account(f) })).rejects.toThrow(/in use by another process/);
  });

  it('a block left in the account unindexed is neither adopted nor deleted while it cannot be read, and adopted once it can', async () => {
    const f = await initialised({ budget: { reads: 0 } });
    store = await open(f, { budget: { reads: 0 } });
    await store.close(); store = undefined;
    const bytes = new Uint8Array(randomBytes(30_000));
    const hex = createHash('sha256').update(bytes).digest('hex');
    f.objects.set(`node-1/${hex.slice(0, 2)}/${hex}`, Buffer.from(bytes));
    const logs: string[] = [];
    store = await open(f, { budget: { reads: 0 } }, m => logs.push(m));
    expect(logs.some(l => /is not indexed and could not be read now: left as it is/.test(l))).toBe(true);
    expect(store.blocks.keeper.classOf(await computeCID(bytes))).toBeUndefined();
    expect(f.objects.has(`node-1/${hex.slice(0, 2)}/${hex}`)).toBe(true);
    await store.close(); store = undefined;
    store = await open(f, { budget: { reads: 5 } });
    expect(store.blocks.keeper.classOf(await computeCID(bytes))).toBe('spare');
  });
});

describe('killed during an upload to the account', () => {
  const KEY = { accessKeyId: 'AKIDNEURONKILLTEST1', secretAccessKey: 'kill/Test+Secret/0123456789/abcdefghijk' };
  let fake: FakeS3 | undefined;
  afterEach(async () => { await fake?.close(); fake = undefined; });
  const child = fileURLToPath(new URL('./program-account-kill-child.ts', import.meta.url));

  it('stored but not answered, or never stored: each restart opens, every indexed block is in the account, and the count over-counts', async () => {
    const dataDir = join(root, 'data');
    const d = { dataDir, blocksDir: join(dataDir, 'blocks'), indexDir: join(dataDir, 'index') };
    const keyFile = join(root, 'key.json');
    writeFileSync(keyFile, JSON.stringify(KEY));
    if (process.platform !== 'win32') chmodSync(keyFile, 0o600);
    const f = fake = await FakeS3.start({ bucket: 'neuron-test', region: 'us-east-1', keys: { [KEY.accessKeyId]: KEY.secretAccessKey } });
    const account = {
      s3: { endpoint: f.url, bucket: 'neuron-test', region: 'us-east-1', prefix: 'node-1', pathStyle: true, credentialsFile: keyFile },
      budget: { period: 'month' as const, downloadBytes: 100_000_000, reads: 400, writes: 400 }, localGB: 0.001, env: {},
    };
    prepareStoreDirs(d, true);
    await markData(dataDir);
    await claimStoreAccount({ ...d, account });
    for (const kind of ['store-then-stall', 'stall', 'store-then-stall'] as const) {
      const p = spawn(process.execPath, ['--import', 'tsx', child, dataDir, f.url, keyFile], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      p.stderr.on('data', (x: Buffer) => { err += x; });
      const exited = new Promise<number | null>(ok => p.on('exit', ok));
      await new Promise<void>((go, fail) => {
        p.stdout.on('data', (x: Buffer) => { out += x; if ((out.match(/\./g) ?? []).length >= 3) go(); });
        void exited.then(code => fail(new Error(`child ended (${code}): ${err}`)));
      });
      const killed = new Promise<void>((go) => {
        f.faults = [{ fault: { kind }, match: r => r.method === 'PUT' && !r.note, times: 1 }];
        f.onRequest = (r) => { if (r.method === 'PUT' && !r.note) { f.onRequest = undefined; setTimeout(() => { p.kill('SIGKILL'); go(); }, 100); } };
      });
      await killed;
      await exited;
      f.faults = [];
      f.release();
      const sent = f.counts();
      const s = await openStore({ ...d, offerGB: 1, free: () => 100 * GB_BYTES, account });
      await s.running();
      try {
        const names = await s.blocks.store.names();
        const st = s.blocks.keeper.state();
        expect(st.spare).toBe(names.length);
        for (const n of names) {
          const res = await s.blocks.serve(new Request(`http://node/block/${n}`));
          expect(res.status, n).toBe(200);
          expect(await computeCID(new Uint8Array(await res.arrayBuffer()))).toBe(n);
        }
        // A read keeps a local copy in the background: only what is left once that is done is a leftover.
        await (s.blocks.store.backend as DiskInFront).tier.idle();
        expect(filesUnder(d.blocksDir).filter(x => x.endsWith('.tmp'))).toEqual([]);
        const used = s.account!.budget.state();
        expect(used.writes.used).toBeGreaterThanOrEqual(sent.writes + sent.upkeep);
        expect(used.reads.used).toBeGreaterThanOrEqual(sent.reads);
        expect(used.downloadBytes.used).toBeGreaterThanOrEqual(sent.bytesOut);
      } finally { await s.close(); }
    }
    // Every object under the prefix is indexed: the one stored without an answer was adopted, none was left behind.
    const s = await openStore({ ...d, offerGB: 1, free: () => 100 * GB_BYTES, account });
    try {
      const keys = [...f.objects.keys()].filter(k => !k.endsWith(OWNER_NOTE)).map(k => k.slice(k.lastIndexOf('/') + 1));
      expect(s.blocks.keeper.state().spare).toBe(keys.length);
    } finally { await s.close(); }
  }, 120_000);
});

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p)); else out.push(p);
  }
  return out;
}
