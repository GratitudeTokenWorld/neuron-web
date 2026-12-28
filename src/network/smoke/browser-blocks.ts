import type { FileSystem } from '@sinclair/smoke';
import { OPFS_WRITE_THRESHOLD } from './manifest';
import type { OpfsBlocks } from './opfs';
import type { LocalBlocks } from './local-blocks';

/**
 * The browser's blocks: under 4 MB in the smoke FS (`/blocks/<cid>`, IndexedDB), larger in OPFS. Read through
 * getters, as SmokeStore opens both in `start()`.
 */
export class BrowserBlocks implements LocalBlocks {
  constructor(private readonly src: {
    fs(): FileSystem.FileSystem;
    opfs(): OpfsBlocks;
    /** The store's serialised smoke-FS write (path-writes.ts). */
    write(path: string, data: Uint8Array): Promise<void>;
  }) {}

  open(): Promise<void> { return this.src.opfs().open(); }

  async has(cid: string): Promise<boolean> {
    return await this.src.fs().exists(`/blocks/${cid}`) || await this.src.opfs().exists(cid);
  }

  async read(cid: string, start?: number, end?: number): Promise<Uint8Array | null> {
    const fs = this.src.fs();
    if (await fs.exists(`/blocks/${cid}`)) {
      if (start === undefined && end === undefined) return fs.read(`/blocks/${cid}`);
      return new Uint8Array(await new Response(fs.readable(`/blocks/${cid}`, start, end)).arrayBuffer());   // only the range is read
    }
    const file = await this.src.opfs().read(cid);
    if (!file) return null;
    return new Uint8Array(await (start === undefined && end === undefined ? file : file.slice(start ?? 0, end)).arrayBuffer());
  }

  async size(cid: string): Promise<number | undefined> {
    const fs = this.src.fs(), opfs = this.src.opfs();
    if (await fs.exists(`/blocks/${cid}`)) {
      const s = await fs.stat(`/blocks/${cid}`);
      return s.type === 'file' ? s.size : undefined;
    }
    const file = await opfs.read(cid);
    if (!file && !opfs.available) throw new Error('large blocks cannot be looked up now');
    return file?.size;
  }

  write(cid: string, data: Uint8Array, place?: 'small' | 'large'): Promise<void> {
    const large = place ? place === 'large' : data.byteLength >= OPFS_WRITE_THRESHOLD;
    return large ? this.src.opfs().write(cid, data) : this.src.write(`/blocks/${cid}`, data);
  }

  async delete(cid: string): Promise<void> {
    await this.src.opfs().delete(cid);
    try { await this.src.fs().delete(`/blocks/${cid}`); } catch { /* already gone */ }
  }

  async clear(): Promise<void> {
    const fs = this.src.fs();
    try {
      for (const name of await fs.readdir('/blocks')) await fs.delete(`/blocks/${name}`).catch(() => {});
    } catch { /* dir may not exist */ }
    await this.src.opfs().clear();
  }

  /** Walks every block: IndexedDB and OPFS keep no count. */
  async bytesUsed(): Promise<number> {
    const fs = this.src.fs();
    let total = 0;
    try {
      for (const name of await fs.readdir('/blocks')) {
        try {
          const s = await fs.stat(`/blocks/${name}`);
          if (s.type === 'file') total += s.size;
        } catch { /* skip */ }
      }
    } catch { /* skip */ }
    return total + await this.src.opfs().totalBytes();
  }
}
