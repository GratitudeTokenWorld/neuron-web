import type { BlockBackend } from '../engine/content/backend.js';
import { computeCID } from '../network/smoke/cid.js';
import { hexOfBlockName, blockNameOfHex } from '../storage/block-name.js';

/**
 * What smoke's block handler (network/smoke/block-server.ts) needs from a server's disk, served by the Node backends
 * in src/storage: blocks by their app name (CIDv1), size, range reads, the backend's own byte count. Wired to smoke by block-store-served.ts.
 *
 * "Not held" is said only by `undefined`; anything that throws means the block could not be asked for now, which the
 * handler answers with 503: an outage read as "not found" starts repairs and recounts copies that are fine.
 */
export interface RangedBackend extends BlockBackend {
  sizeOf(cid: string): Promise<number | undefined>;
  getRange(cid: string, start: number, end: number): Promise<Uint8Array | undefined>;
  /** False while the disk behind it is gone (fs-backend.ts pinRoot); left out, always there. */
  present?(): Promise<boolean>;
  /** A backend whose listing is second-hand (an account): hold `cid` at `size` as the index says (tiered-backend.ts). */
  vouch?(cid: string, size: number): Promise<void>;
}

export class StoreUnavailableError extends Error {
  override readonly name = 'StoreUnavailableError';
}

/** The backend's key, or undefined for a name no block here can have. */
function keyOf(name: string): string | undefined {
  try { return hexOfBlockName(name); } catch { return undefined; }
}

export class BlockStore {
  private held = false;
  /** Another reason to pause, asked at every write (the account's spending limit, which ends with its period). */
  pausedBy?: () => boolean;

  constructor(readonly backend: RangedBackend) {}

  /** What is held is still served; nothing new is taken in. Set by the operator's side (the disk watch), or `pausedBy`. */
  get paused(): boolean { return this.held || (this.pausedBy?.() ?? false); }
  set paused(v: boolean) { this.held = v; }

  async size(name: string): Promise<number | undefined> {
    const key = keyOf(name);
    return key === undefined ? undefined : this.backend.sizeOf(key);
  }

  /** Bytes [start, end) of the block; only those are read. */
  async read(name: string, start: number, end: number): Promise<Uint8Array | undefined> {
    const key = keyOf(name);
    return key === undefined ? undefined : this.backend.getRange(key, start, end);
  }

  /** Bytes added, 0 when already held. Refuses bytes that are not the named block. */
  async write(name: string, bytes: Uint8Array): Promise<number> {
    if (this.paused) throw new StoreUnavailableError('paused: taking in nothing new');
    const key = keyOf(name);
    if (key === undefined || (await computeCID(bytes)) !== name) throw new Error(`the bytes given are not block ${name.slice(0, 20)}…`);
    return this.backend.put(key, bytes);
  }

  async delete(name: string): Promise<number> {
    const key = keyOf(name);
    return key === undefined ? 0 : this.backend.delete(key);
  }

  /** False while the backend's disk is gone: a block missing then is an outage, not a loss. */
  async present(): Promise<boolean> { return (await this.backend.present?.()) ?? true; }

  /**
   * The index says the store holds `name` at `size`, but its listing does not: true when the backend's listing is
   * second-hand and the block is now held as indexed; false when the listing is the store's own word (a local disk).
   */
  async vouch(name: string, size: number): Promise<boolean> {
    const key = keyOf(name);
    if (key === undefined || !this.backend.vouch) return false;
    await this.backend.vouch(key, size);
    return true;
  }

  /** The backend's own running count: no walk over the blocks. */
  bytesUsed(): Promise<number> { return this.backend.bytesUsed(); }

  /** App names of every block held. Keys that are not a block's hash (another tool's objects) are left out. */
  async names(): Promise<string[]> {
    const out: string[] = [];
    for (const key of await this.backend.list()) {
      try { out.push(blockNameOfHex(key)); } catch { /* not a block */ }
    }
    return out;
  }
}

/**
 * `Range: bytes=a-b` read exactly as smoke/manifest.ts `parseByteRange` reads it; any other form is the whole block.
 * Not imported: that file does not pass this config's indexed-access check.
 */
function rangeOf(header: string | null, size: number): [number, number] | 'unsatisfiable' | null {
  const m = header?.match(/^bytes=(\d+)-(\d+)$/);
  if (!m) return null;
  const start = parseInt(m[1]!, 10), end = Math.min(parseInt(m[2]!, 10), size - 1);
  return start >= size || start > end ? 'unsatisfiable' : [start, end + 1];
}

export interface ServeCounts { bytesServed: number; unavailable: number }

/** What {@link serveBlock} reads: a BlockStore, or a server's blocks in front of one (block-store-served.ts). */
export interface SizedReader {
  size(name: string): Promise<number | undefined>;
  read(name: string, start: number, end: number): Promise<Uint8Array | null | undefined>;
}

/** GET or HEAD `/block/<cid>`, with a Range header as block-server.ts reads it. Any failure to ask is 503, never 404. */
export async function serveBlock(store: SizedReader, req: Request, counts?: ServeCounts): Promise<Response> {
  const pathname = new URL(req.url).pathname;
  const name = pathname.startsWith('/block/') ? pathname.slice('/block/'.length) : '';
  if (!name || (req.method !== 'GET' && req.method !== 'HEAD')) return new Response('Not Found', { status: 404 });
  try {
    const size = await store.size(name);
    if (size === undefined) return new Response('Not Found', { status: 404 });
    const range = rangeOf(req.headers.get('range'), size);
    if (range === 'unsatisfiable') {
      return new Response('Range Not Satisfiable', { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }
    const [start, end] = range ?? [0, size];
    const headers: Record<string, string> = { 'Content-Length': String(end - start) };
    if (range) headers['Content-Range'] = `bytes ${start}-${end - 1}/${size}`;
    const status = range ? 206 : 200;
    if (req.method === 'HEAD') return new Response(null, { status, headers });
    const bytes = await store.read(name, start, end);
    // Gone between the two calls (evicted or deleted): that is a real miss.
    if (bytes == null) return new Response('Not Found', { status: 404 });
    if (bytes.length !== end - start) throw new StoreUnavailableError('short read');
    if (counts) counts.bytesServed += bytes.length;
    return new Response(bytes.slice().buffer as ArrayBuffer, { status, headers });
  } catch (e) {
    if (counts) counts.unavailable++;
    console.warn(`[BlockStore] ${name.slice(0, 20)}… could not be read now: ${e instanceof Error ? e.message : String(e)}`);
    return new Response('Unavailable', { status: 503, headers: { 'Retry-After': '30' } });
  }
}
