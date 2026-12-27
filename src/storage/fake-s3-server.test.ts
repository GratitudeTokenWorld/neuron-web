import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { FakeS3, verifySigV4 } from './fake-s3-server.js';
import { RemoteError, S3Backend } from './s3-backend.js';
import { signRequest, amzDate } from './sigv4.js';
import { UNMETERED } from './transfer-budget.js';

/** AWS's published test suite (aws-sig-v4-test-suite), written out as the requests came: not through sigv4.ts. */
const VECTOR_KEYS = { AKIDEXAMPLE: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
const VECTOR_NOW = Date.UTC(2015, 7, 30, 12, 36);
const vector = (method: string, rawUrl: string, signature: string) => ({
  method, rawUrl, body: Buffer.alloc(0),
  headers: <Record<string, string>>{
    host: 'example.amazonaws.com', 'x-amz-date': '20150830T123600Z',
    authorization: `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=${signature}`,
  },
});
const check = (r: ReturnType<typeof vector>, over: Partial<Parameters<typeof verifySigV4>[1]> = {}) =>
  verifySigV4(r, { region: 'us-east-1', service: 'service', keys: VECTOR_KEYS, now: VECTOR_NOW, maxSkewMs: 15 * 60_000, ...over });

describe('the fake S3 server checks signatures with the published algorithm', () => {
  it('accepts AWS\'s own vectors, and refuses each with one thing changed', () => {
    const vanilla = vector('GET', '/', '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
    const query = vector('GET', '/?Param2=value2&Param1=value1', 'b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500');
    const post = vector('POST', '/', '5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b');
    for (const v of [vanilla, query, post]) expect(check(v)).toEqual({ ok: true, accessKeyId: 'AKIDEXAMPLE' });

    expect(check({ ...vanilla, method: 'POST' })).toMatchObject({ ok: false, code: 'SignatureDoesNotMatch' });
    expect(check({ ...query, rawUrl: '/?Param2=value2&Param1=value3' })).toMatchObject({ ok: false, code: 'SignatureDoesNotMatch' });
    expect(check({ ...vanilla, headers: { ...vanilla.headers, host: 'other.amazonaws.com' } })).toMatchObject({ ok: false, code: 'SignatureDoesNotMatch' });
    expect(check(vanilla, { keys: { AKIDEXAMPLE: 'another-secret' } })).toMatchObject({ ok: false, code: 'SignatureDoesNotMatch' });
    expect(check(vanilla, { keys: {} })).toMatchObject({ ok: false, code: 'InvalidAccessKeyId' });
    expect(check(vanilla, { now: VECTOR_NOW + 16 * 60_000 })).toMatchObject({ ok: false, status: 403, code: 'RequestTimeTooSkewed' });
    expect(check(vanilla, { region: 'eu-west-1' })).toMatchObject({ ok: false, code: 'AuthorizationHeaderMalformed' });
    expect(check({ ...vanilla, body: Buffer.from('x'), headers: { ...vanilla.headers, 'x-amz-content-sha256': createHash('sha256').update('').digest('hex') } }))
      .toMatchObject({ ok: false, code: 'XAmzContentSHA256Mismatch' });
  });
});

const KEY = { id: 'AKIDTESTFAKE', secret: 'fake/Secret+Key/For/Tests/0123456789abcd' };
let fake: FakeS3 | undefined;
afterEach(async () => { await fake?.close(); fake = undefined; });

const start = async (o: Partial<Parameters<typeof FakeS3.start>[0]> = {}) =>
  (fake = await FakeS3.start({ bucket: 'neuron', region: 'us-east-1', keys: { [KEY.id]: KEY.secret }, ...o }));
const client = (f: FakeS3, over: { secret?: string; now?: () => number; timeoutMs?: number; prefix?: string } = {}) => new S3Backend({
  endpoint: f.url, bucket: 'neuron', region: 'us-east-1', accessKeyId: KEY.id, secretAccessKey: over.secret ?? KEY.secret,
  prefix: over.prefix ?? 'node', timeoutMs: over.timeoutMs,
}, { budget: UNMETERED, now: over.now });
const hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

describe('the fake S3 server, spoken to by S3Backend over HTTP', () => {
  it('stores, ranges, lists across pages and deletes, every request signed', async () => {
    const f = await start({ pageSize: 2 });
    const s3 = client(f);
    const blocks = [1, 2, 3, 4, 5].map(n => new Uint8Array(1000 * n).fill(n));
    for (const b of blocks) await s3.write(hex(b), b);
    expect((await s3.entries()).map(e => e.size).sort((a, b) => a - b)).toEqual([1000, 2000, 3000, 4000, 5000]);
    expect(await s3.read(hex(blocks[2]!), 3000)).toEqual(blocks[2]);
    expect(await s3.readRange(hex(blocks[4]!), 10, 20)).toEqual(blocks[4]!.subarray(10, 20));
    expect(await s3.stat(hex(blocks[0]!))).toBe(1000);
    await s3.remove(hex(blocks[0]!));
    expect(await s3.read(hex(blocks[0]!), 1000)).toBeUndefined();
    expect(await s3.writeNote('neuron-blocks', 'node 1', true)).toBe('written');
    expect(await s3.writeNote('neuron-blocks', 'node 2', true)).toBe('exists');
    expect(await s3.readNote('neuron-blocks')).toBe('node 1');
    // A note's name is never a block's: hex alone, or a path, is refused before anything is sent.
    for (const name of ['deadbeef', 'ab/neuron-blocks', 'neuronblocks', '../neuron-blocks']) await expect(s3.readNote(name)).rejects.toThrow(/not a note name/);
    expect(f.log.filter(l => l.list).length).toBeGreaterThanOrEqual(3);   // five keys, two a page
    expect(f.log.every(l => typeof l.status === 'number' && l.status < 500)).toBe(true);
  });

  it('refuses a wrong secret, a skewed clock and a body other than the one signed', async () => {
    const f = await start();
    const b = new Uint8Array([1, 2, 3]);
    const wrong = await client(f, { secret: 'not-the-secret-at-all-0123456789abcdef' }).write(hex(b), b).catch((e: unknown) => e);
    expect(wrong).toBeInstanceOf(RemoteError);
    expect(wrong).toMatchObject({ reason: 'refused', status: 403, code: 'SignatureDoesNotMatch' });
    const skewed = await client(f, { now: () => Date.now() - 20 * 60_000 }).stat(hex(b)).catch((e: unknown) => e);
    expect(skewed).toMatchObject({ status: 403 });
    const late = await client(f, { now: () => Date.now() - 20 * 60_000 }).read(hex(b), 3).catch((e: unknown) => e);
    expect(late).toMatchObject({ status: 403, code: 'RequestTimeTooSkewed' });

    // Signed for one body, sent with another.
    const path = `/neuron/node/${hex(b).slice(0, 2)}/${hex(b)}`;
    const host = new URL(f.url).host;
    const headers = await signRequest({
      method: 'PUT', path, headers: { host }, contentSha256: createHash('sha256').update(b).digest('hex'),
      amzDate: amzDate(Date.now()), region: 'us-east-1', accessKeyId: KEY.id, secretAccessKey: KEY.secret,
    });
    const res = await fetch(`${f.url}${path}`, { method: 'PUT', headers, body: new Uint8Array([9, 9, 9]) });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('XAmzContentSHA256Mismatch');
    expect(f.objects.size).toBe(0);
  });

  it('cuts, stalls, stores without answering, and answers each error status; what it holds stays', async () => {
    const f = await start();
    const s3 = client(f, { timeoutMs: 300 });
    const a = new Uint8Array(500).fill(7);
    await s3.write(hex(a), a);
    f.faults = [{ fault: { kind: 'reset' }, times: 1 }];
    expect(await s3.read(hex(a), 500).catch((e: unknown) => e)).toMatchObject({ reason: 'unreachable' });
    f.faults = [{ fault: { kind: 'stall' }, times: 1 }];
    expect(await s3.read(hex(a), 500).catch((e: unknown) => e)).toMatchObject({ reason: 'unreachable', message: expect.stringMatching(/timed out/) });
    for (const status of [403, 404, 500, 503]) {
      f.faults = [{ fault: { kind: 'status', status, code: status === 403 ? 'AccessDenied' : 'InternalError' }, times: 1 }];
      const e = await s3.read(hex(a), 500).catch((x: unknown) => x);
      expect(e).toMatchObject({ reason: 'refused', status });
    }
    // 404 without NoSuchKey (a proxy's page) is no "not there".
    f.faults = [{ fault: { kind: 'status', status: 404, code: 'NoSuchBucket' }, times: 1 }];
    expect(await s3.read(hex(a), 500).catch((x: unknown) => x)).toBeInstanceOf(RemoteError);
    const b = new Uint8Array(600).fill(8);
    f.faults = [{ fault: { kind: 'store-then-stall' }, match: r => r.method === 'PUT', times: 1 }];
    expect(await s3.write(hex(b), b).catch((e: unknown) => e)).toMatchObject({ reason: 'unreachable' });
    f.faults = [{ fault: { kind: 'stall' }, match: r => r.method === 'PUT', times: 1 }];
    const c = new Uint8Array(700).fill(9);
    expect(await s3.write(hex(c), c).catch((e: unknown) => e)).toMatchObject({ reason: 'unreachable' });
    f.faults = [];
    expect(await s3.read(hex(a), 500)).toEqual(a);
    expect(await s3.read(hex(b), 600)).toEqual(b);   // stored, though never answered
    expect(await s3.read(hex(c), 700)).toBeUndefined();   // stalled before it was stored
    f.release();
  });
});
