/**
 * The smoke HTTP handler each node serves: blocks to peers (smoke FS first —
 * small blocks + manifests — then OPFS large chunks, both with Range support
 * for spot-checks), blocks pushed by uploaders, point-to-point read receipts,
 * and point-to-point storage messages (cache/delete/replace requests, custody
 * receipts — DECISIONS.md D8).
 */

import type { FileSystem } from '@sinclair/smoke';
import { computeCID } from './cid';
import { OPFS_WRITE_THRESHOLD, parseByteRange } from './manifest';
import type { OpfsBlocks } from './opfs';

/** Virtual HTTP port each SmokeStore node serves blocks on. */
export const SMOKE_BLOCK_PORT = 5891;

/**
 * Largest block an uploader pushes, and so the largest push accepted.
 * MEASURED (as recorded in handoff.ts): smoke HTTP POST times out on larger
 * payloads (~4 s internal limit), so 8 MB chunks are pulled, never pushed.
 */
export const MAX_PUSH_BYTES = 1 * 1024 * 1024;

/**
 * Largest storage message accepted (/storage-msg). DERIVED: a cache request is
 * at most MAX_REQUEST_CIDS CIDs plus the owner's open block (a few KiB of
 * attestations) and its fallback addresses; 64 KiB leaves room and bounds what
 * a stranger can make this node parse.
 */
export const MAX_STORAGE_MSG_BYTES = 64 * 1024;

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
  fs: FileSystem.FileSystem;
  opfs: OpfsBlocks;
  /** Read at request time: the store's handlers are set after `start()`. */
  onReadReceipt: () => ((envelope: unknown) => unknown) | undefined;
  /** None set: pushes are refused. */
  onBlockPush: () => BlockPushHandler | undefined;
  /** A storage message `{ kind, msg }` (StorageManager verifies it); none set: refused. */
  onStorageMessage?: () => ((kind: string, msg: unknown) => void) | undefined;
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
        const body = await req.text();
        if (body.length > 4096) return new Response('Too Large', { status: 413 });
        const reply = deps.onReadReceipt()?.(JSON.parse(body));
        return new Response(reply === undefined ? 'OK' : JSON.stringify(reply));
      } catch {
        // Logged so a malformed receipt never looks like one that never arrived.
        console.warn('[SmokeStore] rejected a malformed read receipt');
        return new Response('Bad Request', { status: 400 });
      }
    }

    // Storage messages, delivered to the parties they name instead of a
    // network-wide topic (DECISIONS.md D8). Size-capped and parsed only;
    // nothing is trusted here — the handler checks every signature. Answered
    // at once: the work (a pull that may take minutes) runs after the reply.
    if (pathname === '/storage-msg' && req.method === 'POST') {
      const handle = deps.onStorageMessage?.();
      if (!handle) return new Response('Not accepting storage messages', { status: 403 });
      const declared = Number(req.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_STORAGE_MSG_BYTES) return new Response('Too Large', { status: 413 });
      const bytes = await readBounded(req, MAX_STORAGE_MSG_BYTES).catch(() => null);
      if (!bytes) return new Response('Too Large', { status: 413 });
      let body: { kind?: unknown; msg?: unknown };
      try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { return new Response('Bad Request', { status: 400 }); }
      if (typeof body?.kind !== 'string' || !body.msg || typeof body.msg !== 'object') return new Response('Bad Request', { status: 400 });
      handle(body.kind, body.msg);
      return new Response('Accepted', { status: 202 });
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
          await fs.write(`/blocks/${cid}`, data);
        }
        console.log(`[SmokeStore] push-receive: stored ${(data.byteLength / 1_048_576).toFixed(2)} MB for ${cid.slice(0, 20)}…`);
        onPush.received(cid, data.byteLength);
        return new Response('OK', { status: 200 });
      } catch (e) {
        console.warn(`[SmokeStore] push-receive error for ${cid.slice(0, 20)}…:`, e instanceof Error ? e.message : String(e));
        return new Response('Internal Error', { status: 500 });
      }
    }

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
        return new Response(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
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

      const blockCount = (await fs.readdir('/blocks').catch(() => [])).length;
      console.warn(`[SmokeStore] serve 404: ${cid.slice(0, 20)}… not in smoke FS or OPFS (smoke FS has ${blockCount} block(s))`);
      return new Response('Not Found', { status: 404 });
    } catch (e) {
      console.warn(`[SmokeStore] serve error for ${cid.slice(0, 20)}…:`, e instanceof Error ? e.message : String(e));
      return new Response('Not Found', { status: 404 });
    }
  };
}
