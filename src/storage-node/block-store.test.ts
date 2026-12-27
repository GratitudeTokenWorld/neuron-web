import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCID } from '../network/smoke/cid.js';
import { FileSystemBackend } from '../storage/fs-backend.js';
import { PackBackend } from '../storage/pack-backend.js';
import { S3Backend } from '../storage/s3-backend.js';
import { TieredBackend } from '../storage/tiered-backend.js';
import { UNMETERED } from '../storage/transfer-budget.js';
import { BlockStore, serveBlock, StoreUnavailableError } from './block-store.js';

/** An S3 in memory, answering `Range: bytes=a-b` with 206 as the real one does, and counting the bytes it sends. */
function fakeS3() {
  const objects = new Map<string, Uint8Array>();
  const s = { objects, sent: 0, down: false, ignoreRange: false, fetch: undefined as unknown as typeof fetch };
  s.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (s.down) throw new TypeError('fetch failed');
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (url.searchParams.get('list-type') === '2') {
      const keys = [...objects.keys()].sort();
      return new Response(`<ListBucketResult>${keys.map(k => `<Contents><Key>${k}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join('')}<IsTruncated>false</IsTruncated></ListBucketResult>`);
    }
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
    if (method === 'PUT') { objects.set(key, new Uint8Array(init!.body as ArrayBuffer)); return new Response(null); }
    if (method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
    const held = objects.get(key);
    if (!held) return new Response(method === 'HEAD' ? null : '<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    if (method === 'HEAD') return new Response(null, { headers: { 'content-length': String(held.length) } });
    const m = s.ignoreRange ? null : headers.range?.match(/^bytes=(\d+)-(\d+)$/);
    const body = m ? held.slice(Number(m[1]), Number(m[2]) + 1) : held.slice();
    s.sent += body.length;
    return new Response(body.buffer as ArrayBuffer, { status: m ? 206 : 200, headers: { 'content-length': String(body.length) } });
  }) as typeof fetch;
  return s;
}

interface Subject { store: BlockStore; s3?: ReturnType<typeof fakeS3>; reopen?: () => Promise<BlockStore>; close: () => Promise<void> }

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'block-store-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const account = (s3: ReturnType<typeof fakeS3>) => new S3Backend(
  { endpoint: 'http://s3.lan:9000', bucket: 'b', region: 'us-east-1', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
  { budget: UNMETERED, fetch: s3.fetch });

const SUBJECTS: Record<string, () => Promise<Subject>> = {
  'file per block': async () => {
    const open = async () => new BlockStore(new FileSystemBackend(join(dir, 'fs')));
    return { store: await open(), reopen: open, close: async () => {} };
  },
  packed: async () => {
    let pack = await PackBackend.open(join(dir, 'pack'));
    return {
      store: new BlockStore(pack),
      reopen: async () => { await pack.close(); pack = await PackBackend.open(join(dir, 'pack')); return new BlockStore(pack); },
      close: () => pack.close(),
    };
  },
  // localBytes 0: nothing stays on the disk, so every read is the account's.
  'tiered, cold': async () => {
    const s3 = fakeS3();
    const t = await TieredBackend.open(new FileSystemBackend(join(dir, 'local')), account(s3), { localBytes: 0 });
    return { store: new BlockStore(t), s3, close: () => t.idle() };
  },
  'tiered, warm': async () => {
    const s3 = fakeS3();
    const local = new FileSystemBackend(join(dir, 'local'));
    const t = await TieredBackend.open(local, account(s3), { localBytes: 10_000_000 });
    return { store: new BlockStore(t), s3, close: () => t.idle() };
  },
};

async function block(size: number) {
  const bytes = new Uint8Array(randomBytes(size));
  return { bytes, name: await computeCID(bytes) };
}
const get = (store: BlockStore, name: string, headers: Record<string, string> = {}, method = 'GET') =>
  serveBlock(store, new Request(`http://node/block/${name}`, { method, headers }));

describe.each(Object.keys(SUBJECTS))('block store contract: %s', (kind) => {
  let sub: Subject;
  beforeEach(async () => { sub = await SUBJECTS[kind]!(); });
  afterEach(async () => { await sub.close(); });

  it('stores by the app name, dedups, sizes, lists and counts without a walk', async () => {
    const a = await block(100), b = await block(300_000);
    expect(await sub.store.write(a.name, a.bytes)).toBe(100);
    expect(await sub.store.write(b.name, b.bytes)).toBe(300_000);
    expect(await sub.store.write(a.name, a.bytes)).toBe(0);
    expect(await sub.store.size(a.name)).toBe(100);
    expect(await sub.store.size(b.name)).toBe(300_000);
    expect((await sub.store.names()).sort()).toEqual([a.name, b.name].sort());
    const list = vi.spyOn(sub.store.backend, 'list');
    expect(await sub.store.bytesUsed()).toBe(300_100);
    expect(list).not.toHaveBeenCalled();
    expect(await sub.store.delete(a.name)).toBe(100);
    expect(await sub.store.bytesUsed()).toBe(300_000);
    expect(await sub.store.size(a.name)).toBeUndefined();
  });

  it('a 16 KB probe reads 16 KB, not the block', async () => {
    const b = await block(300_000);
    await sub.store.write(b.name, b.bytes);
    if (kind === 'tiered, warm') await (sub.store.backend as TieredBackend).idle();
    const whole = vi.spyOn(sub.store.backend, 'get');
    const sentBefore = sub.s3?.sent ?? 0;
    const res = await get(sub.store, b.name, { range: 'bytes=1000-17383' });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 1000-17383/300000');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(b.bytes.slice(1000, 17384));
    expect(whole).not.toHaveBeenCalled();
    if (kind === 'tiered, cold') expect(sub.s3!.sent - sentBefore).toBe(16_384);
    if (kind === 'tiered, warm') expect(sub.s3!.sent - sentBefore).toBe(0);
  });

  it('serves whole blocks, ranges, HEAD and 416 as block-server.ts does', async () => {
    const b = await block(20_000);
    await sub.store.write(b.name, b.bytes);
    const all = await get(sub.store, b.name);
    expect(all.status).toBe(200);
    expect(new Uint8Array(await all.arrayBuffer())).toEqual(b.bytes);
    const tail = await get(sub.store, b.name, { range: 'bytes=19990-99999' });
    expect(tail.status).toBe(206);
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(b.bytes.slice(19_990));
    const past = await get(sub.store, b.name, { range: 'bytes=20000-20010' });
    expect(past.status).toBe(416);
    expect(past.headers.get('content-range')).toBe('bytes */20000');
    const head = await get(sub.store, b.name, {}, 'HEAD');
    expect([head.status, head.headers.get('content-length')]).toEqual([200, '20000']);
    expect((await get(sub.store, b.name, { range: 'bytes=5-' })).status).toBe(200);   // other forms: the whole block
  });

  it('refuses bytes that are not the named block, and names no block can have', async () => {
    const a = await block(100), b = await block(100);
    await expect(sub.store.write(a.name, b.bytes)).rejects.toThrow(/not block/);
    await expect(sub.store.write('../../etc/passwd', a.bytes)).rejects.toThrow(/not block/);
    // The hex key is the backend's spelling, not a second name for the block.
    const hex = Buffer.from(await crypto.subtle.digest('SHA-256', a.bytes)).toString('hex');
    await expect(sub.store.write(hex, a.bytes)).rejects.toThrow(/not block/);
    await sub.store.write(a.name, a.bytes);
    expect(await sub.store.size(hex)).toBeUndefined();
    expect((await get(sub.store, hex)).status).toBe(404);
    await sub.store.delete(a.name);
    expect(await sub.store.bytesUsed()).toBe(0);
    expect((await get(sub.store, 'bafyfoo')).status).toBe(404);
    expect((await get(sub.store, a.name)).status).toBe(404);
  });

  it('a backend that cannot answer is 503, never 404, and the block is still held after', async () => {
    const b = await block(5_000);
    await sub.store.write(b.name, b.bytes);
    if (sub.s3) {
      await (sub.store.backend as TieredBackend).idle();
      sub.s3.down = true;
    }
    const fail = () => Promise.reject(Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }));
    const spies = sub.s3 && kind === 'tiered, cold' ? [] : [
      vi.spyOn(sub.store.backend, 'sizeOf').mockImplementation(fail),
      vi.spyOn(sub.store.backend, 'getRange').mockImplementation(fail),
    ];
    if (kind === 'tiered, cold') {
      // An outage on a cold block: the size is known from the listing, the bytes are not reachable.
      const res = await get(sub.store, b.name, { range: 'bytes=0-99' });
      expect(res.status).toBe(503);
      expect((await get(sub.store, b.name)).status).toBe(503);
    } else {
      expect((await get(sub.store, b.name)).status).toBe(503);
    }
    for (const s of spies) s.mockRestore();
    if (sub.s3) sub.s3.down = false;
    expect(await sub.store.size(b.name)).toBe(5_000);
    expect((await get(sub.store, b.name)).status).toBe(200);
  });

  it('an account that ignores ranges is not charged the block and not read as a loss', async () => {
    if (kind !== 'tiered, cold') return;
    const b = await block(300_000);
    await sub.store.write(b.name, b.bytes);
    sub.s3!.ignoreRange = true;
    expect((await get(sub.store, b.name, { range: 'bytes=0-16383' })).status).toBe(503);
    sub.s3!.ignoreRange = false;
    expect(await sub.store.size(b.name)).toBe(300_000);
  });

  it('paused: still serves what it holds, takes in nothing', async () => {
    const a = await block(100), b = await block(100);
    await sub.store.write(a.name, a.bytes);
    sub.store.paused = true;
    await expect(sub.store.write(b.name, b.bytes)).rejects.toBeInstanceOf(StoreUnavailableError);
    expect((await get(sub.store, a.name)).status).toBe(200);
    expect(await sub.store.size(b.name)).toBeUndefined();
  });

  it('what was stored is there after a restart', async () => {
    if (!sub.reopen) return;
    const b = await block(70_000);
    await sub.store.write(b.name, b.bytes);
    sub.store = await sub.reopen();
    expect(await sub.store.size(b.name)).toBe(70_000);
    expect(await sub.store.bytesUsed()).toBe(70_000);
    expect(await sub.store.read(b.name, 0, 70_000)).toEqual(b.bytes);
  });
});

describe('serveBlock: what each answer means', () => {
  const fsStore = () => new BlockStore(new FileSystemBackend(join(dir, 'fs')));

  it('a read shorter than the size given is 503, never a short 200', async () => {
    const store = fsStore();
    const b = await block(1_000);
    await store.write(b.name, b.bytes);
    vi.spyOn(store, 'read').mockResolvedValue(b.bytes.slice(0, 10));
    const counts = { bytesServed: 0, unavailable: 0 };
    const res = await serveBlock(store, new Request(`http://node/block/${b.name}`), counts);
    expect(res.status).toBe(503);
    expect(counts).toEqual({ bytesServed: 0, unavailable: 1 });
  });

  it('a block gone between its size and its bytes is 404', async () => {
    const store = fsStore();
    const b = await block(1_000);
    await store.write(b.name, b.bytes);
    vi.spyOn(store, 'read').mockResolvedValue(undefined);
    expect((await get(store, b.name)).status).toBe(404);
    // A server's blocks say "not held" with null (LocalBlocks): the same miss, not an outage.
    const nulls = { size: async () => 1_000, read: async () => null };
    expect((await serveBlock(nulls, new Request(`http://node/block/${b.name}`))).status).toBe(404);
  });

  it('HEAD reads no bytes and sends none', async () => {
    const store = fsStore();
    const b = await block(1_000);
    await store.write(b.name, b.bytes);
    const read = vi.spyOn(store, 'read');
    const res = await get(store, b.name, { range: 'bytes=0-99' }, 'HEAD');
    expect([res.status, res.headers.get('content-length'), res.headers.get('content-range')]).toEqual([206, '100', 'bytes 0-99/1000']);
    expect(await res.arrayBuffer()).toHaveProperty('byteLength', 0);
    expect(read).not.toHaveBeenCalled();
  });
});
