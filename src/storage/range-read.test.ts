import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Cid } from '../engine/content/cid.js';
import { FileSystemBackend } from './fs-backend.js';
import { RemoteError, S3Backend } from './s3-backend.js';
import { TieredBackend, TierUnavailableError, type RemoteStore } from './tiered-backend.js';
import { UNMETERED } from './transfer-budget.js';

/** Range reads (storage-node block store): what each backend may answer, and what a reader may cost the account. */

const cidOf = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const block = (n: number, size: number) => { const b = new Uint8Array(size).fill(n & 0xff); b[0] = n >> 8; b[1] = n; return { bytes: b, cid: cidOf(b) }; };

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'range-')); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(dir, { recursive: true, force: true }); });

/** An account in memory that counts what it is asked; `rangeFault` may answer a range in its place. */
function account(blocks: { cid: Cid; bytes: Uint8Array }[], delayMs = 0) {
  const held = new Map(blocks.map(b => [b.cid, b.bytes]));
  const a = {
    held, ranges: 0, rangeBytes: 0, reads: 0, inFlight: 0, peak: 0, down: false,
    rangeFault: null as null | (() => Promise<Uint8Array | undefined>),
    readFault: null as null | (() => Promise<Uint8Array | undefined>),
    store: {
      async read(cid: Cid): Promise<Uint8Array | undefined> {
        a.reads++;
        if (a.readFault) return a.readFault();
        return held.get(cid);
      },
      async readRange(cid: Cid, start: number, end: number): Promise<Uint8Array | undefined> {
        a.ranges++;
        a.peak = Math.max(a.peak, ++a.inFlight);
        try {
          if (delayMs) await new Promise(go => setTimeout(go, delayMs));
          if (a.rangeFault) return await a.rangeFault();
          const bytes = held.get(cid)?.slice(start, end);
          a.rangeBytes += bytes?.length ?? 0;
          return bytes;
        } finally { a.inFlight--; }
      },
      async write(cid: Cid, bytes: Uint8Array) { held.set(cid, bytes); },
      async remove(cid: Cid) { held.delete(cid); },
      async entries() {
        if (a.down) throw new RemoteError('LIST got no answer', 'unreachable');
        return [...held].map(([cid, bytes]) => ({ cid, size: bytes.length }));
      },
    } satisfies RemoteStore,
  };
  return a;
}

const tier = async (acc: ReturnType<typeof account>, o: { localBytes?: number; maxDownloads?: number; maxWaiting?: number; now?: () => number } = {}) => {
  const t = await TieredBackend.open(new FileSystemBackend(join(dir, 'local')), acc.store, { localBytes: 0, ...o });
  await t.refresh().catch(() => {});
  return t;
};

describe('tier: range reads of cold blocks', () => {
  it('share the download slots: never more requests at once than maxDownloads, and past maxWaiting refused as busy', async () => {
    const blocks = Array.from({ length: 40 }, (_, i) => block(i, 100_000));
    const acc = account(blocks, 5);
    const t = await tier(acc, { maxDownloads: 4, maxWaiting: 20 });
    const results = await Promise.allSettled(blocks.map(b => t.getRange(b.cid, 0, 16_384)));
    expect(acc.peak).toBeLessThanOrEqual(4);
    const busy = results.filter(r => r.status === 'rejected');
    expect(busy.length).toBeGreaterThan(0);
    for (const r of busy) expect((r as PromiseRejectedResult).reason).toMatchObject({ reason: 'busy' });
    for (const [i, r] of results.entries()) if (r.status === 'fulfilled') expect(r.value).toEqual(blocks[i]!.bytes.slice(0, 16_384));
  });

  it('once ranges of a block have cost its size it is fetched whole and kept: never over twice the block', async () => {
    const b = block(1, 300_000);
    const acc = account([b]);
    const t = await tier(acc, { localBytes: 10_000_000 });
    for (let i = 0; i < 100; i++) {
      expect(Buffer.from((await t.getRange(b.cid, 0, 65_536))!).equals(b.bytes.subarray(0, 65_536))).toBe(true);
      await t.idle();
    }
    expect(acc.reads).toBe(1);
    expect(acc.rangeBytes + acc.reads * b.bytes.length).toBeLessThanOrEqual(2 * b.bytes.length);
  });

  it('honour the wait after a wrong answer: no range is asked of a block the account just sent damaged', async () => {
    const b = block(2, 100_000);
    const acc = account([b]);
    const t = await tier(acc);
    acc.readFault = async () => new Uint8Array(100_000);
    await expect(t.get(b.cid)).rejects.toBeInstanceOf(TierUnavailableError);
    await expect(t.getRange(b.cid, 0, 100)).rejects.toThrow(/wrong answer/);
    expect(acc.ranges).toBe(0);
  });

  it('honour a block\'s refusals: after three, no range is asked of it until retryAt', async () => {
    const b = block(3, 100_000);
    const acc = account([b]);
    const t = await tier(acc);
    acc.rangeFault = async () => { throw new RemoteError('GET refused (403)', 'refused', 403); };
    for (let i = 0; i < 3; i++) await expect(t.getRange(b.cid, 0, 100)).rejects.toBeInstanceOf(TierUnavailableError);
    await expect(t.getRange(b.cid, 0, 100)).rejects.toThrow(/refuses block/);
    expect(acc.ranges).toBe(3);
  });

  it('count failures to reach the account: after three it is left alone for a while', async () => {
    const blocks = [block(4, 1000), block(5, 1000), block(6, 1000), block(7, 1000)];
    const acc = account(blocks);
    const t = await tier(acc);
    acc.rangeFault = async () => { throw new RemoteError('GET got no answer', 'unreachable'); };
    for (const b of blocks.slice(0, 3)) await expect(t.getRange(b.cid, 0, 100)).rejects.toBeInstanceOf(TierUnavailableError);
    await expect(t.getRange(blocks[3]!.cid, 0, 100)).rejects.toThrow(/not answering/);
    expect(acc.ranges).toBe(3);
  });

  it('a reader turned away by the pause does not lengthen it', async () => {
    const b = block(19, 1000);
    const acc = account([b]);
    let now = 0;
    const t = await tier(acc, { now: () => now });
    acc.rangeFault = async () => { throw new RemoteError('GET got no answer', 'unreachable'); };
    for (let i = 0; i < 3; i++) await expect(t.getRange(b.cid, 0, 100)).rejects.toBeInstanceOf(TierUnavailableError);
    now = 500;
    for (let i = 0; i < 5; i++) await expect(t.getRange(b.cid, 0, 100)).rejects.toThrow(/not answering/);
    acc.rangeFault = null;
    now = 1_100;   // past the first pause (1 s after three failures)
    expect(await t.getRange(b.cid, 0, 100)).toEqual(b.bytes.slice(0, 100));
  });

  it('one "no such object" to a range is an outage, not a loss', async () => {
    const b = block(8, 100_000);
    const acc = account([b]);
    const t = await tier(acc);
    acc.rangeFault = async () => undefined;
    await expect(t.getRange(b.cid, 0, 100)).rejects.toBeInstanceOf(TierUnavailableError);
    expect(await t.has(b.cid)).toBe(true);
    expect(await t.sizeOf(b.cid)).toBe(100_000);
    acc.rangeFault = null;
    expect(await t.getRange(b.cid, 0, 100)).toEqual(b.bytes.slice(0, 100));
  });

  it('a range past the end is clipped to the block before it is asked', async () => {
    const b = block(9, 1000);
    const acc = account([b]);
    const spy = vi.spyOn(acc.store, 'readRange');
    const t = await tier(acc);
    expect(await t.getRange(b.cid, 900, 5000)).toEqual(b.bytes.slice(900));
    expect(spy).toHaveBeenCalledWith(b.cid, 900, 1000);
    expect(await t.getRange(b.cid, 1000, 2000)).toEqual(new Uint8Array(0));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('before the first listing, the size of a cold block is not "not held" while the account is unreachable', async () => {
    const b = block(10, 1000);
    const acc = account([b]);
    acc.down = true;
    const t = await tier(acc);
    await expect(t.sizeOf(b.cid)).rejects.toBeInstanceOf(TierUnavailableError);
    acc.down = false;
    expect(await t.sizeOf(b.cid)).toBe(1000);
  });
});

describe('tier: range reads of local blocks', () => {
  it('count as a read, so a block read by ranges outlives one never read again', async () => {
    const [a, b, c] = [block(11, 1000), block(12, 1000), block(13, 1000)];
    const acc = account([]);
    const local = new FileSystemBackend(join(dir, 'local'));
    const t = await TieredBackend.open(local, acc.store, { localBytes: 2000 });
    await t.put(a.cid, a.bytes); await t.put(b.cid, b.bytes); await t.idle();
    expect(await t.getRange(a.cid, 0, 10)).toEqual(a.bytes.slice(0, 10));
    await t.put(c.cid, c.bytes); await t.idle();
    expect([await local.has(a.cid), await local.has(b.cid)]).toEqual([true, false]);
  });
});

describe('FileSystemBackend: sizes and ranges', () => {
  it('clips a range to the block and reads a missing block as undefined', async () => {
    const fsb = new FileSystemBackend(join(dir, 'fs'));
    const b = block(14, 1000);
    await fsb.put(b.cid, b.bytes);
    expect(await fsb.getRange(b.cid, 900, 5000)).toEqual(b.bytes.slice(900));
    expect(await fsb.getRange(b.cid, 2000, 3000)).toEqual(new Uint8Array(0));
    expect(await fsb.getRange(b.cid, 0, 2 ** 40)).toEqual(b.bytes);   // what is allocated is the block, not the range asked
    expect(await fsb.getRange(block(15, 10).cid, 0, 10)).toBeUndefined();
  });

  it('a size it could not ask for throws; only a missing file is "not held"', async () => {
    const fsb = new FileSystemBackend(join(dir, 'fs'));
    const b = block(16, 1000);
    await fsb.put(b.cid, b.bytes);
    expect(await fsb.sizeOf(block(17, 10).cid)).toBeUndefined();
    vi.spyOn(fs, 'stat').mockRejectedValue(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
    await expect(fsb.sizeOf(b.cid)).rejects.toThrow(/EACCES/);
  });
});

describe('S3Backend.readRange', () => {
  function s3(answer: (range: string | undefined) => Response) {
    const seen: (string | undefined)[] = [];
    const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>).range;
      seen.push(range);
      return answer(range);
    }) as typeof fetch;
    const backend = new S3Backend(
      { endpoint: 'http://s3.lan:9000', bucket: 'b', region: 'us-east-1', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
      { budget: UNMETERED, fetch: fetchFn });
    return { backend, seen };
  }
  const cid = block(18, 10).cid;
  const bytes = (n: number, status = 206) => new Response(new Uint8Array(n).buffer as ArrayBuffer, { status, headers: { 'content-length': String(n) } });

  it('asks for exactly the range and returns it', async () => {
    const { backend, seen } = s3(() => bytes(100));
    expect((await backend.readRange(cid, 50, 150))?.length).toBe(100);
    expect(seen).toEqual(['bytes=50-149']);
  });

  it('refuses an empty or bad range without asking', async () => {
    const { backend, seen } = s3(() => bytes(1));
    for (const [a, b] of [[5, 5], [-1, 3], [0.5, 3], [3, 2]] as const) await expect(backend.readRange(cid, a, b)).rejects.toBeInstanceOf(RangeError);
    expect(seen).toEqual([]);
  });

  it('only "NoSuchKey" is "not held"; another 404 or a refusal throws', async () => {
    expect(await s3(() => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })).backend.readRange(cid, 0, 10)).toBeUndefined();
    await expect(s3(() => new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 })).backend.readRange(cid, 0, 10)).rejects.toMatchObject({ reason: 'refused' });
    await expect(s3(() => new Response('denied', { status: 403 })).backend.readRange(cid, 0, 10)).rejects.toMatchObject({ reason: 'refused' });
  });

  it('a whole answer to a range that does not start at 0 is a wrong answer', async () => {
    await expect(s3(() => bytes(10, 200)).backend.readRange(cid, 5, 15)).rejects.toMatchObject({ reason: 'wrong-answer' });
    expect((await s3(() => bytes(10, 200)).backend.readRange(cid, 0, 10))?.length).toBe(10);
  });
});
