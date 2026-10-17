import type { BlockBackend } from '../engine/content/backend.js';
import type { Cid } from '../engine/content/cid.js';
import { signRequest, payloadHash, amzDate, uriEncode } from './sigv4.js';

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
}

/** Clock and transport, injected so the backend is testable without a bucket. */
export interface S3BackendDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

export class S3Backend implements BlockBackend {
  private readonly prefix: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  /** Cached total; -1 until the first listing (see {@link bytesUsed}). */
  private used = -1;

  constructor(private readonly config: S3BackendConfig, deps: S3BackendDeps = {}) {
    for (const field of ['endpoint', 'bucket', 'region', 'accessKeyId', 'secretAccessKey'] as const) {
      if (!config[field]) throw new Error(`S3Backend: ${field} is required`);
    }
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
    const base = new URL(this.config.endpoint);
    const encodedKey = key.split('/').map(s => uriEncode(s)).join('/');
    if (this.config.forcePathStyle === false) {
      const host = `${this.config.bucket}.${base.host}`;
      return { url: `${base.protocol}//${host}/${encodedKey}`, path: `/${encodedKey}`, host };
    }
    const path = `/${uriEncode(this.config.bucket)}/${encodedKey}`;
    return { url: `${base.protocol}//${base.host}${path}`, path, host: base.host };
  }

  private async send(
    method: string,
    key: string,
    body?: Uint8Array,
    query?: Record<string, string>,
  ): Promise<Response> {
    const { url, path, host } = this.urlFor(key);
    const contentSha256 = await payloadHash(body);
    const headers = await signRequest({
      method,
      path,
      query,
      headers: { host },
      contentSha256,
      amzDate: amzDate(this.now()),
      region: this.config.region,
      service: 's3',
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
    });
    const qs = query && Object.keys(query).length
      ? '?' + Object.keys(query).sort().map(k => `${uriEncode(k)}=${uriEncode(query[k]!)}`).join('&')
      : '';
    return this.fetchFn(url + qs, {
      method,
      headers,
      body: body ? (body.slice().buffer as ArrayBuffer) : undefined,
    });
  }

  async has(cid: Cid): Promise<boolean> {
    const key = this.keyFor(cid);   // outside the try: see get()
    try {
      const res = await this.send('HEAD', key);
      return res.ok;
    } catch {
      // A network failure also reads false: harmless for `put` (a re-upload),
      // but it is NOT proof of absence — a caller deciding repair must retry.
      return false;
    }
  }

  async get(cid: Cid): Promise<Uint8Array | undefined> {
    // Key OUTSIDE the try: a prefix-escape attempt must throw, not read as a miss.
    const key = this.keyFor(cid);
    try {
      const res = await this.send('GET', key);
      if (!res.ok) return undefined;
      return new Uint8Array(await res.arrayBuffer());
    } catch {
      return undefined;
    }
  }

  async put(cid: Cid, bytes: Uint8Array): Promise<number> {
    if (await this.has(cid)) return 0;   // content-addressed dedup
    const res = await this.send('PUT', this.keyFor(cid), bytes);
    if (!res.ok) {
      // A failed write MUST throw: 0 means "already held", so the caller would
      // record a replica that does not exist.
      throw new Error(`S3Backend: PUT ${cid.slice(0, 12)}… returned ${res.status}`);
    }
    if (this.used >= 0) this.used += bytes.length;
    return bytes.length;
  }

  async delete(cid: Cid): Promise<number> {
    const key = this.keyFor(cid);
    let size = 0;
    try {
      const head = await this.send('HEAD', key);
      if (!head.ok) return 0;
      size = Number(head.headers.get('content-length') ?? 0);
    } catch {
      return 0;
    }
    const res = await this.send('DELETE', key);
    // S3 DELETE is idempotent and answers 204 whether or not the key existed.
    if (!res.ok && res.status !== 404) {
      throw new Error(`S3Backend: DELETE ${cid.slice(0, 12)}… returned ${res.status}`);
    }
    if (this.used >= 0) this.used -= size;
    return size;
  }

  /** Listed once on first call, then tracked incrementally by put/delete. */
  async bytesUsed(): Promise<number> {
    if (this.used >= 0) return this.used;
    let total = 0;
    for (const { size } of await this.listObjects()) total += size;
    this.used = total;
    return total;
  }

  async list(): Promise<Cid[]> {
    return (await this.listObjects()).map(o => o.cid);
  }

  /**
   * ListObjectsV2, following continuation tokens — a page caps at 1000 keys, and
   * stopping there would under-report `bytesUsed` and over-accept assignments.
   */
  private async listObjects(): Promise<{ cid: Cid; size: number }[]> {
    const out: { cid: Cid; size: number }[] = [];
    let token: string | undefined;
    do {
      const query: Record<string, string> = { 'list-type': '2', 'max-keys': '1000' };
      if (this.prefix) query.prefix = this.prefix;
      if (token) query['continuation-token'] = token;
      const res = await this.send('GET', '', undefined, query);
      if (!res.ok) throw new Error(`S3Backend: LIST returned ${res.status}`);
      const xml = await res.text();
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = /<Key>([^<]*)<\/Key>/.exec(m[1]!)?.[1];
        const size = Number(/<Size>(\d+)<\/Size>/.exec(m[1]!)?.[1] ?? 0);
        if (!key) continue;
        const cid = key.slice(key.lastIndexOf('/') + 1);
        // Skip keys the network did not write (a shared bucket).
        if (!/^[0-9a-f]{4,}$/i.test(cid)) continue;
        out.push({ cid, size });
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
        ? /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1]
        : undefined;
    } while (token);
    return out;
  }
}

/**
 * Build from operator-supplied env, or `undefined` — an ordinary answer, not an
 * error: no config means local disk. Required: `S3_ENDPOINT`, `S3_BUCKET`,
 * `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. Optional: `S3_REGION` (default
 * `us-east-1`), `S3_PREFIX`, `S3_FORCE_PATH_STYLE=0` for virtual-host addressing.
 */
export function s3BackendFromEnv(
  env: Record<string, string | undefined> = process.env,
  deps: S3BackendDeps = {},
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
  }, deps);
}
