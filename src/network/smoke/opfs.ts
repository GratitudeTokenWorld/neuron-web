/** Large blocks in the Origin Private File System. Every method is a no-op/miss when OPFS is unavailable. */

export class OpfsBlocks {
  /** False: what is stored here cannot be looked up now, so "not here" would be a guess. */
  get available(): boolean { return this.dir !== null; }

  /** Null if OPFS unavailable. */
  private dir: FileSystemDirectoryHandle | null = null;

  async open(): Promise<void> {
    try {
      const root = await navigator.storage.getDirectory();
      this.dir = await root.getDirectoryHandle('neuronchain-large-blocks', { create: true });
      console.log('[SmokeStore] OPFS available — large files will use streaming path');
    } catch {
      console.warn('[SmokeStore] OPFS unavailable — large files will fall back to IDB (may fail for very large content)');
    }
  }

  async write(cid: string, data: Uint8Array): Promise<void> {
    if (!this.dir) return;
    try {
      const fh = await this.dir.getFileHandle(cid, { create: true });
      const writable = await fh.createWritable();
      await writable.write(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
      await writable.close();
    } catch (err) {
      console.error(`[SmokeStore] OPFS write failed for ${cid.slice(0, 16)}…`, err);
      throw err;
    }
  }

  /** Null when it is not here; any other failure throws, or an honest holder would say it lost a file it has. */
  async read(cid: string): Promise<File | null> {
    if (!this.dir) return null;
    try {
      const fh = await this.dir.getFileHandle(cid);
      return await fh.getFile();
    } catch (e) {
      if ((e as { name?: unknown } | null)?.name === 'NotFoundError') return null;
      throw e;
    }
  }

  async exists(cid: string): Promise<boolean> {
    if (!this.dir) return false;
    try { await this.dir.getFileHandle(cid); return true; } catch { return false; }
  }

  async delete(cid: string): Promise<void> {
    if (!this.dir) return;
    try { await this.dir.removeEntry(cid); } catch { /* already gone */ }
  }

  async clear(): Promise<void> {
    if (!this.dir) return;
    try {
      for await (const [name] of (this.dir as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
        await this.dir.removeEntry(name).catch(() => {});
      }
    } catch { /* OPFS may be empty */ }
  }

  async totalBytes(): Promise<number> {
    if (!this.dir) return 0;
    let total = 0;
    try {
      for await (const [, handle] of (this.dir as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
        if (handle.kind === 'file') {
          const file = await (handle as FileSystemFileHandle).getFile();
          total += file.size;
        }
      }
    } catch { /* skip */ }
    return total;
  }
}
