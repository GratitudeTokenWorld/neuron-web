import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCID } from '../network/smoke/cid.js';
import { BlockRefusedError } from '../network/smoke/local-blocks.js';
import { FileSystemBackend } from '../storage/fs-backend.js';
import { hexOfBlockName } from '../storage/block-name.js';
import { ServedBlocks } from './block-store-served.js';

vi.setConfig({ testTimeout: 30_000 });

let dir: string;
let backend: FileSystemBackend;
let served: ServedBlocks | undefined;
beforeEach(async () => {
  dir = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'served-'));
  backend = new FileSystemBackend(join(dir, 'blocks'));
});
afterEach(async () => { await served?.close(); served = undefined; await fs.rm(dir, { recursive: true, force: true }); });

const open = async (limitBytes = 100_000) => {
  served = await ServedBlocks.open(backend, { dir: join(dir, 'index'), limitBytes });
  return served;
};
async function block(size: number) {
  const bytes = new Uint8Array(randomBytes(size));
  return { bytes, name: await computeCID(bytes) };
}
const pathOf = (name: string) => { const hex = hexOfBlockName(name); return join(dir, 'blocks', hex.slice(0, 2), hex); };
const get = (s: ServedBlocks, name: string, range?: string) =>
  s.serve(new Request(`http://peer:5891/block/${name}`, { headers: range ? { Range: range } : {} }));
async function* chunks(bytes: Uint8Array, size = 1000) { for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size); }
const refusedWith = async (p: Promise<unknown>) => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(BlockRefusedError);
  return (e as BlockRefusedError).status;
};

describe('ServedBlocks: reading', () => {
  it('a probe reads only the range asked; a whole read the block', async () => {
    const s = await open(4_000_000);
    const b = await block(1_048_576);
    await s.write(b.name, b.bytes);
    const range = vi.spyOn(backend, 'getRange');
    const probe = await get(s, b.name, 'bytes=0-16383');
    expect(probe.status).toBe(206);
    expect(probe.headers.get('content-range')).toBe(`bytes 0-16383/${b.bytes.length}`);
    expect(new Uint8Array(await probe.arrayBuffer())).toEqual(b.bytes.subarray(0, 16384));
    expect(range.mock.calls.map(c => c[2] - c[1])).toEqual([16384]);
    const whole = await get(s, b.name);
    expect(whole.status).toBe(200);
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(b.bytes);
    expect(await s.read(b.name)).toEqual(b.bytes);
    expect(await s.read(b.name, 10, 20)).toEqual(b.bytes.subarray(10, 20));
  });

  it('a block never held is 404; one indexed whose bytes vanished while running is 503, never 404', async () => {
    const s = await open();
    const b = await block(2000), never = await block(10);
    await s.write(b.name, b.bytes);
    expect((await get(s, never.name)).status).toBe(404);
    expect(await s.read(never.name)).toBeNull();
    await fs.rm(join(dir, 'blocks'), { recursive: true });            // the disk went away
    expect((await get(s, b.name)).status).toBe(503);
    expect((await get(s, b.name, 'bytes=0-9')).status).toBe(503);
    await expect(s.read(b.name)).rejects.toThrow(/not on the disk/);
    await expect(s.read(b.name, 0, 10)).rejects.toThrow(/not on the disk/);   // a range read asks no size first
    await expect(s.has(b.name)).rejects.toThrow(/not on the disk/);
    expect(s.counts.unavailable).toBe(2);
  });

  it('the byte count is the backend\'s own: asking it again walks no folder', async () => {
    const s = await open();
    const a = await block(1500), b = await block(700);
    await s.write(a.name, a.bytes); await s.write(b.name, b.bytes);
    const walk = vi.spyOn(fs, 'readdir');
    for (let i = 0; i < 10; i++) expect(await s.bytesUsed()).toBe(2200);
    expect(walk).not.toHaveBeenCalled();
  });
});

describe('ServedBlocks: pushes', () => {
  it('counted while it arrives: past the space offered it is refused (507) with nothing written', async () => {
    const s = await open(10_000);
    const big = await block(30_000);
    let pulled = 0;
    const body = (async function* () { for await (const c of chunks(big.bytes)) { pulled++; yield c; } })();
    const admit = vi.fn(() => true);
    expect(await refusedWith(s.intake(big.name, body, 1_048_576, admit))).toBe(507);
    expect(pulled).toBeLessThan(15);
    expect(admit).not.toHaveBeenCalled();
    expect(await backend.list()).toEqual([]);
  });

  it('admitted once its bytes are the block, then written; refused by admit 403, wrong bytes 400, too large 413', async () => {
    const s = await open();
    const a = await block(5000), other = await block(5000);
    const admit = vi.fn(async () => true);
    expect(await s.intake(a.name, chunks(a.bytes), 1_048_576, admit)).toBe(5000);
    expect(admit.mock.calls).toEqual([[5000]]);
    expect(await s.read(a.name)).toEqual(a.bytes);
    // Held already: admit is still asked (a request may await these bytes), and the size comes back.
    expect(await s.intake(a.name, chunks(a.bytes), 1_048_576, admit)).toBe(5000);
    expect(admit).toHaveBeenCalledTimes(2);
    const b = await block(4000);
    expect(await refusedWith(s.intake(b.name, chunks(b.bytes), 1_048_576, () => false))).toBe(403);
    expect(await refusedWith(s.intake(b.name, chunks(other.bytes), 1_048_576, () => true))).toBe(400);
    expect(await refusedWith(s.intake(b.name, chunks(b.bytes), 3000, () => true))).toBe(413);
    expect(await s.read(b.name)).toBeNull();
  });

  it('a paused store answers 503', async () => {
    const s = await open();
    s.store.paused = true;
    const b = await block(100);
    expect(await refusedWith(s.intake(b.name, chunks(b.bytes), 1_048_576, () => true))).toBe(503);
  });
});

describe('ServedBlocks: leases, releases, spares, losses', () => {
  it('a lease survives a restart; lapsing makes spares; a lowered limit reports the loss to whoever listens later', async () => {
    let s = await open();
    const a = await block(3000), b = await block(3000);
    await s.write(a.name, a.bytes); await s.write(b.name, b.bytes);
    expect(await s.lease('root', [a.name, b.name, a.name])).toEqual([]);
    const missing = await block(10);
    expect(await s.lease('other', [a.name, missing.name])).toEqual([missing.name]);
    await s.close();
    s = served = await open();
    expect(s.keeper.leases()).toEqual([['root', [a.name, b.name]]]);
    await s.lapseAll();
    expect([s.keeper.classOf(a.name), s.keeper.classOf(b.name), s.keeper.leases()]).toEqual(['spare', 'spare', []]);
    expect(await s.lease('root', [a.name, b.name])).toEqual([]);
    expect(await s.keeper.setLimit(3000)).toEqual(['root']);
    const heard: string[][] = [];
    s.onCustodyLost = f => heard.push(f);
    expect(heard).toEqual([['root']]);
    expect(await s.keeper.setLimit(0)).toEqual([]);
  });

  it('a delete by the holder releases the file silently and frees the bytes', async () => {
    const s = await open();
    const heard: string[][] = [];
    s.onCustodyLost = f => heard.push(f);
    const a = await block(3000), b = await block(3000);
    await s.write(a.name, a.bytes); await s.write(b.name, b.bytes);
    await s.lease('root', [a.name, b.name]);
    await s.delete(a.name);
    expect(await s.read(a.name)).toBeNull();
    expect(s.keeper.classOf(b.name)).toBe('released');
    expect(heard).toEqual([]);
    expect(await s.bytesUsed()).toBe(3000);
    await s.clear();
    expect(await backend.list()).toEqual([]);
  });

  it('removes the temp files of interrupted writes at start, and nothing else', async () => {
    const b = await block(100);
    const s = await open();
    await s.write(b.name, b.bytes);
    await s.close();
    served = undefined;
    const hex = hexOfBlockName(b.name);
    const tmp = join(dir, 'blocks', hex.slice(0, 2), `${hex.slice(0, 2)}${'1'.repeat(62)}.tmp`);
    const keep = join(dir, 'blocks', hex.slice(0, 2), 'operator-notes.tmp');
    await fs.writeFile(tmp, 'half'); await fs.writeFile(keep, 'mine');
    const logs: string[] = [];
    served = await ServedBlocks.open(backend, { dir: join(dir, 'index'), limitBytes: 100_000, log: m => logs.push(m) });
    await expect(fs.access(tmp)).rejects.toThrow();
    await fs.access(keep);
    expect(await served.read(b.name)).toEqual(b.bytes);
    expect(logs.some(l => /removed 1 unfinished/.test(l))).toBe(true);
    expect(pathOf(b.name)).toContain(hex);
  });
});

describe('ServedBlocks: a disk gone while running', () => {
  const away = () => fs.rename(join(dir, 'blocks'), join(dir, 'away'));
  const back = () => fs.rename(join(dir, 'away'), join(dir, 'blocks'));

  it('no lease, so no receipt, over blocks not on the disk: unavailable, not granted', async () => {
    const s = await open();
    const a = await block(1000), b = await block(1000);
    await s.write(a.name, a.bytes); await s.write(b.name, b.bytes);
    await away();
    await expect(s.lease('rootF', [a.name, b.name])).rejects.toThrow(/disk is not there/);
    await back();
    expect(await s.lease('rootF', [a.name, b.name])).toEqual([]);
  });

  it('a re-push of a held block is 503 and reports no loss; a new push is 503 and makes no root; all is there once back', async () => {
    const s = await open();
    const lost: string[][] = [], gone: string[][] = [];
    s.onCustodyLost = f => lost.push(f); s.onBlocksGone = n => gone.push(n);
    const a = await block(1000), b = await block(1000), c = await block(1000);
    await s.write(a.name, a.bytes); await s.write(b.name, b.bytes);
    await s.lease('rootF', [a.name, b.name]);
    await away();
    expect(await refusedWith(s.intake(a.name, chunks(a.bytes), 1_048_576, () => true))).toBe(503);
    expect(await refusedWith(s.intake(c.name, chunks(c.bytes), 1_048_576, () => true))).toBe(503);
    await expect(fs.access(join(dir, 'blocks'))).rejects.toThrow();
    expect([lost, gone]).toEqual([[], []]);
    await back();
    expect(s.keeper.leases()).toEqual([['rootF', [a.name, b.name]]]);
    expect(await s.read(a.name)).toEqual(a.bytes);
  });
});

describe('ServedBlocks: what a push of a held block proves', () => {
  it('garbage for a held block is 400, and admit is never asked', async () => {
    const s = await open();
    const a = await block(1000);
    await s.write(a.name, a.bytes);
    const admit = vi.fn(() => true);
    expect(await refusedWith(s.intake(a.name, chunks(new Uint8Array(3)), 1_048_576, admit))).toBe(400);
    expect(admit).not.toHaveBeenCalled();
  });

  it('a held block deleted while its push arrives is 503, not a size for bytes gone', async () => {
    const s = await open();
    const a = await block(2000);
    await s.write(a.name, a.bytes);
    async function* deleting() { yield a.bytes.subarray(0, 1000); await s.delete(a.name); yield a.bytes.subarray(1000); }
    const admit = vi.fn(() => true);
    const status = await refusedWith(s.intake(a.name, deleting(), 1_048_576, admit));
    expect([status, admit.mock.calls.length]).toEqual([503, 0]);
  });
});

describe('ServedBlocks: spares and own uploads', () => {
  it('blocks found gone at start are handed to whoever listens later', async () => {
    let s = await open();
    const a = await block(1000);
    await s.write(a.name, a.bytes);
    await s.close();
    await fs.rm(pathOf(a.name));
    s = served = await open();
    const gone: string[][] = [];
    s.onBlocksGone = n => gone.push(n);
    expect(gone).toEqual([[a.name]]);
  });

  it('every block evicted is told, spares included, so a file still listed for it can be dropped', async () => {
    const s = await open(3000);
    const gone: string[][] = [];
    s.onBlocksGone = n => gone.push(n);
    const a = await block(2000), b = await block(2000);
    await s.write(a.name, a.bytes);
    await s.lease('rootF', [a.name]);
    await s.lapseAll();
    await s.intake(b.name, chunks(b.bytes), 1_048_576, () => true);
    expect(gone).toEqual([[a.name]]);
  });

  it('an own upload pinned is never evicted for a push and does not lapse; a delete unpins it', async () => {
    const s = await open(3000);
    const own = await block(2000), pushed = await block(2000);
    await s.write(own.name, own.bytes, undefined, true);
    await s.lapseAll();
    expect(await refusedWith(s.intake(pushed.name, chunks(pushed.bytes), 1_048_576, () => true))).toBe(507);
    expect(await s.read(own.name)).toEqual(own.bytes);
    await s.delete(own.name);
    expect(await s.intake(pushed.name, chunks(pushed.bytes), 1_048_576, () => true)).toBe(2000);
  });

  it('an own upload is pinned as it is written: a push already waiting for the room cannot evict it', async () => {
    const s = await open(3000);
    const own = await block(2000), pushed = await block(2000);
    const [wrote, push] = await Promise.allSettled([
      s.write(own.name, own.bytes, undefined, true), s.intake(pushed.name, chunks(pushed.bytes), 1_048_576, () => true)]);
    // Whichever came first, an upload that said "stored" is there and pinned.
    if (wrote.status === 'fulfilled') { expect(push.status).toBe('rejected'); expect(s.keeper.classOf(own.name)).toBe('leased'); }
    expect([wrote.status, push.status].sort()).toEqual(['fulfilled', 'rejected']);   // under load the push may be first
  });

  it('own bytes already held for someone else are pinned too', async () => {
    const s = await open(3000);
    const a = await block(2000), pushed = await block(2000);
    await s.write(a.name, a.bytes);
    expect(s.keeper.classOf(a.name)).toBe('spare');
    await s.write(a.name, a.bytes, undefined, true);
    expect(s.keeper.leases()).toEqual([[`own:${a.name}`, [a.name]]]);
    expect(await refusedWith(s.intake(pushed.name, chunks(pushed.bytes), 1_048_576, () => true))).toBe(507);
  });

  it('a block lost from a disk that is there is 404 and told at once, its file\'s other block kept as a spare', async () => {
    const s = await open();
    const lost: string[][] = [], gone: string[][] = [];
    s.onCustodyLost = f => lost.push(f);
    s.onBlocksGone = n => gone.push(n);
    const a = await block(2000), b = await block(2000);
    for (const x of [a, b]) await s.write(x.name, x.bytes);
    await s.lease('rootF', [a.name, b.name]);
    await fs.rm(pathOf(a.name));
    expect((await get(s, a.name)).status).toBe(404);
    expect(await s.read(a.name, 0, 10)).toBeNull();
    expect(await s.has(a.name)).toBe(false);
    expect([lost, gone]).toEqual([[['rootF']], [[a.name]]]);
    expect(s.keeper.classOf(b.name)).toBe('spare');
    // Durable: a restart reads the same, and a push of the block is taken again.
    await s.close();
    const again = await open();
    expect([again.keeper.classOf(a.name), again.keeper.leases()]).toEqual([undefined, []]);
    expect(await again.intake(a.name, chunks(a.bytes), 1_048_576, () => true)).toBe(2000);
  });

  it('a range read of a lost block tells the loss too; a read the disk refuses tells nothing', async () => {
    const s = await open();
    const lost: string[][] = [];
    s.onCustodyLost = f => lost.push(f);
    const a = await block(2000);
    await s.write(a.name, a.bytes);
    await s.lease('rootF', [a.name]);
    const refused = vi.spyOn(backend, 'getRange').mockResolvedValue(undefined);   // EIO reads so; the file is still there
    await expect(s.read(a.name, 0, 10)).rejects.toThrow(/not on the disk/);
    expect([lost, s.keeper.classOf(a.name)]).toEqual([[], 'leased']);
    refused.mockRestore();
    await fs.rm(pathOf(a.name));
    expect(await s.read(a.name, 0, 10)).toBeNull();
    expect(lost).toEqual([['rootF']]);
  });

  it('an own upload lost to a lowered limit is logged, never reported as custody of someone\'s file', async () => {
    const logs: string[] = [];
    served = await ServedBlocks.open(backend, { dir: join(dir, 'index'), limitBytes: 100_000, log: m => logs.push(m) });
    const lost: string[][] = [];
    served.onCustodyLost = f => lost.push(f);
    const own = await block(2000);
    await served.write(own.name, own.bytes, undefined, true);
    await served.keeper.setLimit(0);
    expect(lost).toEqual([]);
    expect(logs.some(l => /own upload/.test(l))).toBe(true);
  });
});
