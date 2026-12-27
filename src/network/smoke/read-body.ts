/**
 * Reading a smoke HTTP response body. smoke ends a body only when the peer
 * closes the data channel, which Chromium reports ~200 ms after the last byte
 * (MEASURED, research/2026-12-26/storage-node-browser-proof.md), so a read
 * stops once the length the peer declared has arrived.
 */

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
 * the peer closes (as before), so a missing or lying length only costs the wait.
 */
export async function readBody(resp: Response, progress?: (bytes: number) => void): Promise<Uint8Array> {
  if (!resp.body) return new Uint8Array(await resp.arrayBuffer());
  const want = declaredLength(resp);
  const reader = resp.body.getReader();
  const parts: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.byteLength;
    progress?.(value.byteLength);
    if (got === want) { reader.cancel().catch(() => {}); break; }
  }
  const out = new Uint8Array(got);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}
