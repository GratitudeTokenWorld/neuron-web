/**
 * The smoke HTTP handler each node serves: blocks to peers (smoke FS first —
 * small blocks + manifests — then OPFS large chunks, both with Range support
 * for spot-checks), blocks pushed by uploaders, and point-to-point read receipts.
 */

import type { FileSystem } from '@sinclair/smoke';
import { computeCID } from './cid';
import { OPFS_WRITE_THRESHOLD, parseByteRange } from './manifest';
import type { OpfsBlocks } from './opfs';

/** Virtual HTTP port each SmokeStore node serves blocks on. */
export const SMOKE_BLOCK_PORT = 5891;

export interface BlockServerDeps {
  fs: FileSystem.FileSystem;
  opfs: OpfsBlocks;
  /** Read at request time: the store's handlers are set after `start()`. */
  onReadReceipt: () => ((envelope: unknown) => unknown) | undefined;
  onBlockPush: () => ((cid: string, uploaderPub: string | undefined) => void) | undefined;
}

export function createBlockHandler(deps: BlockServerDeps): (req: Request) => Promise<Response> {
  const { fs, opfs } = deps;
  return async (req: Request) => {
    const pathname = new URL(req.url).pathname;

    // Read receipts, delivered POINT TO POINT — never on the network-wide
    // `storage/receipts` topic (a message per read would be an O(N) firehose).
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

    const cid = pathname.startsWith('/block/') ? pathname.slice('/block/'.length) : '';
    if (!cid) return new Response('Not Found', { status: 404 });

    // POST: a block pushed by the uploader.
    if (req.method === 'POST') {
      try {
        const uploaderPub = new URL(req.url).searchParams.get('uploaderPub') ?? undefined;
        const data = new Uint8Array(await req.arrayBuffer());
        const computedCid = await computeCID(data);
        if (computedCid !== cid) {
          console.warn(`[SmokeStore] push-receive: CID mismatch for ${cid.slice(0, 20)}… (got ${computedCid.slice(0, 20)}…)`);
          return new Response('CID mismatch', { status: 400 });
        }
        if (data.byteLength >= OPFS_WRITE_THRESHOLD) {
          await opfs.write(cid, data);
        } else {
          await fs.write(`/blocks/${cid}`, data);
        }
        console.log(`[SmokeStore] push-receive: stored ${(data.byteLength / 1_048_576).toFixed(2)} MB for ${cid.slice(0, 20)}…`);
        deps.onBlockPush()?.(cid, uploaderPub);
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
