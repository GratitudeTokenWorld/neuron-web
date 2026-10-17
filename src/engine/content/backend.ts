import { type Cid } from './cid.js';

/**
 * Where a node's blocks physically live. Deliberately tiny: content is immutable
 * and hash-keyed, so no versioning/ACLs/multipart. Async even in memory so callers
 * never branch on backend. Node-side adapters live in `src/storage`; an object
 * store is operator-configured, never a default (ARCHITECTURE.md §8.6).
 */
export interface BlockBackend {
  has(cid: Cid): Promise<boolean>;
  get(cid: Cid): Promise<Uint8Array | undefined>;
  /** Re-putting a held cid MUST be a no-op (callers rely on it for dedup); returns bytes added, 0 if held. */
  put(cid: Cid, bytes: Uint8Array): Promise<number>;
  /** Returns the bytes freed — 0 when not held. */
  delete(cid: Cid): Promise<number>;
  bytesUsed(): Promise<number>;
  list(): Promise<Cid[]>;
}

/** In-memory backend (the default). Copies each block so the caller's buffer can be released. */
export class MemoryBackend implements BlockBackend {
  private readonly blocks = new Map<Cid, Uint8Array>();
  private used = 0;

  async has(cid: Cid): Promise<boolean> {
    return this.blocks.has(cid);
  }

  async get(cid: Cid): Promise<Uint8Array | undefined> {
    return this.blocks.get(cid);
  }

  async put(cid: Cid, bytes: Uint8Array): Promise<number> {
    if (this.blocks.has(cid)) return 0; // content-addressed dedup
    this.blocks.set(cid, bytes.slice());
    this.used += bytes.length;
    return bytes.length;
  }

  async delete(cid: Cid): Promise<number> {
    const held = this.blocks.get(cid);
    if (!held) return 0;
    this.blocks.delete(cid);
    this.used -= held.length;
    return held.length;
  }

  async bytesUsed(): Promise<number> {
    return this.used;
  }

  async list(): Promise<Cid[]> {
    return [...this.blocks.keys()];
  }
}
