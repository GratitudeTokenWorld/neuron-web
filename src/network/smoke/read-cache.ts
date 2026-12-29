/**
 * What this device keeps of files it only opened, so opening them again needs no download. Nobody counts on these bytes: at most
 * {@link READS_MAX}, the longest unused first to go, and none for longer than {@link READS_KEPT_MS}. In the browser only: a server's disk has its own order
 * (storage-node/space.ts).
 *
 * A block is noted before it is written, so a crash between the two leaves a note without bytes and never bytes without a note. A block that is held for
 * somebody, or is this device's own, has no note: whoever takes it over calls `forget` first, which waits for a removal under way.
 */

/** ASSUMED: some hundred photos or a few long videos; browsers give a site gigabytes. */
export const READS_MAX = 512 * 1024 ** 2;
export const READS_KEPT_MS = 30 * 24 * 3_600_000;
const NOTED_AGAIN_MS = 24 * 3_600_000;

export interface ReadCacheDeps {
  notes: { list(dir: 'reads'): Promise<string[]>; read(dir: 'reads', cid: string): Promise<Uint8Array | undefined>; write(dir: 'reads', cid: string, d: Uint8Array): Promise<void>; drop(dir: 'reads', cid: string): Promise<void> };
  /** Held for somebody, or this device's own: not this cache's to delete. */
  needed: (cid: string) => Promise<boolean>;
  remove: (cid: string) => Promise<void>;
}

export class ReadCache {
  /** Longest unused first. */
  private blocks?: Map<string, { at: number; bytes: number }>;
  private total = 0;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly deps: ReadCacheDeps, private readonly max = READS_MAX) {}

  private alone<T>(job: (blocks: Map<string, { at: number; bytes: number }>) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => job(await this.known()));
    this.queue = run.catch(() => {});
    return run;
  }

  private async known(): Promise<Map<string, { at: number; bytes: number }>> {
    if (this.blocks) return this.blocks;
    const found: Array<[string, { at: number; bytes: number }]> = [];
    for (const cid of await this.deps.notes.list('reads')) {
      let n = { at: 0, bytes: 0 };   // a note that cannot be read: first to go
      try { const v = JSON.parse(new TextDecoder().decode(await this.deps.notes.read('reads', cid))) as typeof n; if (Number.isFinite(v.at) && v.bytes >= 0) n = { at: v.at, bytes: v.bytes }; } catch { /* as above */ }
      found.push([cid, n]);
    }
    this.blocks = new Map(found.sort(([, a], [, b]) => a.at - b.at));
    this.total = found.reduce((s, [, n]) => s + n.bytes, 0);
    return this.blocks;
  }

  /** Before a block just read is written. False: it is larger than the whole cache. */
  keep(cid: string, bytes: number, now = Date.now()): Promise<boolean> {
    return this.alone(async (blocks) => {
      if (bytes > this.max) return false;
      this.unlist(blocks, cid);
      await this.trim(blocks, this.max - bytes, now);
      await this.note(blocks, cid, { at: now, bytes });
      return true;
    });
  }

  /** It was opened again, from here. */
  used(cid: string, now = Date.now()): void {
    if (this.blocks && !this.blocks.has(cid)) return;
    void this.alone(async (blocks) => {
      const n = blocks.get(cid);
      if (!n) return;
      this.unlist(blocks, cid);
      if (now - n.at >= NOTED_AGAIN_MS) await this.note(blocks, cid, { ...n, at: now });
      else { blocks.set(cid, n); this.total += n.bytes; }
    }).catch(() => {});
  }

  /** Somebody's now, or gone. */
  forget(cid: string): Promise<void> {
    return this.alone(async (blocks) => { if (this.unlist(blocks, cid)) await this.deps.notes.drop('reads', cid); });
  }

  /** The browser had no room for `bytes`: at least so much goes. False when there was nothing to remove. */
  free(bytes: number, now = Date.now()): Promise<boolean> {
    return this.alone(async (blocks) => {
      const before = this.total;
      await this.trim(blocks, Math.max(0, before - bytes), now);
      return this.total < before;
    });
  }

  /** Everything; resolves with the bytes removed. */
  clear(): Promise<number> {
    return this.alone(async (blocks) => { const before = this.total; await this.trim(blocks, -1, Date.now()); return before; });
  }

  bytes(): Promise<number> { return this.alone(async () => this.total); }

  /** The notes were wiped with everything else. */
  reset(): void { this.blocks = undefined; this.total = 0; }

  private unlist(blocks: Map<string, { bytes: number }>, cid: string): boolean {
    const n = blocks.get(cid);
    if (n) { blocks.delete(cid); this.total -= n.bytes; }
    return !!n;
  }
  private async note(blocks: Map<string, { at: number; bytes: number }>, cid: string, n: { at: number; bytes: number }): Promise<void> {
    blocks.set(cid, n);
    this.total += n.bytes;
    await this.deps.notes.write('reads', cid, new TextEncoder().encode(JSON.stringify(n)));
  }
  /** Down to `most` bytes, and whatever was not used for a month. */
  private async trim(blocks: Map<string, { at: number; bytes: number }>, most: number, now: number): Promise<void> {
    for (const [cid, n] of [...blocks]) {
      if (this.total <= most && now - n.at < READS_KEPT_MS) return;
      if (!await this.deps.needed(cid)) await this.deps.remove(cid);
      this.unlist(blocks, cid);
      await this.deps.notes.drop('reads', cid);
    }
  }
}
