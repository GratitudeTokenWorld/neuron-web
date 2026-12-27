import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryBackend } from '../engine/content/backend.js';
import { FileSystemBackend } from './fs-backend.js';
import { S3Backend } from './s3-backend.js';
import { TieredBackend, TierUnavailableError, type TieredOptions } from './tiered-backend.js';
import { TransferBudget, UNMETERED, type BudgetLimits, type TransferMeter } from './transfer-budget.js';

// Hundreds of durable writes: about 5 ms each on a Linux disk.
vi.setConfig({ testTimeout: 60_000 });

const KEY_ID = 'AKIDEXAMPLE', SECRET = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const cidOf = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
/** `size` bytes that differ per `n`. */
const block = (n: number, size = 1000) => { const b = new Uint8Array(size).fill(n); b[0] = n >> 8; return { bytes: b, cid: cidOf(b) }; };

type Fault = (req: IncomingMessage, res: ServerResponse, held: Uint8Array | undefined) => boolean | Promise<boolean>;

/** A small S3 over real HTTP. `fault` may answer in its place; it returns true when it did. */
class FakeS3 {
  readonly objects = new Map<string, Uint8Array>();
  readonly seen: string[] = [];
  fault: Fault | null = null;
  bytesSent = 0;
  pageSize = 1000;
  private constructor(private readonly server: Server) {}

  static async start(): Promise<FakeS3> {
    const server = createServer((req, res) => void s3.answer(req, res));
    const s3 = new FakeS3(server);
    await new Promise<void>(go => server.listen(0, '127.0.0.1', go));
    return s3;
  }
  get endpoint() { return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`; }
  count(method: string) { return this.seen.filter(m => m === method).length; }
  stop() { this.server.closeAllConnections(); return new Promise(go => this.server.close(go)); }
  /** Puts an object there without the node: another node, or before this one started. */
  seed(b: { cid: string; bytes: Uint8Array }) { this.objects.set(`${b.cid.slice(0, 2)}/${b.cid}`, b.bytes); }
  drop(cid: string) { this.objects.delete(`${cid.slice(0, 2)}/${cid}`); }

  private async answer(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, 'http://x');
    const listing = url.searchParams.has('list-type');
    this.seen.push(listing ? 'LIST' : req.method!);
    const parts: Buffer[] = [];
    for await (const p of req) parts.push(p as Buffer);
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
    const held = this.objects.get(key);
    if (await this.fault?.(req, res, held)) return;
    if (listing) {
      const after = url.searchParams.get('continuation-token') ?? '';
      const keys = [...this.objects.keys()].filter(k => k > after).sort();
      const page = keys.slice(0, this.pageSize), more = keys.length > page.length;
      res.end(`<?xml version="1.0"?><ListBucketResult xmlns="x">${page.map(k => `<Contents><Key>${k}</Key><Size>${this.objects.get(k)!.length}</Size></Contents>`).join('')}`
        + `<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ''}</ListBucketResult>`);
    } else if (req.method === 'PUT') {
      const body = Buffer.concat(parts);
      if (cidOf(body) !== req.headers['x-amz-content-sha256']) { res.writeHead(400).end(); return; }
      this.objects.set(key, new Uint8Array(body));
      res.end();
    } else if (req.method === 'DELETE') {
      this.objects.delete(key);
      res.writeHead(204).end();
    } else if (!held) {
      res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
    } else {
      res.writeHead(200, { 'content-length': held.length });
      if (req.method === 'GET') this.bytesSent += held.length;
      res.end(req.method === 'HEAD' ? undefined : held);
    }
  }
}

const status = (code: number, only = 'GET'): Fault => (req, res) => {
  if (req.method !== only) return false;
  res.writeHead(code).end(`<Error><AWSAccessKeyId>${KEY_ID}</AWSAccessKeyId></Error>`);
  return true;
};

let s3: FakeS3;
let dir: string;
let clock: number;
let log: string[];
beforeEach(async () => {
  s3 = await FakeS3.start();
  dir = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'tier-'));
  clock = 0;
  log = [];
});
afterEach(async () => { await s3.stop(); await fs.rm(dir, { recursive: true, force: true }); });

const account = (budget: TransferMeter = UNMETERED, timeoutMs = 5000) => new S3Backend(
  { endpoint: s3.endpoint, bucket: 'b', region: 'us-east-1', accessKeyId: KEY_ID, secretAccessKey: SECRET, timeoutMs, maxBlockBytes: 64 * 1024 }, { budget });
async function tier(o: Partial<TieredOptions> = {}, local = new MemoryBackend(), remote = account()) {
  const t = await TieredBackend.open(local, remote, { localBytes: 10_000, now: () => clock, log: m => log.push(m), ...o });
  return { t, local };
}
const reason = (p: Promise<unknown>) => p.then(() => 'resolved', (e: unknown) => e instanceof TierUnavailableError ? e.reason : `other: ${String(e)}`);
const gate = () => { let open!: () => void; const shut = new Promise<void>(go => { open = go; }); return { shut, open }; };
const until = async (ok: () => boolean) => { for (let i = 0; i < 1000 && !ok(); i++) await new Promise(go => setTimeout(go, 2)); expect(ok()).toBe(true); };

describe('TieredBackend — the BlockBackend contract', () => {
  it('stores on both tiers, dedups, lists, counts once and deletes', async () => {
    const { t, local } = await tier();
    const a = block(1);
    expect(await t.put(a.cid, a.bytes)).toBe(1000);
    expect(await t.put(a.cid, a.bytes)).toBe(0);
    expect(s3.count('PUT')).toBe(1);
    expect(s3.count('HEAD')).toBe(0);
    expect(await local.has(a.cid)).toBe(true);
    expect(await t.list()).toEqual([a.cid]);
    expect(await t.bytesUsed()).toBe(1000);
    expect([...(await t.get(a.cid))!]).toEqual([...a.bytes]);
    expect(s3.count('GET')).toBe(0);
    expect(await t.delete(a.cid)).toBe(1000);
    expect(await t.delete(a.cid)).toBe(0);
    expect(await t.has(a.cid)).toBe(false);
    expect(await t.get(a.cid)).toBeUndefined();
    expect(s3.objects.size).toBe(0);
    expect(await local.list()).toEqual([]);
  });

  it('works over a real disk across a restart, with a listing of several pages', async () => {
    s3.pageSize = 2;
    const blocks = [1, 2, 3, 4, 5].map(n => block(n));
    const { t } = await tier({ localBytes: 2000 }, new FileSystemBackend(dir) as never);
    for (const b of blocks) await t.put(b.cid, b.bytes);
    await t.idle();
    const { t: again } = await tier({ localBytes: 2000 }, new FileSystemBackend(dir) as never);
    expect((await again.list()).sort()).toEqual(blocks.map(b => b.cid).sort());
    expect(await again.bytesUsed()).toBe(5000);
    expect(s3.count('LIST')).toBe(1 + 3);
    for (const b of blocks.reverse()) expect(cidOf((await again.get(b.cid))!)).toBe(b.cid);
    expect(s3.count('GET')).toBe(3);
    await again.idle();
  });

  it('an unknown block costs no request', async () => {
    const { t } = await tier();
    await t.list();
    for (let n = 0; n < 50; n++) expect(await t.get(block(n).cid)).toBeUndefined();
    expect(s3.seen).toEqual(['LIST']);
  });

  it('refuses bytes that are not the block they are named', async () => {
    const { t } = await tier();
    await expect(t.put(block(1).cid, block(2).bytes)).rejects.toThrow(/not that block/);
    expect(s3.objects.size).toBe(0);
  });
});

describe('TieredBackend — put never claims a copy that is not there', () => {
  it('rejects when the account refuses, and holds nothing', async () => {
    const { t, local } = await tier();
    const a = block(1);
    s3.fault = status(503, 'PUT');
    expect(await reason(t.put(a.cid, a.bytes))).toBe('unreachable');
    expect(await t.has(a.cid)).toBe(false);
    expect(await local.has(a.cid)).toBe(false);
    s3.fault = null;
    expect(await t.put(a.cid, a.bytes)).toBe(1000);
  });

  it('does not resolve before the account has answered', async () => {
    const { t } = await tier();
    const g = gate();
    s3.fault = async (req) => { if (req.method === 'PUT') await g.shut; return false; };
    const a = block(1);
    let done = false;
    const put = t.put(a.cid, a.bytes).then(() => { done = true; });
    await until(() => s3.count('PUT') === 1);
    expect(done).toBe(false);
    expect(await t.has(a.cid)).toBe(false);
    g.open();
    await put;
    expect(await t.has(a.cid)).toBe(true);
  });

  it('a full or broken local disk does not fail a put the account accepted', async () => {
    const local = new MemoryBackend();
    local.put = async () => { throw new Error('ENOSPC'); };
    const { t } = await tier({}, local);
    const a = block(1);
    expect(await t.put(a.cid, a.bytes)).toBe(1000);
    expect(cidOf((await t.get(a.cid))!)).toBe(a.cid);
    expect(log.join()).toContain('ENOSPC');
  });

  it('two puts of one block upload it once', async () => {
    const { t } = await tier();
    const a = block(1);
    expect((await Promise.all([t.put(a.cid, a.bytes), t.put(a.cid, a.bytes)])).sort()).toEqual([0, 1000]);
    expect(s3.count('PUT')).toBe(1);
  });
});

describe('TieredBackend — an unreachable account is not a loss', () => {
  it('still says what it holds, serves local blocks, and throws for the rest', async () => {
    const hot = block(1), cold = block(2);
    s3.seed(cold);
    const { t } = await tier();
    await t.put(hot.cid, hot.bytes);
    await s3.stop();
    expect(await t.has(cold.cid)).toBe(true);
    expect((await t.list()).sort()).toEqual([hot.cid, cold.cid].sort());
    expect(await t.bytesUsed()).toBe(2000);
    expect(await t.get(hot.cid)).toBeDefined();
    expect(await reason(t.get(cold.cid))).toBe('unreachable');
    expect(await t.has(cold.cid)).toBe(true);
    expect(await t.has(block(3).cid)).toBe(false);
  });

  it('before the first listing it answers only from the disk, and never "no"', async () => {
    const a = block(1);
    const local = new MemoryBackend();
    await local.put(a.cid, a.bytes);
    s3.seed(a);
    s3.fault = status(503);
    const { t } = await tier({}, local);
    expect(await t.has(a.cid)).toBe(true);
    expect(await t.get(a.cid)).toBeDefined();
    for (const p of [t.has(block(2).cid), t.get(block(2).cid), t.list(), t.bytesUsed(), t.put(block(2).cid, block(2).bytes), t.delete(a.cid)]) {
      expect(await reason(p)).toBe('unreachable');
    }
    expect((await t.state()).remote).toBeNull();
    s3.fault = null;
    clock += 60_000;
    expect(await t.has(block(2).cid)).toBe(false);
    expect(await t.list()).toEqual([a.cid]);
  });

  it('leaves a failing account alone for a while, then tries again', async () => {
    const a = block(1);
    s3.seed(a);
    const { t } = await tier();
    await t.list();
    s3.fault = status(503);
    for (let i = 0; i < 20; i++) expect(await reason(t.get(a.cid))).toBe('unreachable');
    expect(s3.count('GET')).toBe(3);
    s3.fault = null;
    clock += 1000;
    expect(await t.get(a.cid)).toBeDefined();
    expect((await t.state()).failures).toBe(0);
  });

  it('gives up on a server that drips its answer', async () => {
    const a = block(1);
    s3.seed(a);
    s3.fault = (req, res) => {
      if (req.method !== 'GET' || req.url!.includes('list-type')) return false;
      res.writeHead(200, { 'content-length': 1000 }).write('x');
      return true;
    };
    const { t } = await tier({}, undefined, account(UNMETERED, 200));
    expect(await reason(t.get(a.cid))).toBe('unreachable');
    expect(await t.has(a.cid)).toBe(true);
  });
});

describe('TieredBackend — an account that lies', () => {
  const wrong: [string, Fault][] = [
    ['wrong bytes', (_q, res) => { res.end(new Uint8Array(1000).fill(9)); return true; }],
    ['wrong length, announced', (_q, res) => { res.writeHead(200, { 'content-length': 10 }).end(new Uint8Array(10)); return true; }],
    ['too few bytes, unannounced', (_q, res) => { res.write(new Uint8Array(10)); res.end(); return true; }],
    ['too many bytes, unannounced', (_q, res) => { res.write(new Uint8Array(60_000)); res.end(new Uint8Array(60_000)); return true; }],
    ['no such object', (_q, res) => { res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>'); return true; }],
  ];
  it.each(wrong)('%s: never served, never cached, believed the second time', async (name, fault) => {
    const a = block(1);
    s3.seed(a);
    const { t, local } = await tier();
    await t.list();
    s3.fault = (req, res, held) => req.method === 'GET' && !req.url!.includes('list-type') && fault(req, res, held);
    for (let i = 0; i < 5; i++) expect(await reason(t.get(a.cid))).toBe('unreachable');
    expect(s3.count('GET')).toBe(1);          // the bad answer is paid for once, not once a reader
    expect(await t.has(a.cid)).toBe(true);
    clock += 60_000;
    expect(await t.get(a.cid)).toBeUndefined();
    expect(await t.has(a.cid)).toBe(false);
    expect(await t.list()).toEqual([]);
    expect(await t.bytesUsed()).toBe(0);
    expect(await local.list()).toEqual([]);
    expect((await t.state()).damaged).toBe(name === 'no such object' ? 0 : 1);
    s3.fault = null;
    expect(await t.put(a.cid, a.bytes)).toBe(1000);   // a real upload, though the key exists
    expect(s3.count('PUT')).toBe(1);
    expect(await t.get(a.cid)).toBeDefined();
  });

  it('one odd answer does no harm', async () => {
    const a = block(1);
    s3.seed(a);
    const { t } = await tier();
    await t.list();
    s3.fault = (_q, res) => { res.end('<html>sign in</html>'); return true; };
    expect(await reason(t.get(a.cid))).toBe('unreachable');
    s3.fault = null;
    clock += 60_000;
    expect(await t.get(a.cid)).toBeDefined();
  });

  it('a page that is not a listing does not empty the node', async () => {
    const a = block(1);
    s3.seed(a);
    const { t } = await tier();
    await t.list();
    s3.fault = (_q, res) => { res.end('<html>sign in</html>'); return true; };
    expect(await reason(t.refresh())).toBe('unreachable');
    expect(await t.list()).toEqual([a.cid]);
  });
});

describe('TieredBackend — the local tier', () => {
  it('stays inside its limit and keeps what is read again through a scan of everything', async () => {
    const popular = [1, 2, 3].map(n => block(n));
    const rest = Array.from({ length: 40 }, (_, i) => block(100 + i));
    for (const b of [...popular, ...rest]) s3.seed(b);
    const { t, local } = await tier({ localBytes: 5000 });
    for (let i = 0; i < 2; i++) for (const b of popular) { await t.get(b.cid); await t.idle(); }
    for (const b of rest) {
      await t.get(b.cid);
      await t.idle();
      expect(await local.bytesUsed()).toBeLessThanOrEqual(5000);
    }
    for (const b of popular) expect(await local.has(b.cid)).toBe(true);
    expect((await t.list()).length).toBe(43);     // evicted is still held
  });

  it('never evicts a block the account does not have, and uploads it when it is put again', async () => {
    const lone = block(1);
    const local = new MemoryBackend();
    await local.put(lone.cid, lone.bytes);
    const { t } = await tier({ localBytes: 2000 }, local);
    expect(await t.list()).toEqual([lone.cid]);
    for (let n = 10; n < 20; n++) await t.put(block(n).cid, block(n).bytes);
    expect(await local.has(lone.cid)).toBe(true);
    expect(await local.bytesUsed()).toBe(2000);
    // The caller's record of it changes nothing: the account did not list it, so its only copy stays unevictable.
    await t.vouch(lone.cid, 900);
    expect((await t.state())).toMatchObject({ localOnly: 1, remote: { blocks: 10 } });
    expect(await t.bytesUsed()).toBe(11_000);
    expect(await t.put(lone.cid, lone.bytes)).toBe(0);
    expect(s3.count('PUT')).toBe(11);
    expect((await t.state()).localOnly).toBe(0);
    expect(await t.bytesUsed()).toBe(11_000);
    expect(await t.delete(lone.cid)).toBe(1000);
  });

  it('a block that vanished from the account is kept while the disk has it', async () => {
    const a = block(1), b = block(2);
    const { t } = await tier();
    await t.put(a.cid, a.bytes);
    s3.seed(b);
    await t.get(b.cid);
    s3.drop(a.cid);
    await t.refresh();
    expect((await t.list()).sort()).toEqual([a.cid, b.cid].sort());
    expect((await t.state()).localOnly).toBe(1);
    expect(await t.get(a.cid)).toBeDefined();
  });

  it('a damaged local copy is replaced from the account', async () => {
    const a = block(1);
    const { t, local } = await tier();
    await t.put(a.cid, a.bytes);
    await local.delete(a.cid);
    await local.put(a.cid, block(9).bytes);
    expect(cidOf((await t.get(a.cid))!)).toBe(a.cid);
    await t.idle();
    expect(cidOf((await local.get(a.cid))!)).toBe(a.cid);
    expect(s3.count('GET')).toBe(1);
  });

  it('shrinks to a lowered limit at start', async () => {
    const local = new MemoryBackend();
    for (let n = 0; n < 8; n++) { const b = block(n); s3.seed(b); await local.put(b.cid, b.bytes); }
    const { t } = await tier({ localBytes: 3000 }, local);
    await t.idle();
    expect(await local.bytesUsed()).toBe(3000);
    expect((await t.list()).length).toBe(8);
  });
});

describe('TieredBackend — many readers', () => {
  it('any number of readers of one cold block cause one download', async () => {
    const a = block(1);
    s3.seed(a);
    const { t } = await tier();
    const g = gate();
    s3.fault = async (req) => { if (req.method === 'GET' && !req.url!.includes('list-type')) await g.shut; return false; };
    const reads = Array.from({ length: 200 }, () => t.get(a.cid));
    await until(() => s3.count('GET') === 1);
    reads.push(t.get(a.cid));
    g.open();
    for (const b of await Promise.all(reads)) expect(cidOf(b!)).toBe(a.cid);
    await t.get(a.cid);
    await t.idle();
    await t.get(a.cid);
    expect(s3.count('GET')).toBe(1);
  });

  it('downloads a few at a time, queues a bounded number and refuses the rest at once', async () => {
    const blocks = Array.from({ length: 10 }, (_, n) => block(n));
    blocks.forEach(b => s3.seed(b));
    const { t } = await tier({ maxDownloads: 2, maxWaiting: 3 });
    await t.list();
    const g = gate();
    let open = 0, most = 0;
    s3.fault = async () => { most = Math.max(most, ++open); await g.shut; open--; return false; };
    const reads = blocks.map(b => reason(t.get(b.cid)));
    await until(() => open === 2);
    expect(await t.state()).toMatchObject({ downloading: 2, waiting: 3 });
    g.open();
    expect((await Promise.all(reads)).sort()).toEqual([...Array(5).fill('busy'), ...Array(5).fill('resolved')]);
    await t.idle();
    expect(most).toBe(2);
    expect(await t.state()).toMatchObject({ downloading: 0, waiting: 0 });
  });
});

describe('TieredBackend — delete', () => {
  it('the account fails: throws, still held, and a second call finishes it', async () => {
    const { t, local } = await tier();
    const a = block(1);
    await t.put(a.cid, a.bytes);
    s3.fault = status(500, 'DELETE');
    expect(await reason(t.delete(a.cid))).toBe('unreachable');
    expect(await t.has(a.cid)).toBe(true);
    expect(await t.bytesUsed()).toBe(1000);
    expect(await local.has(a.cid)).toBe(false);
    s3.fault = null;
    expect(await t.get(a.cid)).toBeDefined();
    expect(await t.delete(a.cid)).toBe(1000);
    expect(s3.objects.size).toBe(0);
  });

  it('the local disk fails: throws before the account is touched', async () => {
    const { t, local } = await tier();
    const a = block(1);
    await t.put(a.cid, a.bytes);
    const real = local.delete.bind(local);
    local.delete = async () => { throw new Error('EIO'); };
    expect(await reason(t.delete(a.cid))).toBe('local');
    expect(s3.objects.size).toBe(1);
    expect(await t.get(a.cid)).toBeDefined();
    local.delete = real;
    expect(await t.delete(a.cid)).toBe(1000);
    expect(await t.has(a.cid)).toBe(false);
  });

  it('a download under way does not bring the block back', async () => {
    const a = block(1);
    s3.seed(a);
    const { t, local } = await tier();
    await t.list();
    const g = gate();
    s3.fault = async (req) => { if (req.method === 'GET') await g.shut; return false; };
    const read = t.get(a.cid);
    await until(() => s3.count('GET') === 1);
    expect(await t.delete(a.cid)).toBe(1000);
    expect(await t.get(a.cid)).toBeUndefined();
    g.open();
    await read;
    await t.idle();
    expect(await local.list()).toEqual([]);
    expect(await t.has(a.cid)).toBe(false);
  });

  it('a download that ends while the account is still deleting leaves no local copy', async () => {
    const a = block(1);
    s3.seed(a);
    const { t, local } = await tier();
    await t.list();
    const get = gate(), del = gate();
    s3.fault = async (req) => { await (req.method === 'GET' ? get : del).shut; return false; };
    const read = t.get(a.cid);
    await until(() => s3.count('GET') === 1);
    const gone = t.delete(a.cid);
    await until(() => s3.count('DELETE') === 1);
    get.open();
    await read;
    await new Promise(go => setTimeout(go, 20));
    expect(await local.list()).toEqual([]);
    del.open();
    expect(await gone).toBe(1000);
    expect(await t.has(a.cid)).toBe(false);
  });

  it('writes and deletes during a listing are not undone by it', async () => {
    const old = block(1), fresh = block(2);
    s3.seed(old);
    const { t } = await tier();
    await t.list();
    const g = gate();
    const before = [...s3.objects];
    s3.fault = async (req, res) => {
      if (!req.url!.includes('list-type')) return false;
      await g.shut;
      res.end(`<ListBucketResult>${before.map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size></Contents>`).join('')}</ListBucketResult>`);
      return true;
    };
    const refresh = t.refresh();
    await until(() => s3.count('LIST') === 2);
    await t.put(fresh.cid, fresh.bytes);
    await t.delete(old.cid);
    g.open();
    await refresh;
    expect(await t.list()).toEqual([fresh.cid]);
    expect(await t.bytesUsed()).toBe(1000);
  });
});

describe('TieredBackend with a budget — a hostile reader cannot run up a bill', () => {
  const MB = 1e6;
  const limits: BudgetLimits = { period: 'month', downloadBytes: 8 * MB, reads: 1000, writes: 100 };
  const start = (over: Partial<BudgetLimits> = {}, now = Date.now) =>
    TransferBudget.open(join(dir, 'budget.json'), { ...limits, ...over }, { blockBytes: 50_000, now });

  it('stops the account at the limit, keeps serving the disk, and a restart changes nothing', async () => {
    const popular = block(1, 50_000);
    const cold = Array.from({ length: 200 }, (_, n) => block(300 + n, 50_000));
    for (const b of [popular, ...cold]) s3.seed(b);
    let budget = await start();
    const { t, local } = await tier({ localBytes: 150_000 }, undefined, account(budget));
    await t.get(popular.cid); await t.idle(); await t.get(popular.cid);
    const got = await Promise.all(cold.map(b => reason(t.get(b.cid))));
    expect(got.filter(r => r === 'budget').length).toBeGreaterThan(100);
    expect(got.every(r => r === 'budget' || r === 'resolved')).toBe(true);
    expect(s3.bytesSent).toBeLessThanOrEqual(4 * MB);         // the other half is kept for listing it again
    expect(s3.bytesSent).toBeGreaterThan(3.8 * MB);
    expect(budget.state()).toMatchObject({ readsBlocked: true, downloadBytes: { blocked: true, limit: 8 * MB } });
    expect(await t.get(popular.cid)).toBeDefined();
    expect(await t.has(cold[199]!.cid)).toBe(true);
    const mine = block(7);
    expect(await t.put(mine.cid, mine.bytes)).toBe(1000);     // uploads go on

    await t.idle();
    const sent = s3.bytesSent;
    budget = await start();                                   // killed and started again
    const { t: again } = await tier({ localBytes: 150_000 }, local, account(budget));
    expect(await again.get(popular.cid)).toBeDefined();
    expect(await reason(again.get(cold[199]!.cid))).toBe('budget');
    expect(s3.bytesSent).toBe(sent);
  });

  it('broken transfers are counted in full', async () => {
    const a = block(1, 50_000);
    s3.seed(a);
    s3.fault = (req, res, held) => {
      if (req.method !== 'GET' || !held) return false;
      res.writeHead(200, { 'content-length': held.length }).write(held.slice(0, 20_000), () => res.destroy());
      return true;
    };
    const budget = await start();
    const { t } = await tier({}, undefined, account(budget));
    await t.list();
    const before = budget.state().downloadBytes.used;
    expect(await reason(t.get(a.cid))).toBe('unreachable');
    expect(budget.state().downloadBytes.used - before).toBe(50_000);
  });

  it('counts exactly what a good transfer sent', async () => {
    const a = block(1, 50_000);
    s3.seed(a);
    const budget = await start();
    const { t } = await tier({}, undefined, account(budget));
    await t.list();
    const before = budget.state();
    await t.get(a.cid);
    expect(budget.state().downloadBytes.used - before.downloadBytes.used).toBe(50_000);
    expect(budget.state().reads.used).toBe(1);
    expect(budget.state().writes.used).toBe(1);               // the listing
  });

  it('no secret in anything logged, thrown or written', async () => {
    const budget = await start();
    s3.seed(block(1));
    const { t } = await tier({}, undefined, account(budget));
    await t.list();
    const said: string[] = [];
    let n = 1;
    for (const code of [403, 500]) {
      for (const method of ['GET', 'PUT', 'DELETE']) {
        const held = block(++n), fresh = block(++n);
        s3.fault = null;
        await t.put(held.cid, held.bytes);
        s3.fault = status(code, method);
        for (const call of [() => t.get(block(1).cid), () => t.put(fresh.cid, fresh.bytes), () => t.delete(held.cid), () => t.refresh()]) {
          await call().catch((e: Error) => said.push(e.message, e.stack ?? ''));
        }
      }
    }
    expect(said.length).toBeGreaterThan(4);
    for (const m of ['GET', 'PUT', 'DELETE', 'LIST']) expect(said.join()).toContain(m);
    const all = [...said, ...log, JSON.stringify(await t.state()), JSON.stringify(budget.state()), await fs.readFile(join(dir, 'budget.json'), 'utf8')].join('\n');
    expect(all).not.toContain(KEY_ID);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain('Signature');
  });
});

describe('TieredBackend — what a review found', () => {
  const oneBlock = (cid: string, fault: Fault): Fault => (q, r, h) => q.method === 'GET' && q.url!.includes(cid) && fault(q, r, h);

  it('a put of a block the account has just denied having uploads it', async () => {
    const a = block(1);
    s3.seed(a);
    const { t } = await tier();
    await t.list();
    s3.drop(a.cid);
    expect(await reason(t.get(a.cid))).toBe('unreachable');
    expect(await t.put(a.cid, a.bytes)).toBe(0);           // counted as held all along, so nothing is added
    expect(s3.objects.size).toBe(1);
    expect(await t.get(a.cid)).toBeDefined();
    expect(await t.bytesUsed()).toBe(1000);
  });

  it('a local block that cannot be read at the first listing is kept, and can be read, uploaded or deleted later', async () => {
    for (const how of ['misses', 'throws']) {
      const a = block(1, 900), local = new MemoryBackend(), get = local.get.bind(local);
      await local.put(a.cid, a.bytes);
      local.get = async () => { if (how === 'throws') throw new Error('EMFILE'); return undefined; };
      const { t } = await tier({ localBytes: 1000 }, local);
      expect(await t.list()).toEqual([a.cid]);
      expect(await reason(t.get(a.cid))).toBe('local');
      local.get = get;
      expect(await t.get(a.cid)).toBeDefined();
      expect(await t.bytesUsed()).toBe(900);
      expect(await t.delete(a.cid)).toBe(900);
      expect(await local.bytesUsed()).toBe(0);
    }
  });

  it('a local block that is damaged and not in the account gives its space back', async () => {
    const a = block(1, 900), b = block(2, 900), local = new MemoryBackend();
    await local.put(a.cid, block(9, 900).bytes);
    const { t } = await tier({ localBytes: 1000 }, local);
    expect(await t.list()).toEqual([]);
    expect(await t.has(a.cid)).toBe(false);
    expect(await local.bytesUsed()).toBe(0);
    await t.put(b.cid, b.bytes);
    expect(await local.has(b.cid)).toBe(true);
  });

  it('deletes from the account what an unanswered put may have left there, and asks for no other unknown block', async () => {
    const a = block(1);
    const { t } = await tier();
    s3.fault = (req, res) => { if (req.method !== 'PUT') return false; s3.seed(a); res.destroy(); return true; };
    expect(await reason(t.put(a.cid, a.bytes))).toBe('unreachable');
    s3.fault = null;
    expect(s3.objects.size).toBe(1);
    expect(await t.delete(a.cid)).toBe(0);
    expect(s3.objects.size).toBe(0);
    await t.delete(a.cid);
    await t.delete(block(2).cid);
    expect(s3.count('DELETE')).toBe(1);
  });

  it('a file the disk will not delete is still held', async () => {
    const a = block(1), local = new FileSystemBackend(dir), path = join(dir, a.cid.slice(0, 2), a.cid);
    const { t } = await tier({}, local as never);
    await t.put(a.cid, a.bytes);
    await t.idle();
    await fs.rm(path);
    await fs.mkdir(path);                                  // stands for any file unlink refuses
    expect(await reason(t.delete(a.cid))).toBe('local');
    expect(await t.has(a.cid)).toBe(true);
    expect(s3.objects.size).toBe(1);
  });

  it.each([403, 500, 503])('one block the account refuses (%i) does not stop the others', async code => {
    const bad = block(1), good = Array.from({ length: 60 }, (_, n) => block(100 + n));
    for (const b of [bad, ...good]) s3.seed(b);
    const { t } = await tier({ localBytes: 0 });
    await t.list();
    s3.fault = oneBlock(bad.cid, status(code));
    for (let i = 0; i < 600; i++, clock += 100) {
      expect(await reason(t.get(bad.cid))).toBe('unreachable');
      if (i % 10 === 5) expect(await reason(t.get(good[(i - 5) / 10]!.cid))).toBe('resolved');
    }
    expect(await t.has(bad.cid)).toBe(true);
    expect(s3.count('GET')).toBeLessThan(60 + 12);
    s3.fault = null;
    clock += 60_000;
    expect(await t.get(bad.cid)).toBeDefined();
  });

  it('an account that refuses every block is still left alone after a few', async () => {
    const blocks = Array.from({ length: 30 }, (_, n) => block(n));
    blocks.forEach(b => s3.seed(b));
    const { t } = await tier();
    await t.list();
    s3.fault = status(503);
    for (const b of blocks) expect(await reason(t.get(b.cid))).toBe('unreachable');
    expect(s3.count('GET')).toBe(3);
  });

  it('a bucket that is gone for a while is an outage, not the loss of every block', async () => {
    const blocks = Array.from({ length: 5 }, (_, n) => block(n));
    blocks.forEach(b => s3.seed(b));
    const { t } = await tier({ localBytes: 0 });
    await t.list();
    for (const body of ['<Error><Code>NoSuchBucket</Code></Error>', '<html>not found</html>', '']) {
      s3.fault = (_q, res) => { res.writeHead(404).end(body); return true; };
      for (let round = 0; round < 3; round++, clock += 61_000) for (const b of blocks) expect(await reason(t.get(b.cid))).toBe('unreachable');
      s3.fault = null;
      for (const b of blocks) expect(await t.get(b.cid)).toBeDefined();
    }
  });

  it('many readers of one local block share one copy of it', async () => {
    const a = block(1), local = new MemoryBackend(), get = local.get.bind(local);
    local.get = async (c) => { await new Promise(go => setTimeout(go, 5)); return (await get(c))?.slice(); };
    const { t } = await tier({}, local);
    await t.put(a.cid, a.bytes);
    await t.idle();
    const got = await Promise.all(Array.from({ length: 100 }, () => t.get(a.cid)));
    expect(new Set(got.map(b => b!.buffer)).size).toBe(1);
    expect(cidOf(got[0]!)).toBe(a.cid);
  });

  it('a local copy that cannot be read just now is served from the account and not dropped', async () => {
    const a = block(1), local = new MemoryBackend(), get = local.get.bind(local);
    const { t } = await tier({}, local);
    await t.put(a.cid, a.bytes);
    local.get = async () => { throw new Error('EMFILE'); };
    local.delete = async () => { throw new Error('nothing may be deleted here'); };
    log.length = 0;
    expect(cidOf((await t.get(a.cid))!)).toBe(a.cid);
    await t.idle();
    expect(log.join()).not.toContain('dropped');
    local.get = get;
    await t.get(a.cid);
    expect(s3.count('GET')).toBe(1);
  });

  it('tiny blocks cannot fill the disk and memory with what a limit in bytes does not see', async () => {
    const { t, local } = await tier({ localBytes: 5120 });
    for (let n = 0; n < 40; n++) { const b = block(n, 4); await t.put(b.cid, b.bytes); }
    await t.idle();
    expect((await local.list()).length).toBe(10);
    expect((await t.list()).length).toBe(40);
  });

  it('a block too large for the account is refused as such, not stored and then ignored', async () => {
    const big = block(1, 64 * 1024 + 1);
    const { t } = await tier();
    await expect(t.put(big.cid, big.bytes)).rejects.toThrow(/too large/);
    expect(s3.objects.size).toBe(0);
    expect(await t.has(big.cid)).toBe(false);
  });

  it('readers and uploaders that use up their share leave enough to list the account after a restart, and to delete', async () => {
    const limits: BudgetLimits = { period: 'month', downloadBytes: 12e6, reads: 'unlimited', writes: 20 };
    for (const which of ['downloads', 'writes']) {
      const file = join(dir, `${which}.json`), begin = () => TransferBudget.open(file, limits, { blockBytes: 64_000 });
      let budget = await begin();
      const a = block(1, 60_000), start = async () => (await tier({ localBytes: 0 }, undefined, account(budget))).t;
      s3.seed(a);
      let t = await start();
      await t.list();
      let n = 100;
      if (which === 'downloads') while (await reason(t.get(a.cid)) === 'resolved') await t.idle();
      else while (await reason(t.put(block(++n).cid, block(n).bytes)) === 'resolved');
      await t.idle();
      await budget.close();
      budget = await begin();
      t = await start();
      expect(await t.has(a.cid)).toBe(true);
      const fresh = block(which === 'writes' ? 9 : 10);
      expect(await reason(t.put(fresh.cid, fresh.bytes))).toBe(which === 'writes' ? 'budget' : 'resolved');
      expect(await reason(t.get(a.cid))).toBe(which === 'writes' ? 'resolved' : 'budget');
      await t.idle();
      expect(await t.delete(a.cid)).toBe(60_000);
      await budget.close();
    }
  });
});
