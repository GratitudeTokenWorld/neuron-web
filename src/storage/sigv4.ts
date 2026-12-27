import { webcrypto } from 'node:crypto';

/**
 * AWS Signature Version 4, zero dependencies — the S3 backend needs signing and
 * nothing else from an SDK (ARCHITECTURE.md §8.6). Pure (the caller passes the
 * clock) so it is pinned to AWS's published vectors: a signer tested against
 * itself passes while signing garbage.
 */

const encoder = new TextEncoder();

function hex(bytes: Uint8Array): string {
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  return new Uint8Array(await webcrypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
}

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const k = await webcrypto.subtle.importKey(
    'raw', key as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return new Uint8Array(await webcrypto.subtle.sign('HMAC', k, encoder.encode(data)));
}

/** SHA-256 of a payload, hex — what `x-amz-content-sha256` carries. */
export async function payloadHash(body: Uint8Array | undefined): Promise<string> {
  return hex(await sha256(body ?? new Uint8Array(0)));
}

/**
 * RFC 3986 encoding — NOT `encodeURIComponent`, which leaves `!'()*` alone; SigV4
 * needs them encoded, and a mismatch fails as a misleading credentials error.
 */
export function uriEncode(str: string, encodeSlash = true): string {
  let out = '';
  for (const ch of str) {
    if (/[A-Za-z0-9\-._~]/.test(ch)) out += ch;
    else if (ch === '/') out += encodeSlash ? '%2F' : '/';
    else {
      for (const b of encoder.encode(ch)) out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return out;
}

export interface SignRequestArgs {
  method: string;
  /** Already-encoded absolute path, e.g. `/bucket/ab/abcd…`. Must begin with `/`. */
  path: string;
  /** Query parameters, unencoded. Sorted and encoded here. */
  query?: Record<string, string>;
  /**
   * Headers to sign. `host` is required; `x-amz-date` and `x-amz-content-sha256`
   * are added from `amzDate`/`contentSha256` if absent. Names are lower-cased.
   */
  headers: Record<string, string>;
  /** Hex SHA-256 of the body (see `payloadHash`). */
  contentSha256: string;
  /** `YYYYMMDDTHHMMSSZ` — the caller's clock, so this module has none. */
  amzDate: string;
  region: string;
  service?: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * Sign a request; returns the full header set including `Authorization`. The
 * canonical request follows the spec's exact order — any mismatch is one opaque
 * `SignatureDoesNotMatch`, hence the vector tests.
 */
export async function signRequest(args: SignRequestArgs): Promise<Record<string, string>> {
  const { method, path, query = {}, contentSha256, amzDate, region,
    service = 's3', accessKeyId, secretAccessKey } = args;

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(args.headers)) headers[k.toLowerCase()] = v.trim();
  headers['x-amz-date'] ??= amzDate;
  if (service === 's3') headers['x-amz-content-sha256'] ??= contentSha256;
  if (!headers['host']) throw new Error('signRequest: host header is required');

  const canonicalQuery = Object.keys(query).sort()
    .map(k => `${uriEncode(k)}=${uriEncode(query[k]!)}`)
    .join('&');

  const signedNames = Object.keys(headers).sort();
  const canonicalHeaders = signedNames.map(n => `${n}:${headers[n]}\n`).join('');
  const signedHeaders = signedNames.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    path,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    contentSha256,
  ].join('\n');

  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    hex(await sha256(canonicalRequest)),
  ].join('\n');

  let key: Uint8Array = encoder.encode(`AWS4${secretAccessKey}`);
  for (const part of [date, region, service, 'aws4_request']) key = await hmac(key, part);
  const signature = hex(await hmac(key, stringToSign));

  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, `
      + `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** `YYYYMMDDTHHMMSSZ` from a millisecond timestamp. */
export function amzDate(now: number): string {
  return new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}
