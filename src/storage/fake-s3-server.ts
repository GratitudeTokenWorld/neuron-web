import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/**
 * An S3 server for tests, over real HTTP: path-style HEAD, GET (with Range), PUT (with If-None-Match: *), DELETE and
 * ListObjectsV2 on one bucket. Every request must carry a valid AWS Signature Version 4, checked here with the
 * published algorithm and node:crypto, not with the client's signer (sigv4.ts): a check that shares the signer's code
 * passes whatever both get wrong. Faults can be set per request: cut, stall, store-then-stall, or an error status.
 * Objects live in memory for as long as the server, so a client restarted or killed finds what it stored.
 */

export type Fault =
  /** The connection is cut without an answer. */
  | { kind: 'reset' }
  /** No answer until `release()` or `close()`. A PUT's body is read, and not stored. */
  | { kind: 'stall' }
  /** A PUT is stored, then never answered: the client cannot know it arrived. */
  | { kind: 'store-then-stall' }
  | { kind: 'status'; status: number; code?: string };

export interface Seen { method: string; key: string; list: boolean; note: boolean }
export interface FaultRule { fault: Fault; match?: (r: Seen) => boolean; times?: number }

export interface Logged extends Seen { status: number | 'reset' | 'stall'; bytesOut: number }

export interface FakeS3Options {
  bucket: string;
  region: string;
  /** Access key id → secret. */
  keys: Record<string, string>;
  /** Largest gap between the request's date and this clock; AWS allows 15 minutes. */
  maxSkewMs?: number;
  now?: () => number;
  /** Keys longer than this many per page are continued, as AWS does at 1000. */
  pageSize?: number;
  /** Access key id → the only key prefix it may touch or list (a policy limited to one prefix); 403 elsewhere. */
  scopes?: Record<string, string>;
}

/** AWS's unreserved characters, every other byte %XX (RFC 3986), as the published algorithm encodes. */
function encode(s: string): string {
  return [...Buffer.from(s, 'utf8')].map(b => {
    const c = String.fromCharCode(b);
    return /[A-Za-z0-9\-._~]/.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }).join('');
}

const sha256hex = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();

export interface SignedRequest {
  method: string;
  /** The path and query as they came on the request line, still encoded. */
  rawUrl: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export type Verdict = { ok: true; accessKeyId: string } | { ok: false; status: number; code: string };

/**
 * The published SigV4 check (docs.aws.amazon.com, "Create a signed AWS API request"): canonical request from what came
 * on the wire, string to sign, signing key from the secret, signature compared in constant time.
 */
export function verifySigV4(r: SignedRequest, o: { region: string; service: string; keys: Record<string, string>; now: number; maxSkewMs: number }): Verdict {
  const no = (status: number, code: string): Verdict => ({ ok: false, status, code });
  const header = (n: string) => { const v = r.headers[n]; return Array.isArray(v) ? v.join(',') : v; };
  const auth = header('authorization');
  const m = auth && /^AWS4-HMAC-SHA256 Credential=([^/,\s]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request,\s*SignedHeaders=([a-z0-9;-]+),\s*Signature=([0-9a-f]{64})$/.exec(auth);
  if (!m) return no(403, 'AccessDenied');
  const [, keyId, scopeDate, region, service, signedList, signature] = m as unknown as string[];
  const secret = o.keys[keyId!];
  if (secret === undefined) return no(403, 'InvalidAccessKeyId');
  if (region !== o.region) return no(400, 'AuthorizationHeaderMalformed');
  if (service !== o.service) return no(403, 'SignatureDoesNotMatch');
  const amzDate = header('x-amz-date') ?? '';
  const d = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate);
  if (!d || amzDate.slice(0, 8) !== scopeDate) return no(403, 'AccessDenied');
  const at = Date.UTC(+d[1]!, +d[2]! - 1, +d[3]!, +d[4]!, +d[5]!, +d[6]!);
  if (Math.abs(o.now - at) > o.maxSkewMs) return no(403, 'RequestTimeTooSkewed');
  const signed = signedList!.split(';');
  if (!signed.includes('host') || !signed.includes('x-amz-date') || [...signed].sort().join(';') !== signedList) return no(403, 'AccessDenied');

  const q = r.rawUrl.indexOf('?');
  const rawPath = q < 0 ? r.rawUrl : r.rawUrl.slice(0, q);
  const rawQuery = q < 0 ? '' : r.rawUrl.slice(q + 1);
  let canonicalUri: string, canonicalQuery: string;
  try {
    canonicalUri = rawPath.split('/').map(seg => encode(decodeURIComponent(seg))).join('/') || '/';
    canonicalQuery = rawQuery === '' ? '' : rawQuery.split('&').map(p => {
      const eq = p.indexOf('=');
      const k = decodeURIComponent((eq < 0 ? p : p.slice(0, eq)).replace(/\+/g, '%20'));
      const v = eq < 0 ? '' : decodeURIComponent(p.slice(eq + 1).replace(/\+/g, '%20'));
      return [encode(k), encode(v)] as const;
    }).sort(([a, x], [b, y]) => a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('&');
  } catch { return no(400, 'InvalidURI'); }
  const canonicalHeaders = signed.map(n => {
    const v = header(n);
    if (v === undefined) return null;
    return `${n}:${v.trim().replace(/\s+/g, ' ')}\n`;
  });
  if (canonicalHeaders.includes(null)) return no(403, 'AccessDenied');
  const claimed = header('x-amz-content-sha256');
  const actual = sha256hex(r.body);
  // S3 refuses a body other than the one signed for.
  if (claimed !== undefined && claimed !== 'UNSIGNED-PAYLOAD' && claimed !== actual) return no(400, 'XAmzContentSHA256Mismatch');
  const canonicalRequest = [r.method, canonicalUri, canonicalQuery, canonicalHeaders.join(''), signedList, claimed ?? actual].join('\n');
  const scope = `${scopeDate}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  let key = hmac(`AWS4${secret}`, scopeDate!);
  for (const part of [region!, service!, 'aws4_request']) key = hmac(key, part);
  const expected = hmac(key, toSign);
  const given = Buffer.from(signature!, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return no(403, 'SignatureDoesNotMatch');
  return { ok: true, accessKeyId: keyId! };
}

const xml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

export class FakeS3 {
  readonly objects = new Map<string, Buffer>();
  readonly log: Logged[] = [];
  faults: FaultRule[] = [];
  /** Called as each request has been read, before it is answered. */
  onRequest?: (r: Seen) => void;
  /**
   * A listing as a lagging store or a party on the way would give it: the size listed for `key`, or undefined to leave
   * it out. The objects themselves are untouched.
   */
  alterListing?: (key: string, size: number) => number | undefined;
  private readonly stalled = new Set<ServerResponse>();
  private readonly sockets = new Set<Socket>();
  private readonly server = createServer((req, res) => { void this.handle(req, res); });
  private readonly o: Required<FakeS3Options>;
  url = '';

  private constructor(o: FakeS3Options) {
    this.o = { maxSkewMs: 15 * 60_000, now: Date.now, pageSize: 1000, scopes: {}, ...o };
    this.server.on('connection', (s) => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
  }

  static async start(o: FakeS3Options, port = 0): Promise<FakeS3> {
    const f = new FakeS3(o);
    await new Promise<void>((ok, fail) => { f.server.once('error', fail); f.server.listen(port, '127.0.0.1', () => ok()); });
    f.url = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
    return f;
  }

  /** Answers every stalled request with a 503, as a store that recovers would. */
  release(): void {
    for (const res of this.stalled) this.error(res, 503, 'ServiceUnavailable');
    this.stalled.clear();
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.stalled.clear();
    await new Promise<void>(ok => this.server.close(() => ok()));
  }

  /** Requests by kind as the client's budget names them: reads (GET, HEAD of a block), writes (PUT of a block), upkeep (the rest). */
  counts(): { reads: number; writes: number; upkeep: number; bytesOut: number } {
    const c = { reads: 0, writes: 0, upkeep: 0, bytesOut: 0 };
    for (const l of this.log) {
      c.bytesOut += l.bytesOut;
      if (l.list || l.note || l.method === 'DELETE') c.upkeep++;
      else if (l.method === 'PUT') c.writes++;
      else c.reads++;
    }
    return c;
  }

  private fault(seen: Seen): Fault | undefined {
    for (const r of this.faults) {
      if (r.match && !r.match(seen)) continue;
      if (r.times !== undefined) { if (r.times <= 0) continue; r.times--; }
      return r.fault;
    }
    return undefined;
  }

  private error(res: ServerResponse, status: number, code: string, head = false): number {
    const body = head ? '' : `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${code}</Message></Error>`;
    res.writeHead(status, { 'content-type': 'application/xml', 'content-length': Buffer.byteLength(body) });
    res.end(body);
    return Buffer.byteLength(body);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    let complete = true;
    try { for await (const c of req) chunks.push(c as Buffer); } catch { complete = false; }
    const body = Buffer.concat(chunks);
    const rawUrl = req.url ?? '/';
    const method = req.method ?? 'GET';
    const url = new URL(rawUrl, 'http://x');
    const parts = url.pathname.split('/').slice(1);
    const bucket = decodeURIComponent(parts[0] ?? '');
    const key = parts.slice(1).map(decodeURIComponent).join('/');
    const list = method === 'GET' && url.searchParams.get('list-type') === '2';
    const seen: Seen = { method, key, list, note: !list && /(^|\/)\.?[a-z]+(-[a-z]+)+$/.test(key) };
    const entry: Logged = { ...seen, status: 0, bytesOut: 0 };
    this.log.push(entry);
    if (!complete || (req.headers['content-length'] !== undefined && Number(req.headers['content-length']) !== body.length)) {
      entry.status = 'reset';
      return;   // the client went away mid-body: nothing stored, as S3 stores no part of an unfinished PUT
    }
    this.onRequest?.(seen);
    const f = this.fault(seen);
    if (f?.kind === 'reset') { entry.status = 'reset'; req.socket.destroy(); return; }
    if (f?.kind === 'stall') { entry.status = 'stall'; this.stalled.add(res); return; }
    if (f?.kind === 'status') { entry.status = f.status; entry.bytesOut = this.error(res, f.status, f.code ?? 'InternalError', method === 'HEAD'); return; }

    const v = verifySigV4({ method, rawUrl, headers: req.headers, body }, { region: this.o.region, service: 's3', keys: this.o.keys, now: this.o.now(), maxSkewMs: this.o.maxSkewMs });
    const fail = (status: number, code: string) => { entry.status = status; entry.bytesOut = this.error(res, status, code, method === 'HEAD'); };
    if (!v.ok) return fail(v.status, v.code);
    if (bucket !== this.o.bucket) return fail(404, 'NoSuchBucket');
    const scope = this.o.scopes[v.accessKeyId];
    if (scope !== undefined && !(list ? url.searchParams.get('prefix') ?? '' : key).startsWith(scope)) return fail(403, 'AccessDenied');

    if (list) return this.list(url, res, entry);
    if (!key) return fail(400, 'InvalidRequest');
    if (method === 'PUT') {
      if (req.headers['if-none-match'] === '*' && this.objects.has(key)) return fail(412, 'PreconditionFailed');
      this.objects.set(key, Buffer.from(body));
      if (f?.kind === 'store-then-stall') { entry.status = 'stall'; this.stalled.add(res); return; }
      entry.status = 200;
      res.writeHead(200, { etag: `"${createHash('md5').update(body).digest('hex')}"`, 'content-length': 0 });
      res.end();
      return;
    }
    if (method === 'DELETE') {
      this.objects.delete(key);
      entry.status = 204;
      res.writeHead(204);
      res.end();
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') return fail(405, 'MethodNotAllowed');
    const held = this.objects.get(key);
    if (!held) return fail(404, 'NoSuchKey');
    let out = held, status = 200;
    const headers: Record<string, string | number> = { 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes' };
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (req.headers.range !== undefined) {
      const start = range ? Number(range[1]) : NaN;
      const end = range && range[2] ? Math.min(Number(range[2]), held.length - 1) : held.length - 1;
      if (!range || start >= held.length || start > end) {
        entry.status = 416;
        res.writeHead(416, { 'content-range': `bytes */${held.length}`, 'content-length': 0 });
        res.end();
        return;
      }
      out = held.subarray(start, end + 1);
      status = 206;
      headers['content-range'] = `bytes ${start}-${end}/${held.length}`;
    }
    headers['content-length'] = out.length;
    entry.status = status;
    res.writeHead(status, headers);
    if (method === 'HEAD') { res.end(); return; }
    entry.bytesOut = out.length;
    res.end(out);
  }

  private list(url: URL, res: ServerResponse, entry: Logged): void {
    const prefix = url.searchParams.get('prefix') ?? '';
    const max = Math.min(Number(url.searchParams.get('max-keys') ?? 1000) || 1000, this.o.pageSize);
    const token = url.searchParams.get('continuation-token');
    const after = token ? Buffer.from(token, 'base64url').toString('utf8') : '';
    const keys = [...this.objects.keys()].filter(k => k.startsWith(prefix) && k > after).sort();
    const page = keys.slice(0, max);
    const truncated = keys.length > page.length;
    const shown = page.flatMap(k => {
      const size = this.alterListing ? this.alterListing(k, this.objects.get(k)!.length) : this.objects.get(k)!.length;
      return size === undefined ? [] : [{ k, size }];
    });
    const body = `<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">`
      + `<Name>${xml(this.o.bucket)}</Name><Prefix>${xml(prefix)}</Prefix><KeyCount>${shown.length}</KeyCount><MaxKeys>${max}</MaxKeys>`
      + `<IsTruncated>${truncated}</IsTruncated>`
      + shown.map(({ k, size }) => `<Contents><Key>${xml(k)}</Key><LastModified>2026-12-27T00:00:00.000Z</LastModified>`
        + `<ETag>&quot;${createHash('md5').update(this.objects.get(k)!).digest('hex')}&quot;</ETag><Size>${size}</Size>`
        + `<StorageClass>STANDARD</StorageClass></Contents>`).join('')
      + (truncated ? `<NextContinuationToken>${Buffer.from(page.at(-1)!, 'utf8').toString('base64url')}</NextContinuationToken>` : '')
      + `</ListBucketResult>`;
    entry.status = 200;
    entry.bytesOut = Buffer.byteLength(body);
    res.writeHead(200, { 'content-type': 'application/xml', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  }
}
