/**
 * Where a node keeps block bytes, and the records SmokeStore files beside them. The browser's are the defaults
 * (browser-blocks.ts: smoke FS + OPFS, IndexedDB); a server injects its disk (storage-node/block-store-served.ts).
 * No DOM or Node types here: both sides import it.
 */

export interface LocalBlocks {
  open(): Promise<void>;
  has(cid: string): Promise<boolean>;
  /** Its size in bytes, undefined when not held. Throws when it cannot be asked now. */
  size(cid: string): Promise<number | undefined>;
  /** Bytes [start, end) of the block, the whole block when left out; null when not held. Throws when it cannot be asked now. */
  read(cid: string, start?: number, end?: number): Promise<Uint8Array | null>;
  /**
   * `place`: which of the browser's two stores (a server has one); left out, by size. `own`: an upload of this node's,
   * on a server kept until deleted, never evicted to make room for a push.
   */
  write(cid: string, data: Uint8Array, place?: 'small' | 'large', own?: boolean): Promise<void>;
  delete(cid: string): Promise<void>;
  clear(): Promise<void>;
  bytesUsed(): Promise<number>;

  // A server's only (the browser's handler reads its stores itself):
  /** GET or HEAD `/block/<cid>`: only the range asked is read; anything that fails to ask is 503, never 404. */
  serve?(req: Request): Promise<Response>;
  /**
   * A pushed block, counted while it arrives; `admit` is asked once its bytes are shown to be the block, before
   * anything is written. Resolves with the block's size; throws {@link BlockRefusedError}.
   */
  intake?(cid: string, body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, maxBytes: number,
    admit: (bytes: number) => boolean | Promise<boolean>): Promise<number>;
  /** `file` is held whole; resolves with the CIDs not held, empty when its lease is recorded. */
  lease?(file: string, cids: readonly string[]): Promise<string[]>;
  /** Every lease lapsed: its blocks stay, as spares. */
  lapseAll?(): Promise<void>;
  /** The same for one file: its blocks go for the next one that needs the room. */
  lapse?(file: string): Promise<void>;
  /** A file held whole here counts this block. */
  counted?(cid: string): boolean;
  /** Files whose custody was lost here (a block evicted or gone); set by the store. */
  onCustodyLost?: (files: string[]) => void;
  /** Every block gone without the store deleting it (evicted, spares too, or lost from the disk); set by the store. */
  onBlocksGone?: (cids: string[]) => void;
}

/** The calls SmokeStore makes on its record files (`/cached/…`, `/cached-meta/…`, …). */
export interface RecordFs {
  mkdir(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, data: Uint8Array): Promise<void>;
  delete(path: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
  dispose(): void;
}

/** A push refused, with the HTTP status the block handler answers. */
export class BlockRefusedError extends Error {
  override readonly name = 'BlockRefusedError';
  constructor(readonly status: number, message: string) { super(message); }
}
