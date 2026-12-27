import { describe, it, expect } from 'vitest';
import { S3Backend, s3BackendFromEnv, type S3BackendConfig } from './s3-backend.js';
import { TransferBudget, UNMETERED, BudgetExceededError, type TransferMeter } from './transfer-budget.js';
import { inspect } from 'node:util';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { FakeS3 } from './fake-s3-server.js';

/**
 * A tiny in-memory S3, enough to exercise the adapter end to end without a
 * bucket: HEAD/GET/PUT/DELETE on a key, plus a paginated ListObjectsV2 that
 * truncates at `pageSize` exactly as the real one does at 1000.
 *
 * It also RECORDS every request, so the tests can assert the things that only
 * show up on the wire — that every call is signed, that the key layout is what
 * it claims to be, and that a listing actually follows its continuation token.
 */
function fakeS3(pageSize = 1000) {
  const objects = new Map<string, Uint8Array>();
  const requests: { method: string; url: string; auth: string | undefined }[] = [];

  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    requests.push({ method, url: String(input), auth: headers.authorization });

    const listType = url.searchParams.get('list-type');
    if (method === 'GET' && listType === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const after = url.searchParams.get('continuation-token') ?? '';
      const keys = [...objects.keys()].filter(k => k.startsWith(prefix) && k > after).sort();
      const page = keys.slice(0, pageSize);
      const truncated = keys.length > page.length;
      const xml = `<ListBucketResult>${page.map(k =>
        `<Contents><Key>${k}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join('')
        }<IsTruncated>${truncated}</IsTruncated>${truncated
          ? `<NextContinuationToken>${page[page.length - 1]}</NextContinuationToken>` : ''
        }</ListBucketResult>`;
      return new Response(xml, { status: 200 });
    }

    // Path style: /<bucket>/<key…>
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
    if (method === 'PUT') {
      objects.set(key, new Uint8Array(init!.body as ArrayBuffer));
      return new Response(null, { status: 200 });
    }
    if (method === 'DELETE') {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    const held = objects.get(key);
    if (!held) return new Response(method === 'HEAD' ? null : '<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'content-length': String(held.length) } });
    }
    return new Response(held.slice().buffer as ArrayBuffer, { status: 200 });
  }) as unknown as typeof fetch;

  return { objects, requests, fetchFn };
}

const CONFIG: S3BackendConfig = {
  endpoint: 'http://minio.lan:9000',
  bucket: 'neuron',
  region: 'us-east-1',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
};

const DEPS = { budget: UNMETERED };
const CID_A = 'abcdef0123456789';
const CID_B = 'fedcba9876543210';
const bytes = (...v: number[]) => new Uint8Array(v);

function backend(over: Partial<S3BackendConfig> = {}, pageSize = 1000) {
  const s3 = fakeS3(pageSize);
  const be = new S3Backend({ ...CONFIG, ...over }, { budget: UNMETERED, fetch: s3.fetchFn, now: () => 1_440_938_160_000 });
  return { be, ...s3 };
}

describe('S3Backend — BlockBackend contract', () => {
  it('stores and reads back a block', async () => {
    const { be } = backend();
    expect(await be.put(CID_A, bytes(1, 2, 3))).toBe(3);
    expect(await be.has(CID_A)).toBe(true);
    expect([...(await be.get(CID_A))!]).toEqual([1, 2, 3]);
  });

  it('is a no-op for a block already held — content addressing means no rewrite', async () => {
    const { be, requests } = backend();
    await be.put(CID_A, bytes(1, 2, 3));
    const putsBefore = requests.filter(r => r.method === 'PUT').length;
    expect(await be.put(CID_A, bytes(1, 2, 3))).toBe(0);
    expect(requests.filter(r => r.method === 'PUT').length).toBe(putsBefore);
  });

  it('reports a miss as undefined, not as an error', async () => {
    const { be } = backend();
    expect(await be.get(CID_A)).toBeUndefined();
    expect(await be.has(CID_A)).toBe(false);
  });

  it('delete returns the bytes freed, and 0 for a block it never held', async () => {
    const { be } = backend();
    await be.put(CID_A, bytes(1, 2, 3, 4));
    expect(await be.delete(CID_A)).toBe(4);
    expect(await be.delete(CID_A)).toBe(0);
    expect(await be.has(CID_A)).toBe(false);
  });

  it('tracks bytesUsed across writes and deletes', async () => {
    const { be } = backend();
    expect(await be.bytesUsed()).toBe(0);
    await be.put(CID_A, bytes(1, 2, 3));
    await be.put(CID_B, bytes(4, 5));
    expect(await be.bytesUsed()).toBe(5);
    await be.delete(CID_A);
    expect(await be.bytesUsed()).toBe(2);
  });

  it('lists what it holds', async () => {
    const { be } = backend();
    await be.put(CID_A, bytes(1));
    await be.put(CID_B, bytes(2));
    expect((await be.list()).sort()).toEqual([CID_A, CID_B].sort());
  });
});

describe('S3Backend — the details that only fail in production', () => {
  it('signs every request', async () => {
    const { be, requests } = backend();
    await be.put(CID_A, bytes(1));
    await be.get(CID_A);
    await be.list();
    expect(requests.length).toBeGreaterThan(0);
    for (const r of requests) expect(r.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=/);
  });

  it('uses the same two-character fan-out as the filesystem backend', async () => {
    // So a bucket written by one backend is readable by the other; an operator
    // moving between local disk and an object store should not re-upload.
    const { be, objects } = backend();
    await be.put(CID_A, bytes(1));
    expect([...objects.keys()]).toEqual([`${CID_A.slice(0, 2)}/${CID_A}`]);
  });

  it('honours a key prefix, with or without stray slashes', async () => {
    for (const prefix of ['blocks', '/blocks/', 'blocks/']) {
      const { be, objects } = backend({ prefix });
      await be.put(CID_A, bytes(1));
      expect([...objects.keys()]).toEqual([`blocks/${CID_A.slice(0, 2)}/${CID_A}`]);
    }
  });

  it('follows continuation tokens — a listing that stopped at one page would under-report usage', async () => {
    const s3 = fakeS3(2);                     // pages of 2, like S3's 1000
    const be = new S3Backend(CONFIG, { budget: UNMETERED, fetch: s3.fetchFn });
    const cids = ['aa11', 'bb22', 'cc33', 'dd44', 'ee55'];
    for (const c of cids) await be.put(c, bytes(1, 2, 3));

    expect((await be.list()).sort()).toEqual([...cids].sort());
    // Three pages of two for five keys, so the loop genuinely iterated.
    expect(s3.requests.filter(r => r.url.includes('list-type')).length).toBeGreaterThan(1);

    // And a FRESH backend, which has no incrementally-tracked total, still gets
    // the right usage — that figure comes from the paginated scan alone.
    const fresh = new S3Backend(CONFIG, { budget: UNMETERED, fetch: s3.fetchFn });
    expect(await fresh.bytesUsed()).toBe(cids.length * 3);
  });

  it('ignores keys the network did not write — a shared bucket is the operator\'s business', async () => {
    const { be, objects } = backend();
    objects.set('ab/not-a-cid.txt', bytes(9, 9, 9));
    await be.put(CID_A, bytes(1));
    expect(await be.list()).toEqual([CID_A]);
  });

  it('THROWS on a failed write rather than reporting 0 bytes added', async () => {
    // 0 is indistinguishable from "already held", so a swallowed write error
    // would have the caller record a replica that does not exist — the inflated
    // redundancy the whole lease model exists to prevent.
    const failing = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    const be = new S3Backend(CONFIG, { budget: UNMETERED, fetch: failing });
    await expect(be.put(CID_A, bytes(1))).rejects.toThrow(/500/);
  });

  it('reports a network failure on READ as a miss, not a throw', async () => {
    const broken = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    const be = new S3Backend(CONFIG, { budget: UNMETERED, fetch: broken });
    expect(await be.get(CID_A)).toBeUndefined();
    expect(await be.has(CID_A)).toBe(false);
  });

  it('refuses a malformed cid instead of walking out of the prefix', async () => {
    const { be } = backend({ prefix: 'mine' });
    for (const bad of ['../../etc/passwd', 'not hex', '', 'ab']) {
      await expect(be.get(bad)).rejects.toThrow(/invalid cid/);
    }
  });

  it('supports virtual-host addressing when the operator asks for it', async () => {
    const { be, requests } = backend({ forcePathStyle: false });
    await be.put(CID_A, bytes(1)).catch(() => {});
    expect(requests[0]!.url).toContain('//neuron.minio.lan:9000/');
  });
});

describe('S3Backend — nodes sharing one bucket, their prefixes nested', () => {
  // A block of the empty prefix lands at `ab/ab…`, inside the prefix "ab"; one of "a" lies under "a/b"'s, and the reverse.
  for (const [p, q] of [['', 'x'], ['a', 'a/b'], ['ab', ''], ['', 'ab/cd']] as const) {
    it(`prefixes "${p}" and "${q}": neither lists, counts, deletes or reads the notes of the other's; the root note is one for both`, async () => {
      const f = await FakeS3.start({ bucket: 'neuron', region: 'us-east-1', keys: { [CONFIG.accessKeyId]: CONFIG.secretAccessKey } });
      try {
        const node = (prefix: string) => new S3Backend({ ...CONFIG, endpoint: f.url, prefix }, { budget: UNMETERED });
        const [one, two] = [node(p), node(q)];
        const both = 'ab' + 'cd'.repeat(31), onlyOne = 'ab' + '01'.repeat(31), onlyTwo = 'cd' + '23'.repeat(31);
        await one.put(both, bytes(1, 1)); await one.put(onlyOne, bytes(1, 1, 1));
        await two.put(both, bytes(2, 2)); await two.put(onlyTwo, bytes(2, 2, 2, 2));
        await one.writeNote('neuron-blocks', 'one', false); await two.writeNote('neuron-blocks', 'two', false);
        expect(f.objects.size).toBe(6);
        expect((await one.list()).sort()).toEqual([both, onlyOne].sort());
        expect((await two.list()).sort()).toEqual([both, onlyTwo].sort());
        expect(await node(p).bytesUsed()).toBe(5);
        expect(await node(q).bytesUsed()).toBe(6);
        expect([await one.readNote('neuron-blocks'), await two.readNote('neuron-blocks')]).toEqual(['one', 'two']);
        expect(await one.read(onlyTwo)).toBeUndefined();
        expect(await one.delete(onlyTwo)).toBe(0);
        await one.remove(onlyTwo);
        expect(await one.delete(both)).toBe(2);
        expect(await two.stat(both)).toBe(2);
        expect(await two.stat(onlyTwo)).toBe(4);
        expect(await two.readNote('neuron-blocks')).toBe('two');
        await one.writeNote('neuron-group', 'shared', true, true);
        expect(await two.writeNote('neuron-group', 'mine', true, true)).toBe('exists');
        expect(await two.readNote('neuron-group', true)).toBe('shared');
        expect(f.objects.get('.neuron-group')?.toString()).toBe('shared');
        expect(await one.list()).toEqual([onlyOne]);   // never taken for a block either
      } finally { await f.close(); }
    });
  }
});

describe('s3BackendFromEnv — opt-in, never a default', () => {
  const FULL = {
    S3_ENDPOINT: 'http://minio.lan:9000',
    S3_BUCKET: 'neuron',
    S3_ACCESS_KEY_ID: 'k',
    S3_SECRET_ACCESS_KEY: 's',
  };

  it('returns undefined with no configuration at all', () => {
    // The load-bearing test in this file. A node that has not opted in must get
    // local disk, and "no object store" must be an ordinary answer rather than
    // an error — otherwise the network has acquired a required party.
    expect(s3BackendFromEnv({}, DEPS)).toBeUndefined();
  });

  it.each(Object.keys(FULL))('returns undefined when %s is missing', (missing) => {
    const env: Record<string, string | undefined> = { ...FULL };
    delete env[missing];
    expect(s3BackendFromEnv(env, DEPS)).toBeUndefined();
  });

  it('builds a backend only when the operator supplied everything', () => {
    expect(s3BackendFromEnv(FULL, DEPS)).toBeInstanceOf(S3Backend);
  });

  it('has no default endpoint or bucket to fall back on', () => {
    // A default endpoint would be auto-discovery by another name.
    expect(s3BackendFromEnv({ S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' }, DEPS)).toBeUndefined();
    expect(s3BackendFromEnv({ S3_ENDPOINT: 'http://x', S3_BUCKET: 'b' }, DEPS)).toBeUndefined();
  });

  it('rejects an incomplete config passed directly, too', () => {
    expect(() => new S3Backend({ ...CONFIG, bucket: '' }, DEPS)).toThrow(/bucket/);
    expect(() => new S3Backend({ ...CONFIG, secretAccessKey: '' }, DEPS)).toThrow(/secretAccessKey/);
  });
});

describe('S3Backend — counted before it is sent', () => {
  function metered(refuse = false) {
    const s3 = fakeS3();
    const log: { kind: string; asked: number; settled?: number; sentBefore: number }[] = [];
    const budget: TransferMeter = {
      async reserve(kind, asked) {
        if (refuse) throw new BudgetExceededError('reads', 0);
        const row: (typeof log)[number] = { kind, asked, sentBefore: s3.requests.length };
        log.push(row);
        return { settle: (n) => { row.settled = n; } };
      },
    };
    return { be: new S3Backend(CONFIG, { budget, fetch: s3.fetchFn }), log, ...s3 };
  }

  it('asks the budget before every request, for the size it may cost', async () => {
    const { be, log, requests } = metered();
    await be.put(CID_A, bytes(1, 2, 3));      // HEAD, PUT
    await be.read(CID_A, 3);
    await be.get(CID_A);                      // size unknown: the largest block
    await be.list();
    await be.remove(CID_A);
    expect(log.map(l => l.kind)).toEqual(['read', 'write', 'read', 'read', 'upkeep', 'upkeep']);
    expect(log.map(l => l.sentBefore)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(log).toHaveLength(requests.length);
    expect(log[2]).toMatchObject({ asked: 4096, settled: 3 });
    expect(log[3]).toMatchObject({ asked: 8 * 1024 * 1024 + 1024, settled: 3 });
  });

  it('sends nothing once refused, and says so instead of reporting a miss', async () => {
    const { be, requests } = metered(true);
    for (const call of [() => be.get(CID_A), () => be.has(CID_A), () => be.put(CID_A, bytes(1)), () => be.delete(CID_A), () => be.list()]) {
      await expect(call()).rejects.toBeInstanceOf(BudgetExceededError);
    }
    expect(requests).toHaveLength(0);
  });

  it('cannot be built without saying whether there is a budget', () => {
    expect(() => new S3Backend(CONFIG, {} as never)).toThrow(/budget is required/);
    expect(() => new S3Backend(CONFIG, undefined as never)).toThrow(/budget is required/);
  });

  it('never follows a redirect, which would be a second uncounted request', async () => {
    const seen: (string | undefined)[] = [];
    const be = new S3Backend(CONFIG, { budget: UNMETERED, fetch: (async (_u: unknown, i: RequestInit) => {
      seen.push(i.redirect);
      return new Response(null, { status: 301, headers: { location: 'http://elsewhere/' } });
    }) as unknown as typeof fetch });
    await expect(be.read(CID_A)).rejects.toThrow(/301/);
    expect(seen).toEqual(['manual']);
  });
});

describe('S3Backend — a listing is complete or it is an error', () => {
  const answering = (xml: string) => new S3Backend(CONFIG, { budget: UNMETERED, fetch: (async () => new Response(xml)) as unknown as typeof fetch });

  it.each([
    ['a proxy page', '<html>sign in</html>'],
    ['a page cut short', '<ListBucketResult><Contents><Key>ab/abcd</Key><Size>1</Size></Contents>'],
    ['more pages but no token', '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>'],
    ['the same token for ever', '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t</NextContinuationToken></ListBucketResult>'],
    ['a block without a size', '<ListBucketResult><Contents><Key>ab/abcd</Key></Contents></ListBucketResult>'],
  ])('%s', async (_name, xml) => {
    await expect(answering(xml).entries()).rejects.toThrow(/complete listing/);
  });

  it('skips a cid-shaped name outside our layout and an object too large to be a block', async () => {
    const be = answering('<ListBucketResult><Contents><Key>zz/abcd</Key><Size>1</Size></Contents>'
      + '<Contents><Key>ab/abcd</Key><Size>99999999999</Size></Contents></ListBucketResult>');
    expect(await be.entries()).toEqual([]);
  });

  it('reads escaped keys and tokens', async () => {
    const s3: string[] = [];
    const be = new S3Backend({ ...CONFIG, prefix: 'a&b' }, { budget: UNMETERED, fetch: (async (u: string) => {
      s3.push(new URL(u).searchParams.get('continuation-token') ?? '');
      return new Response(`<ListBucketResult><Contents><Key>a&amp;b/ab/abcd0${s3.length}</Key><Size>1</Size></Contents>${s3.length === 1
        ? '<IsTruncated>true</IsTruncated><NextContinuationToken>x&#43;&amp;y</NextContinuationToken>' : ''}</ListBucketResult>`);
    }) as unknown as typeof fetch });
    expect((await be.entries()).map(e => e.cid)).toEqual(['abcd01', 'abcd02']);
    expect(s3).toEqual(['', 'x+&y']);
  });
});

describe('S3Backend — account secrets stay inside', () => {
  const SECRETS = [CONFIG.accessKeyId, CONFIG.secretAccessKey, 'Signature=', 'AWS4-HMAC'];
  const clean = (text: string) => { for (const s of SECRETS) expect(text).not.toContain(s); };
  const everything = (e: unknown) => `${inspect(e, { depth: 10, showHidden: true })} ${String(e)} ${JSON.stringify(e, Object.getOwnPropertyNames(e as object))}`;

  const LEAKY: [string, typeof fetch][] = [
    ['a transport error quoting the headers', (async (_u: unknown, i: RequestInit) => {
      throw new TypeError(`bad header ${JSON.stringify(i.headers)} ${CONFIG.secretAccessKey}`, { cause: { code: CONFIG.accessKeyId } });
    }) as unknown as typeof fetch],
    ['an error page repeating the request', (async (_u: unknown, i: RequestInit) =>
      new Response(`<Error><Code>${CONFIG.accessKeyId}</Code>${JSON.stringify(i.headers)}</Error>`, { status: 403, statusText: CONFIG.accessKeyId })) as unknown as typeof fetch],
  ];

  it.each(LEAKY)('%s reaches no error', async (_name, f) => {
    const be = new S3Backend(CONFIG, { budget: UNMETERED, fetch: f });
    for (const call of [() => be.read(CID_A), () => be.stat(CID_A), () => be.write(CID_A, bytes(1)), () => be.put(CID_A, bytes(1)), () => be.remove(CID_A), () => be.list()]) {
      const e = await call().then(() => null, (x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      clean(everything(e));
    }
  });

  it('does not show in a logged or serialised backend', () => {
    const { be } = backend();
    clean(inspect(be, { depth: 10, showHidden: true }));
    clean(JSON.stringify(be));
  });

  it('refuses bad settings without quoting them', () => {
    const secret = 'hunter2secret';
    for (const over of [
      { secretAccessKey: `${secret}\n` }, { accessKeyId: `${secret} x` }, { endpoint: `https://user:${secret}@s3.example` }, { endpoint: secret },
    ]) {
      let e: unknown;
      try { new S3Backend({ ...CONFIG, ...over }, DEPS); } catch (x) { e = x; }
      expect(e).toBeInstanceOf(Error);
      expect(everything(e)).not.toContain(secret);
    }
  });
});

describe('S3Backend — a service that misbehaves', () => {
  const page = (n: number, token: string) => `<ListBucketResult>${Array.from({ length: n }, (_, i) => `<Contents><Key>ab/abcd${i}</Key><Size>1</Size></Contents>`).join('')}`
    + `<IsTruncated>true</IsTruncated><NextContinuationToken>${token}</NextContinuationToken></ListBucketResult>`;
  const listing = (answer: (n: number) => string, over: Partial<S3BackendConfig> = {}) => {
    let calls = 0;
    const be = new S3Backend({ ...CONFIG, ...over }, { budget: UNMETERED, fetch: (async () => new Response(answer(++calls))) as unknown as typeof fetch });
    return { be, calls: () => calls };
  };

  it('a listing that goes round in circles, has too many entries a page or never ends is given up', async () => {
    const circle = listing(n => page(1, n % 2 ? 'A' : 'B'));
    await expect(circle.be.entries()).rejects.toThrow(/complete listing/);
    expect(circle.calls()).toBe(3);
    const crowded = listing(() => page(1001, 'x'));
    await expect(crowded.be.entries()).rejects.toThrow(/complete listing/);
    const endless = listing(n => page(0, String(n)), { maxObjects: 5000 });
    await expect(endless.be.entries()).rejects.toThrow(/maxObjects/);
    expect(endless.calls()).toBe(5);
  });

  it('a page of unclosed entries is refused at once', async () => {
    const xml = `<ListBucketResult>${'<Contents>'.repeat(100_000)}</ListBucketResult>`, at = performance.now();
    await expect(listing(() => xml).be.entries()).rejects.toThrow(/complete listing/);
    expect(performance.now() - at).toBeLessThan(2000);     // milliseconds when linear; about half a minute when quadratic
  });

  it('only "no such key" means the block is gone', async () => {
    const answering = (body: string) => new S3Backend(CONFIG, { budget: UNMETERED, fetch: (async () => new Response(body, { status: 404 })) as unknown as typeof fetch });
    expect(await answering('<Error><Code>NoSuchKey</Code></Error>').read(CID_A)).toBeUndefined();
    for (const body of ['<Error><Code>NoSuchBucket</Code></Error>', '<html>404</html>', '']) await expect(answering(body).read(CID_A)).rejects.toThrow(/404/);
  });

  it('refuses a block its own listing would ignore, and takes a full encrypted chunk', async () => {
    const { be, objects } = backend({ maxBlockBytes: 10 });
    await expect(be.put(CID_A, new Uint8Array(11))).rejects.toThrow(/too large/);
    await expect(be.write(CID_A, new Uint8Array(11))).rejects.toThrow(/too large/);
    expect(objects.size).toBe(0);
    const full = new Uint8Array(8 * 1024 * 1024 + 28), real = backend().be;   // STREAM_CHUNK_SIZE + ENCRYPTION_OVERHEAD
    expect(await real.put(CID_A, full)).toBe(full.length);
    expect(await real.entries()).toEqual([{ cid: CID_A, size: full.length }]);
    expect((await real.get(CID_A))?.length).toBe(full.length);
  });

  it('counts the second request the platform makes for a 421, and reads no compressed answer', async () => {
    let hits = 0, mode = 421;
    const server = createServer((req, res) => {
      req.resume().on('end', () => {
        hits++;
        if (mode === 421) res.writeHead(421).end();
        else res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(bytes(1, 2, 3)));
      });
    });
    await new Promise<void>(go => server.listen(0, '127.0.0.1', go));
    const dir = await fs.mkdtemp(join(tmpdir(), 'neuron-s3-'));
    try {
      const budget = await TransferBudget.open(join(dir, 'b.json'), { period: 'month', downloadBytes: 'unlimited', reads: 10, writes: 10 }, { upkeep: { downloadBytes: 0, writes: 0 } });
      const be = new S3Backend({ ...CONFIG, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, { budget });
      for (let i = 0; i < 30; i++) { await be.stat(CID_A).catch(() => {}); await be.write(CID_A, bytes(1)).catch(() => {}); }
      expect(hits).toBeGreaterThan(0);
      expect(hits).toBeLessThanOrEqual(20);
      mode = 200;
      const free = new S3Backend({ ...CONFIG, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, DEPS);
      await expect(free.read(CID_A, 3)).rejects.toThrow(/compressed/);
      await budget.close();
    } finally { server.closeAllConnections(); server.close(); await fs.rm(dir, { recursive: true, force: true }); }
  });
});
