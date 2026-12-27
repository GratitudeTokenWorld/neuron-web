import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import type { BlockBackend } from '../engine/content/backend.js';
import type { Cid } from '../engine/content/cid.js';

/** ENOTDIR: a file where a folder was; Windows says ENOENT for it. Whether the root itself is gone is `present`'s to say. */
const isAbsent = (e: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
const isMiss = (e: unknown): boolean => isAbsent(e) || ['EIO', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '');

/**
 * Filesystem block backend — the zero-dependency default and bottom layer of the
 * storage tier (ARCHITECTURE.md §8.6). Outside `src/engine` because it imports
 * `node:fs`; policy (chunk cap, quota, dedup) stays in `ContentStore`. Layout
 * `<root>/<first 2 hex>/<cid>` keeps directories small for SD-card class nodes.
 */
export class FileSystemBackend implements BlockBackend {
  /** Cached total; -1 until the first scan (see {@link bytesUsed}). */
  private used = -1;
  /** The root's device and inode once {@link pinRoot} ran; then a put never re-creates it. */
  private rootId?: string;

  constructor(private readonly root: string) {}

  private pathFor(cid: Cid): string {
    // Guard so a malformed cid can never escape the root.
    if (!/^[0-9a-f]{4,}$/i.test(cid)) throw new Error(`invalid cid: ${cid}`);
    return join(this.root, cid.slice(0, 2), cid);
  }

  async has(cid: Cid): Promise<boolean> {
    const path = this.pathFor(cid); // outside the catch: see get()
    try {
      await fs.access(path);
      return true;
    } catch {
      return false;
    }
  }

  async get(cid: Cid): Promise<Uint8Array | undefined> {
    // Path OUTSIDE the try: a path-escape attempt must throw, not read as a miss.
    const path = this.pathFor(cid);
    try {
      return new Uint8Array(await fs.readFile(path));
    } catch (e) {
      if (isMiss(e)) return undefined; // absent or damaged
      throw e; // too many open files, no permission: says nothing about the block
    }
  }

  async sizeOf(cid: Cid): Promise<number | undefined> {
    const path = this.pathFor(cid);
    try { return (await fs.stat(path)).size; } catch (e) {
      if (isAbsent(e)) return undefined;
      throw e;
    }
  }

  /** Bytes [start, end) of a block, clipped to it; only those are read. NOT checked against the hash: the reader checks what it asked for. */
  async getRange(cid: Cid, start: number, end: number): Promise<Uint8Array | undefined> {
    const path = this.pathFor(cid);
    let fh: FileHandle;
    try { fh = await fs.open(path, 'r'); } catch (e) {
      if (isMiss(e)) return undefined;
      throw e;
    }
    try {
      const size = (await fh.stat()).size;
      const from = Math.max(0, Math.min(size, start)), to = Math.max(from, Math.min(size, end));
      const out = new Uint8Array(to - from);
      let got = 0;
      while (got < out.length) {
        const { bytesRead } = await fh.read(out, got, out.length - got, from + got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      return got === out.length ? out : out.subarray(0, got);
    } finally {
      await fh.close();
    }
  }

  /**
   * Makes the root if missing and remembers which directory it is. After this a root gone or replaced (a disk pulled,
   * or unmounted under its mountpoint) is not {@link present}, and a put fails instead of writing to the disk beneath.
   */
  async pinRoot(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true });
    this.rootId = await this.idOfRoot();
  }

  /** Whether the pinned root is still the directory it was; true when never pinned. */
  async present(): Promise<boolean> {
    return this.rootId === undefined || (await this.idOfRoot()) === this.rootId;
  }

  private async idOfRoot(): Promise<string | undefined> {
    try {
      const s = await fs.stat(this.root, { bigint: true });
      return s.isDirectory() ? `${s.dev}:${s.ino}` : undefined;
    } catch (e) {
      if (isAbsent(e)) return undefined;
      throw e;
    }
  }

  /** Temp file + atomic rename: a crash mid-write never leaves a truncated block. */
  async put(cid: Cid, bytes: Uint8Array): Promise<number> {
    if (await this.has(cid)) return 0; // content-addressed dedup
    const path = this.pathFor(cid);
    if (this.rootId === undefined) await fs.mkdir(join(this.root, cid.slice(0, 2)), { recursive: true });
    else {
      if (!(await this.present())) throw new Error('the store\'s root is gone or not the one it was: is its disk mounted?');
      // Not recursive: a root gone since the check is an error, never re-created.
      await fs.mkdir(join(this.root, cid.slice(0, 2))).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e; });
    }
    const tmp = `${path}.tmp`;
    await fs.writeFile(tmp, bytes);
    await fs.rename(tmp, path);
    if (this.used >= 0) this.used += bytes.length;
    return bytes.length;
  }

  async delete(cid: Cid): Promise<number> {
    const path = this.pathFor(cid); // outside the catch: see get()
    try {
      const { size } = await fs.stat(path);
      await fs.unlink(path);
      if (this.used >= 0) this.used -= size;
      return size;
    } catch (e) {
      // 0 means "not held": a file the disk refused to remove is still there.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw e;
    }
  }

  /** Scanned once on first call, then tracked incrementally by put/delete. */
  async bytesUsed(): Promise<number> {
    if (this.used >= 0) return this.used;
    let total = 0;
    for (const { path } of await this.entries()) {
      try {
        total += (await fs.stat(path)).size;
      } catch { /* vanished mid-scan — ignore */ }
    }
    this.used = total;
    return total;
  }

  /**
   * Deletes the temp files of writes a crash interrupted: only `<shard>/<cid>.tmp` as {@link put} names them, never
   * another file. At start only, before any put: a put under way has one too. Resolves with how many went.
   */
  async removeLeftovers(): Promise<number> {
    let removed = 0;
    let shards: string[];
    try { shards = await fs.readdir(this.root); } catch { return 0; }
    for (const shard of shards) {
      if (!/^[0-9a-f]{2}$/i.test(shard)) continue;
      let names: string[];
      try { names = await fs.readdir(join(this.root, shard)); } catch { continue; }
      for (const name of names) {
        if (!/^[0-9a-f]{4,}\.tmp$/i.test(name) || name.slice(0, 2) !== shard) continue;
        try { await fs.unlink(join(this.root, shard, name)); removed++; } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
      }
    }
    return removed;
  }

  async list(): Promise<Cid[]> {
    return (await this.entries()).map((e) => e.cid);
  }

  /** Walk the two-level layout, skipping temp files and anything unexpected. */
  private async entries(): Promise<{ cid: Cid; path: string }[]> {
    const out: { cid: Cid; path: string }[] = [];
    let shards: string[];
    try {
      shards = await fs.readdir(this.root);
    } catch {
      return out; // root not created yet — an empty store, not an error
    }
    for (const shard of shards) {
      if (shard.length !== 2) continue;
      let names: string[];
      try {
        names = await fs.readdir(join(this.root, shard));
      } catch {
        continue;
      }
      for (const name of names) {
        if (name.endsWith('.tmp')) continue; // interrupted write
        out.push({ cid: name, path: join(this.root, shard, name) });
      }
    }
    return out;
  }
}
