/**
 * The smoke HTTP handler each node serves: blocks to peers (smoke FS first —
 * small blocks + manifests — then OPFS large chunks, both with Range support
 * for spot-checks), blocks pushed by uploaders, and point-to-point read receipts.
 */

import { computeCID } from './cid';
import { OPFS_WRITE_THRESHOLD, parseByteRange } from './manifest';
import type { OpfsBlocks } from './opfs';
import { parseShelfQuestion, SHELF_BODY_MAX, type ShelfQuestion } from './shelf';
import { answerTimed } from './timed';
import { LINE_BODY_MAX } from '../storage/line-book';
import { BlockRefusedError, type LocalBlocks, type RecordFs } from './local-blocks';

/** Virtual HTTP port each SmokeStore node serves blocks on. */
export const SMOKE_BLOCK_PORT = 5891;

/**
 * Largest block an uploader pushes, and so the largest push accepted. 8 MB
 * chunks are pulled, never pushed. UNMEASURED: the "POST times out on larger
 * payloads" once recorded here was every push failing on its body type
 * (SCREENING.md §22); re-measure before raising it.
 */
export const MAX_PUSH_BYTES = 1 * 1024 * 1024;

/**
 * Who decides about pushed bytes (storage/cache-intake.ts). A push names no
 * owner and anyone may send one, so nothing is written unless `admit` says so.
 */
export interface BlockPushHandler {
  /** May `bytes` pushed for `cid` be stored here? Asked before anything is written. */
  admit(cid: string, bytes: number): boolean | Promise<boolean>;
  /** They were stored. */
  received(cid: string, bytes: number): void;
}

export interface BlockServerDeps {
  fs: Pick<RecordFs, 'exists' | 'read' | 'readdir' | 'write'>;
  opfs: OpfsBlocks;
  /** A server's disk: when it serves and takes pushes itself, `fs` and `opfs` hold no blocks. */
  blocks?: LocalBlocks;
  /** Answers a question about many blocks at once (shelf.ts); undefined = busy, or not for this asker. */
  shelf?: (q: ShelfQuestion) => Promise<Uint8Array | undefined>;
  /** The holder's side of the timed check (timed.ts): one step of it. */
  timed?: (step: string, body: string) => ReturnType<typeof answerTimed>;
  /** An owner asks which of its files are here (storage/line-book.ts); undefined = busy, or not for this asker. */
  line?: (raw: unknown) => Promise<Uint8Array | undefined>;
  /** Deleted, and only kept until the shelf it was signed on is over. */
  gone?: (cid: string) => boolean;
  /** Read at request time: the store's handlers are set after `start()`. */
  onReadReceipt: () => ((envelope: unknown) => unknown) | undefined;
  /** Which provider accounts run here, signed over the asker's nonce (storage/provider-proof.ts). */
  onProviderProof?: () => ((nonce: string) => Promise<unknown>) | undefined;
  /** None set: pushes are refused. */
  onBlockPush: () => BlockPushHandler | undefined;
  /** How a pushed block is written — serialised per path with the store's own writes (path-writes.ts). */
  write?: (path: string, data: Uint8Array) => Promise<void>;
}

/** The request body, or null once it passes `max` bytes — read no further than that. */
async function readBounded(req: Request, max: number): Promise<Uint8Array | null> {
  if (!req.body) {
    const all = new Uint8Array(await req.arrayBuffer());
    return all.byteLength > max ? null : all;
  }
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

export function createBlockHandler(deps: BlockServerDeps): (req: Request) => Promise<Response> {
  const { fs, opfs } = deps;
  return async (req: Request) => {
    const pathname = new URL(req.url).pathname;

    // Read receipts, delivered POINT TO POINT — never on a network-wide topic
    // (a message per read would be an O(N) firehose).
    // The one interested party is the provider that just served us. Nothing
    // is trusted here: consumers re-verify the reader's signature.
    if (pathname === '/receipt' && req.method === 'POST') {
      try {
        const body = await readBounded(req, 4096);
        if (!body) return new Response('Too Large', { status: 413 });
        const reply = deps.onReadReceipt()?.(JSON.parse(new TextDecoder().decode(body)));
        return new Response(reply === undefined ? 'OK' : JSON.stringify(reply));
      } catch {
        // Logged so a malformed receipt never looks like one that never arrived.
        console.warn('[SmokeStore] rejected a malformed read receipt');
        return new Response('Bad Request', { status: 400 });
      }
    }

    if (pathname.startsWith('/provider/') && req.method === 'GET') {
      const answer = await deps.onProviderProof?.()?.(pathname.slice('/provider/'.length)).catch(() => undefined);
      return answer === undefined ? new Response('Not Found', { status: 404 }) : new Response(JSON.stringify(answer));
    }

    if (pathname === '/shelf' && req.method === 'POST' && deps.shelf) {
      const body = await readBounded(req, SHELF_BODY_MAX).catch(() => null);
      const q = body && parseShelfQuestion(new TextDecoder().decode(body));
      if (!q) return new Response('Bad Request', { status: 400 });
      const answer = await deps.shelf(q).catch(() => undefined);
      return answer ? new Response(answer as Uint8Array<ArrayBuffer>, { headers: { 'Content-Length': String(answer.byteLength) } })
        : new Response('Busy', { status: 503 });
    }

    if (pathname.startsWith('/timed/') && req.method === 'POST' && deps.timed) {
      const body = await readBounded(req, SHELF_BODY_MAX).catch(() => null);
      if (!body) return new Response('Bad Request', { status: 400 });
      const answer = await deps.timed(pathname.slice('/timed/'.length), new TextDecoder().decode(body)).catch(() => ({ status: 500, body: undefined }));
      if (answer.body === undefined) return new Response('No', { status: answer.status });
      const out = typeof answer.body === 'string' ? new TextEncoder().encode(answer.body) : answer.body;
      return new Response(out as Uint8Array<ArrayBuffer>, { headers: { 'Content-Length': String(out.byteLength) } });
    }

    if (pathname === '/line' && req.method === 'POST' && deps.line) {
      const body = await readBounded(req, LINE_BODY_MAX).catch(() => null);
      let raw: unknown;
      try { raw = body && JSON.parse(new TextDecoder().decode(body)); } catch { raw = null; }
      if (!raw) return new Response('Bad Request', { status: 400 });
      const answer = await deps.line(raw).catch(() => undefined);
      return answer ? new Response(answer as Uint8Array<ArrayBuffer>, { headers: { 'Content-Length': String(answer.byteLength) } })
        : new Response('Busy', { status: 503 });
    }

    const cid = pathname.startsWith('/block/') ? pathname.slice('/block/'.length) : '';
    if (!cid) return new Response('Not Found', { status: 404 });

    // POST: a block pushed by the uploader. It names no owner: anyone holding a
    // CID's bytes can push them, so who they are held for comes only from the
    // owner's signed request (storage/cache-intake.ts). Size-capped, and stored
    // only if the handler admits it — written unconditionally, any peer could
    // fill the disk with blocks nothing ever removes.
    if (req.method === 'POST') {
      try {
        const onPush = deps.onBlockPush();
        if (!onPush) return new Response('Not accepting pushes', { status: 403 });
        const declared = Number(req.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > MAX_PUSH_BYTES) return new Response('Too Large', { status: 413 });
        if (deps.blocks?.intake) {
          // Counted as it arrives against the space offered; admitted once shown to be the block, then written.
          const whole = req.body ? undefined : new Uint8Array(await req.arrayBuffer());
          const body = req.body ?? (async function* () { yield whole!; })();
          const size = await deps.blocks.intake(cid, body, MAX_PUSH_BYTES, (bytes) => onPush.admit(cid, bytes));
          onPush.received(cid, size);
          return new Response('OK', { status: 200 });
        }
        const data = await readBounded(req, MAX_PUSH_BYTES);
        if (!data) return new Response('Too Large', { status: 413 });
        const computedCid = await computeCID(data);
        if (computedCid !== cid) {
          console.warn(`[SmokeStore] push-receive: CID mismatch for ${cid.slice(0, 20)}… (got ${computedCid.slice(0, 20)}…)`);
          return new Response('CID mismatch', { status: 400 });
        }
        if (!(await onPush.admit(cid, data.byteLength))) {
          console.log(`[SmokeStore] push-receive: ${cid.slice(0, 20)}… refused — not taken in here`);
          return new Response('Not accepted', { status: 403 });
        }
        if (data.byteLength >= OPFS_WRITE_THRESHOLD) {
          await opfs.write(cid, data);
        } else {
          await (deps.write ?? ((p, d) => fs.write(p, d)))(`/blocks/${cid}`, data);
        }
        console.log(`[SmokeStore] push-receive: stored ${(data.byteLength / 1_048_576).toFixed(2)} MB for ${cid.slice(0, 20)}…`);
        onPush.received(cid, data.byteLength);
        return new Response('OK', { status: 200 });
      } catch (e) {
        console.warn(`[SmokeStore] push-receive error for ${cid.slice(0, 20)}…:`, e instanceof Error ? e.message : String(e));
        if (e instanceof BlockRefusedError) return new Response(e.message, { status: e.status });
        return new Response('Internal Error', { status: 500 });
      }
    }

    if (deps.gone?.(cid)) return new Response('Not Found', { status: 404 });
    if (deps.blocks?.serve) return deps.blocks.serve(req);

    try {
      // smoke FS (small blocks / manifests)
      if (await fs.exists(`/blocks/${cid}`)) {
        const data = await fs.read(`/blocks/${cid}`);
        const range = parseByteRange(req.headers.get('range'), data.byteLength);
        if (range.kind === 'unsatisfiable') {
          return new Response('Range Not Satisfiable', { status: 416,
            headers: { 'Content-Range': `bytes */${data.byteLength}` } });
        }
        if (range.kind === 'range') {
          const { start, end } = range;
          const slice = data.slice(start, end + 1);
          return new Response(
            slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) as ArrayBuffer,
            { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${data.byteLength}` } },
          );
        }
        // The length is said, or a body cut short would pass for the whole block, and an honest holder for a liar.
        return new Response(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
          { headers: { 'Content-Length': String(data.byteLength) } });
      }

      // OPFS (large chunks)
      const opfsFile = await opfs.read(cid);
      if (opfsFile) {
        const range = parseByteRange(req.headers.get('range'), opfsFile.size);
        if (range.kind === 'unsatisfiable') {
          return new Response('Range Not Satisfiable', { status: 416,
            headers: { 'Content-Range': `bytes */${opfsFile.size}` } });
        }
        if (range.kind === 'range') {
          const { start, end } = range;
          return new Response(opfsFile.slice(start, end + 1).stream(),
            { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${opfsFile.size}` } });
        }
        return new Response(opfsFile.stream(),
          { headers: { 'Content-Length': String(opfsFile.size) } });
      }

      if (!opfs.available) return new Response('Unavailable', { status: 503 });
      const blockCount = (await fs.readdir('/blocks').catch(() => [])).length;
      console.warn(`[SmokeStore] serve 404: ${cid.slice(0, 20)}… not in smoke FS or OPFS (smoke FS has ${blockCount} block(s))`);
      return new Response('Not Found', { status: 404 });
    } catch (e) {
      // Not 404: "not found" costs a holder its place at once, and this is only a read that failed.
      console.warn(`[SmokeStore] serve error for ${cid.slice(0, 20)}…:`, e instanceof Error ? e.message : String(e));
      return new Response('Unavailable', { status: 503 });
    }
  };
}
