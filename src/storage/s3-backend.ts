import type { BlockBackend } from '../engine/content/backend.js';
import type { Cid } from '../engine/content/cid.js';
import { signRequest, payloadHash, amzDate, uriEncode } from './sigv4.js';
import { MAX_BLOCK_BYTES, type RequestKind, type TransferMeter } from './transfer-budget.js';

/**
 * S3-compatible block backend — **opt-in, operator-configured, never a default.**
 * The protocol must run with every node on plain local disk; an object store the
 * core reached for would be a required party. Inert without credentials, and no
 * fallback endpoint exists anywhere in the tree. Not an S3 server. Content is
 * immutable and hash-keyed, so only HEAD/GET/PUT/DELETE + ListObjectsV2 are used.
 * ARCHITECTURE.md §8.6.
 */

export interface S3BackendConfig {
  /** Base endpoint, e.g. `https://s3.eu-central-1.amazonaws.com` or `http://minio.lan:9000`. */
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Key prefix inside the bucket. Trailing slash optional. */
  prefix?: string;
  /**
   * Path style (`endpoint/bucket/key`) is the default: every self-hosted store
   * speaks it, while virtual-host style needs DNS the operator may not control.
   */
  forcePathStyle?: boolean;
  /** Largest object ever read into memory. Larger ones are refused by `put`, and ignored when others put them in the bucket. */
  maxBlockBytes?: number;
  /** A listing longer than this is given up: a service that never ends one would fill the memory. */
  maxObjects?: number;
  /** For one whole request, body included: a server that drips bytes must not hold a reader for ever. */
  timeoutMs?: number;
}

export interface S3BackendDeps {
  /** Asked before every request. Required: running without a limit is the operator's word (`UNMETERED`, or an unlimited budget), never a default. */
  budget: TransferMeter;
  /** Clock and transport, injected so the backend is testable without a bucket. */
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * Why the account gave no block. Carries the operation and a status only: transport errors quote URLs and header values,
 * and a store's error page repeats the key id and the signature, so neither is ever passed on, not even as `cause`.
 */
export class RemoteError extends Error {
  override readonly name = 'RemoteError';
  constructor(message: string, readonly reason: 'unreachable' | 'refused' | 'wrong-answer', readonly status?: number, readonly code?: S3ErrorCode) {
    super(`S3Backend: ${message}`);
  }
}

/**
 * The error codes passed on, so an operator learns what to fix. Only these words: a code is the store's text, and one
 * could repeat the key id, which is letters too.
 */
const ERROR_CODES = ['AccessDenied', 'InvalidAccessKeyId', 'SignatureDoesNotMatch', 'RequestTimeTooSkewed', 'NoSuchBucket',
  'AuthorizationHeaderMalformed', 'PermanentRedirect', 'InvalidBucketName', 'SlowDown', 'InternalError', 'ServiceUnavailable'] as const;
export type S3ErrorCode = typeof ERROR_CODES[number];
const codeOf = (page: Uint8Array): S3ErrorCode | undefined => {
  const c = /<Code>([A-Za-z]{1,64})<\/Code>/.exec(new TextDecoder().decode(page))?.[1];
  return (ERROR_CODES as readonly string[]).includes(c ?? '') ? c as S3ErrorCode : undefined;
};

/** A name of the node's own objects beside the blocks: never hex alone, so never a block's key or listed as one. */
const NOTE = /^[a-z]+(-[a-z]+)+$/;

/** Error pages are read up to this and never shown. */
const ERROR_BYTES = 4096;
/** 1000 keys with their metadata; a longer page is not a listing. */
const LIST_PAGE_BYTES = 2 * 1024 * 1024;
const PAGE_KEYS = 1000;
const DEFAULT_MAX_OBJECTS = 10_000_000;

interface Answer { status: number; ok: boolean; headers: Headers; body: Uint8Array; code?: S3ErrorCode }

export class S3Backend implements BlockBackend {
  /** `#`, not `private`: a logged or serialised backend must not show the secret. */
  readonly #config: S3BackendConfig;
  private readonly prefix: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly budget: TransferMeter;
  private readonly maxBlockBytes: number;
  private readonly maxPages: number;
  private readonly timeoutMs: number;
  /** Cached total; -1 until the first listing (see {@link bytesUsed}). */
  private used = -1;

  constructor(config: S3BackendConfig, deps: S3BackendDeps) {
    for (const field of ['endpoint', 'bucket', 'region', 'accessKeyId', 'secretAccessKey'] as const) {
      if (!config[field]) throw new Error(`S3Backend: ${field} is required`);
    }
    // Checked here because the transport's own complaint would quote the value.
    for (const field of ['region', 'accessKeyId', 'secretAccessKey'] as const) {
      if (!/^[\x21-\x7e]+$/.test(config[field])) throw new Error(`S3Backend: ${field} holds a space or an unprintable character`);
    }
    let url: URL | undefined;
    try { url = new URL(config.endpoint); } catch { /* refused below */ }
    if (!url || !/^https?:$/.test(url.protocol)) throw new Error('S3Backend: endpoint is not an http(s) address');
    if (url.username || url.password) throw new Error('S3Backend: endpoint must not contain a user name or password');
    if (!deps?.budget) throw new Error('S3Backend: a transfer budget is required (pass UNMETERED to run without one)');
    this.#config = { ...config };
    this.budget = deps.budget;
    this.maxBlockBytes = config.maxBlockBytes ?? MAX_BLOCK_BYTES;
    this.maxPages = Math.ceil((config.maxObjects ?? DEFAULT_MAX_OBJECTS) / PAGE_KEYS);
    this.timeoutMs = config.timeoutMs ?? 120_000;
    this.prefix = config.prefix ? config.prefix.replace(/^\/+|\/+$/g, '') + '/' : '';
    this.fetchFn = deps.fetch ?? ((...a) => fetch(...a));
    this.now = deps.now ?? Date.now;
  }

  /**
   * `<prefix><first 2 hex>/<cid>` — the filesystem backend's layout, so an
   * operator can move between disk and bucket without re-uploading.
   */
  private keyFor(cid: Cid): string {
    // Guard so a malformed cid can never walk out of the prefix.
    if (!/^[0-9a-f]{4,}$/i.test(cid)) throw new Error(`invalid cid: ${cid}`);
    return `${this.prefix}${cid.slice(0, 2)}/${cid}`;
  }

  private urlFor(key: string): { url: string; path: string; host: string } {
    const base = new URL(this.#config.endpoint);
    const encodedKey = key.split('/').map(s => uriEncode(s)).join('/');
    if (this.#config.forcePathStyle === false) {
      const host = `${this.#config.bucket}.${base.host}`;
      return { url: `${base.protocol}//${host}/${encodedKey}`, path: `/${encodedKey}`, host };
    }
    const path = `/${uriEncode(this.#config.bucket)}/${encodedKey}`;
    return { url: `${base.protocol}//${base.host}${path}`, path, host: base.host };
  }

  /**
   * One request: counted against the budget first, then sent, with at most `maxBytes` of the answer read. Never follows a
   * redirect: that would be a second, uncounted request, to a host the operator did not name.
   */
  private async send(
    method: 'GET' | 'HEAD' | 'PUT' | 'DELETE',
    key: string,
    opts: {
      what: string; maxBytes?: number; exact?: boolean; body?: Uint8Array; query?: Record<string, string>; range?: string;
      kind?: RequestKind; onlyIfAbsent?: boolean;
    },
  ): Promise<Answer> {
    const { what, body, query, maxBytes = 0, exact, range } = opts;
    const { url, path, host } = this.urlFor(key);
    const contentSha256 = await payloadHash(body);
    const headers = await signRequest({
      method,
      path,
      query,
      headers: { host, ...(opts.onlyIfAbsent ? { 'if-none-match': '*' } : {}) },
      contentSha256,
      amzDate: amzDate(this.now()),
      region: this.#config.region,
      service: 's3',
      accessKeyId: this.#config.accessKeyId,
      secretAccessKey: this.#config.secretAccessKey,
    });
    const qs = query && Object.keys(query).length
      ? '?' + Object.keys(query).sort().map(k => `${uriEncode(k)}=${uriEncode(query[k]!)}`).join('&')
      : '';
    // An upload's or a HEAD's answer is at most an error page, counted once read: used-up downloads must not stop uploads.
    const reserved = maxBytes ? Math.max(maxBytes, ERROR_BYTES) : 0;
    const kind: RequestKind = opts.kind ?? (method === 'PUT' ? 'write' : method === 'DELETE' || query ? 'upkeep' : 'read');
    const held = await this.budget.reserve(kind, reserved);
    try {
      const res = await this.fetchFn(url + qs, {
        method,
        // identity: a compressed answer would make the bytes read differ from the bytes charged.
        headers: { ...headers, 'accept-encoding': 'identity', ...(range ? { range } : {}) },
        body: body ? (body.slice().buffer as ArrayBuffer) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      // `fetch` has already sent a request answered with 421 a second time, and offers no way to stop that.
      if (res.status === 421) await this.budget.reserve(kind, 0).catch(() => {});
      // Decoded as it is read, so its real size could not be counted. A refusal, not a wrong answer: the block may be fine.
      if (!/^(identity|aws-chunked)?$/i.test(res.headers.get('content-encoding') ?? '')) {
        await res.body?.cancel().catch(() => {});
        throw new RemoteError(`${what} came compressed`, 'refused', res.status);
      }
      const announced = res.headers.get('content-length');
      if (res.ok && exact && announced !== null && Number(announced) !== maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new RemoteError(`${what} came with another length`, 'wrong-answer', res.status);
      }
      const cap = res.ok ? maxBytes : ERROR_BYTES;
      const read = method === 'HEAD' ? { bytes: new Uint8Array(0), more: false } : await readUpTo(res, cap);
      if (!read.more) held.settle(read.bytes.length);
      else if (res.ok && maxBytes) throw new RemoteError(`${what} was longer than it may be`, 'wrong-answer', res.status);
      else if (!reserved) held.settle(ERROR_BYTES);
      return { status: res.status, ok: res.ok, headers: res.headers, body: read.bytes, code: res.ok ? undefined : codeOf(read.bytes) };
    } catch (e) {
      if (e instanceof RemoteError) throw e;
      throw new RemoteError(`${what} got no answer (${transportCode(e)})`, 'unreachable');
    }
  }

  // ── strict calls: undefined means the account said "no such object"; anything short of an answer throws ────────────

  /** The object's size. */
  async stat(cid: Cid): Promise<number | undefined> {
    const what = `HEAD ${short(cid)}`;
    const res = await this.send('HEAD', this.keyFor(cid), { what });
    if (res.status === 404) return undefined;
    if (!res.ok) throw refused(what, res);
    return Number(res.headers.get('content-length') ?? 0);
  }

  /**
   * The bytes as sent, NOT checked against the hash. Give the size when known: it is what the budget is charged up front.
   * `root`: a leased file's manifest, which may use what the budget keeps for it (transfer-budget.ts).
   */
  async read(cid: Cid, size?: number, root = false): Promise<Uint8Array | undefined> {
    const what = `GET ${short(cid)}`;
    const res = await this.send('GET', this.keyFor(cid), { what, maxBytes: size ?? this.maxBlockBytes, exact: size !== undefined, ...(root ? { kind: 'root' } : {}) });
    // The bucket gone, or a proxy's page, is a 404 too, and says nothing about this block.
    if (res.status === 404 && /<Code>NoSuchKey<\/Code>/.test(new TextDecoder().decode(res.body))) return undefined;
    if (!res.ok) throw refused(what, res);
    return res.body;
  }

  /**
   * Bytes [start, end) of the object, which must lie inside it; only those are charged and read. NOT checked against
   * the hash. An answer of another length (a store that ignores ranges) throws a wrong answer.
   */
  async readRange(cid: Cid, start: number, end: number): Promise<Uint8Array | undefined> {
    if (!(Number.isSafeInteger(start) && Number.isSafeInteger(end) && 0 <= start && start < end)) throw new RangeError('S3Backend: empty or bad range');
    const what = `GET ${short(cid)} ${start}-${end - 1}`;
    const res = await this.send('GET', this.keyFor(cid), { what, maxBytes: end - start, exact: true, range: `bytes=${start}-${end - 1}` });
    if (res.status === 404 && /<Code>NoSuchKey<\/Code>/.test(new TextDecoder().decode(res.body))) return undefined;
    if (res.status !== 206 && !(res.status === 200 && start === 0)) throw res.ok ? new RemoteError(`${what} came whole`, 'wrong-answer', res.status) : refused(what, res);
    return res.body;
  }

  /** Throws a RangeError for a block too large ever to be listed or read back. Uploads whether or not the key exists, which is what replaces a damaged object. Resolves once the account has it. */
  async write(cid: Cid, bytes: Uint8Array): Promise<void> {
    await this.upload(cid, bytes);
    this.used = -1;
  }

  /** Idempotent, as S3's own DELETE is. */
  async remove(cid: Cid): Promise<void> {
    await this.erase(cid);
    this.used = -1;
  }

  private async upload(cid: Cid, bytes: Uint8Array): Promise<void> {
    if (bytes.length > this.maxBlockBytes) throw new RangeError(`S3Backend: ${short(cid)} is too large (${bytes.length} bytes; at most ${this.maxBlockBytes})`);
    const what = `PUT ${short(cid)}`;
    const res = await this.send('PUT', this.keyFor(cid), { what, body: bytes });
    if (!res.ok) throw refused(what, res);
  }

  private async erase(cid: Cid): Promise<void> {
    const what = `DELETE ${short(cid)}`;
    const res = await this.send('DELETE', this.keyFor(cid), { what });
    if (!res.ok && res.status !== 404) throw refused(what, res);
  }

  // ── the node's own small objects (the owner's marker, the bucket's shared key) ──────────────────────────────────────

  /**
   * The text of note `name` beside the blocks; undefined when the account says there is none. Counted as upkeep, so a
   * node whose reads are used up can still start.
   */
  async readNote(name: string, atRoot = false): Promise<string | undefined> {
    const what = `GET ${atRoot ? '.' : ''}${name}`;
    const res = await this.send('GET', this.noteKey(name, atRoot), { what, maxBytes: ERROR_BYTES, kind: 'upkeep' });
    if (res.status === 404 && /<Code>NoSuchKey<\/Code>/.test(new TextDecoder().decode(res.body))) return undefined;
    if (!res.ok) throw refused(what, res);
    return new TextDecoder().decode(res.body);
  }

  /** Writes note `name`; with `onlyIfAbsent`, 'exists' when the account has one already or another write won (a store may ignore the condition). */
  async writeNote(name: string, text: string, onlyIfAbsent: boolean, atRoot = false): Promise<'written' | 'exists'> {
    const what = `PUT ${atRoot ? '.' : ''}${name}`;
    const body = new TextEncoder().encode(text);
    if (body.length > ERROR_BYTES) throw new RangeError('S3Backend: a note is at most 4 KB');
    const res = await this.send('PUT', this.noteKey(name, atRoot), { what, body, kind: 'upkeep', onlyIfAbsent });
    // 409: AWS's answer to the loser of two conditional writes at once; the caller reads back what won.
    if (onlyIfAbsent && (res.status === 412 || res.status === 409)) return 'exists';
    if (!res.ok) throw refused(what, res);
    return 'written';
  }

  /** `atRoot`: one note for the whole bucket, outside every prefix; its dot keeps it apart from an empty prefix's own notes. */
  private noteKey(name: string, atRoot: boolean): string {
    if (!NOTE.test(name)) throw new Error(`S3Backend: not a note name: ${name.slice(0, 40)}`);
    return atRoot ? `.${name}` : `${this.prefix}${name}`;
  }

  // ── BlockBackend: on its own, a network failure on a read is a miss; a used-up budget always throws ───────────────────

  async has(cid: Cid): Promise<boolean> {
    try {
      return (await this.stat(cid)) !== undefined;
    } catch (e) {
      // A network failure also reads false: harmless for `put` (a re-upload),
      // but it is NOT proof of absence — a caller deciding repair must retry.
      if (e instanceof RemoteError) return false;
      throw e;
    }
  }

  async get(cid: Cid): Promise<Uint8Array | undefined> {
    try {
      return await this.read(cid);
    } catch (e) {
      if (e instanceof RemoteError) return undefined;
      throw e;
    }
  }

  async put(cid: Cid, bytes: Uint8Array): Promise<number> {
    if (await this.has(cid)) return 0;   // content-addressed dedup
    // A failed write MUST throw: 0 means "already held", so the caller would
    // record a replica that does not exist.
    await this.upload(cid, bytes);
    if (this.used >= 0) this.used += bytes.length;
    return bytes.length;
  }

  async delete(cid: Cid): Promise<number> {
    const size = await this.stat(cid);   // an outage throws: 0 would mean the block is not there
    if (size === undefined) return 0;
    await this.erase(cid);
    if (this.used >= 0) this.used -= size;
    return size;
  }

  /** Listed once on first call, then tracked incrementally by put/delete. */
  async bytesUsed(): Promise<number> {
    if (this.used >= 0) return this.used;
    let total = 0;
    for (const { size } of await this.entries()) total += size;
    this.used = total;
    return total;
  }

  async list(): Promise<Cid[]> {
    return (await this.entries()).map(o => o.cid);
  }

  /**
   * ListObjectsV2, following continuation tokens — a page caps at 1000 keys, and
   * stopping there would under-report `bytesUsed` and over-accept assignments.
   * Anything that is not a complete listing throws: a short one reads as lost blocks.
   */
  async entries(): Promise<{ cid: Cid; size: number }[]> {
    const out: { cid: Cid; size: number }[] = [];
    const seen = new Set<string>();
    let token: string | undefined, pages = 0;
    do {
      if (++pages > this.maxPages) throw new RemoteError(`LIST did not end within ${this.maxPages} pages (maxObjects)`, 'wrong-answer');
      const query: Record<string, string> = { 'list-type': '2', 'max-keys': String(PAGE_KEYS) };
      if (this.prefix) query.prefix = this.prefix;
      if (token) query['continuation-token'] = token;
      const res = await this.send('GET', '', { what: 'LIST', maxBytes: LIST_PAGE_BYTES, query });
      if (!res.ok) throw refused('LIST', res);
      const xml = new TextDecoder().decode(res.body);
      const broken = () => new RemoteError('LIST was not a complete listing', 'wrong-answer', res.status);
      if (!/<ListBucketResult[\s>]/.test(xml) || !/<\/ListBucketResult>\s*$/.test(xml)) throw broken();
      // Not one expression over the whole page: unclosed entries would take it quadratic time.
      for (let n = 0, at = xml.indexOf('<Contents>'); at >= 0; n++) {
        const end = xml.indexOf('</Contents>', at);
        if (end < 0 || n >= PAGE_KEYS) throw broken();
        const entry = xml.slice(at, end);
        at = xml.indexOf('<Contents>', end);
        const key = unescapeXml(/<Key>([^<]*)<\/Key>/.exec(entry)?.[1] ?? '');
        const size = Number(/<Size>(\d+)<\/Size>/.exec(entry)?.[1] ?? NaN);
        const cid = key.slice(key.lastIndexOf('/') + 1);
        // Skip keys the network did not write (a shared bucket).
        if (!/^[0-9a-f]{4,}$/i.test(cid) || key !== this.keyFor(cid)) continue;
        if (!Number.isSafeInteger(size)) throw broken();
        if (size <= this.maxBlockBytes) out.push({ cid, size });
      }
      token = undefined;
      if (/<IsTruncated>true<\/IsTruncated>/.test(xml)) {
        token = unescapeXml(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '');
        if (!token || seen.has(token)) throw broken();
        seen.add(token);
      }
    } while (token);
    return out;
  }
}

const short = (cid: Cid): string => `${cid.slice(0, 12)}…`;
const refused = (what: string, res: Answer): RemoteError =>
  new RemoteError(`${what} returned ${res.status}${res.code ? ` (${res.code})` : ''}`, 'refused', res.status, res.code);

/** Only a code made of the platform's own words; the message beside it may quote a header or an address. */
function transportCode(e: unknown): string {
  if ((e as Error | undefined)?.name === 'TimeoutError') return 'timed out';
  const code = (e as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return typeof code === 'string' && /^(E[A-Z]{2,20}|UND_ERR_[A-Z_]{2,40})$/.test(code) ? code : 'network error';
}

function unescapeXml(s: string): string {
  return s.replace(/&(?:#(\d{1,6})|#x([0-9a-f]{1,5})|(amp|lt|gt|quot|apos));/gi, (_, dec, hex, name: string) =>
    name ? { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name.toLowerCase()]! : String.fromCodePoint(dec ? Number(dec) : parseInt(hex, 16)));
}

/** Stops the transfer as soon as more than `cap` bytes have come: `more` means the rest was not taken. */
async function readUpTo(res: Response, cap: number): Promise<{ bytes: Uint8Array; more: boolean }> {
  const parts: Uint8Array[] = [];
  let n = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > cap) {
        await reader.cancel().catch(() => {});
        return { bytes: new Uint8Array(0), more: true };
      }
      parts.push(value);
    }
  }
  if (parts.length === 1) return { bytes: parts[0]!, more: false };
  const bytes = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { bytes.set(p, at); at += p.length; }
  return { bytes, more: false };
}

/**
 * Build from operator-supplied env, or `undefined` — an ordinary answer, not an
 * error: no config means local disk. Required: `S3_ENDPOINT`, `S3_BUCKET`,
 * `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. Optional: `S3_REGION` (default
 * `us-east-1`), `S3_PREFIX`, `S3_FORCE_PATH_STYLE=0` for virtual-host addressing.
 * `S3_MAX_OBJECTS` raises the longest listing accepted. The account's spending limits have their own variables: `budgetLimitsFromEnv`.
 */
export function s3BackendFromEnv(
  env: Record<string, string | undefined> = process.env,
  deps: S3BackendDeps,
): S3Backend | undefined {
  const endpoint = env.S3_ENDPOINT;
  const bucket = env.S3_BUCKET;
  const accessKeyId = env.S3_ACCESS_KEY_ID;
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return undefined;
  return new S3Backend({
    endpoint, bucket, accessKeyId, secretAccessKey,
    region: env.S3_REGION || 'us-east-1',
    prefix: env.S3_PREFIX,
    forcePathStyle: env.S3_FORCE_PATH_STYLE !== '0',
    ...(Number(env.S3_MAX_OBJECTS) > 0 ? { maxObjects: Number(env.S3_MAX_OBJECTS) } : {}),
  }, deps);
}
