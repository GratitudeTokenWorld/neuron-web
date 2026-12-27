/**
 * Reading a smoke HTTP response body. An older peer ends a body only by
 * closing the data channel, which Chromium reports ~200 ms after the last byte
 * (MEASURED, research/2026-12-26/storage-node-browser-proof.md), so a read
 * stops once the length the peer declared has arrived.
 */

import { STREAM_CHUNK_SIZE } from './manifest';

/** The most a block read takes in. A block is one chunk and its encryption overhead; without a limit a peer could stream until this device is out of memory. */
export const MAX_READ_BYTES = STREAM_CHUNK_SIZE + 64 * 1024;

/**
 * The body length the headers declare: the span of a 206's Content-Range, or
 * a 200's Content-Length. Undefined when absent or malformed. Untrusted: it only
 * decides when to stop reading; the caller's hash check still judges the bytes.
 */
export function declaredLength(resp: Pick<Response, 'status' | 'headers'>): number | undefined {
  if (resp.status === 206) {
    const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(resp.headers.get('content-range') ?? '');
    if (!m) return undefined;
    const n = Number(m[2]) - Number(m[1]) + 1;
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  }
  if (resp.status === 200) {
    const v = resp.headers.get('content-length') ?? '';
    return /^\d{1,15}$/.test(v) ? Number(v) : undefined;
  }
  return undefined;
}

/**
 * The whole body: up to the declared length if one arrives exactly, else until
 * the peer closes. Throws when it closed before the declared length: a lost
 * connection, never bytes a caller would hash and take for a tampered copy.
 * Past `max` bytes, or once `signal` aborts, it throws and the peer is cut off.
 */
export async function readBody(
  resp: Response, progress?: (bytes: number) => void, { max = MAX_READ_BYTES, signal }: { max?: number; signal?: AbortSignal } = {},
): Promise<Uint8Array> {
  if (!resp.body) return new Uint8Array(await resp.arrayBuffer());
  const want = declaredLength(resp);
  const reader = resp.body.getReader();
  const cut = () => { reader.cancel().catch(() => {}); };
  if (signal?.aborted) { cut(); throw new Error('the read was given up'); }
  if (want !== undefined && want > max) { cut(); throw new Error(`the peer declared ${want} bytes, over ${max}`); }
  signal?.addEventListener('abort', cut, { once: true });
  try { return await readAll(reader, want, max, progress, signal); } finally { signal?.removeEventListener('abort', cut); }
}

async function readAll(
  reader: ReadableStreamDefaultReader<Uint8Array>, want: number | undefined, max: number,
  progress?: (bytes: number) => void, signal?: AbortSignal,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.byteLength;
    if (got > max) { reader.cancel().catch(() => {}); throw new Error(`the peer sent over ${max} bytes`); }
    progress?.(value.byteLength);
    if (got === want) { reader.cancel().catch(() => {}); break; }
  }
  if (signal?.aborted) throw new Error('the read was given up');
  if (want !== undefined && got < want) throw new Error(`the connection closed after ${got} of ${want} bytes`);
  const out = new Uint8Array(got);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}
