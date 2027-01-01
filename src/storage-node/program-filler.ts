import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { FillerFiles } from '../network/storage/filler-files.js';

const NAME = /^[0-9a-f]{16}filler\d{6}$/;

/** A server's filler (network/storage/filler-files.ts): on the disk of the blocks, for that is the disk it speaks for, in a folder their listing passes over. */
export class FillerDir implements FillerFiles {
  readonly dir: string;
  /** `tight`: see {@link FillerFiles}. */
  constructor(blocksDir: string, readonly tight: () => boolean = () => false) { this.dir = join(blocksDir, 'filler'); }

  async list(): Promise<string[] | undefined> {
    await fs.mkdir(this.dir, { recursive: true });
    const names = await fs.readdir(this.dir);
    for (const n of names) if (n.endsWith('.tmp') && NAME.test(n.slice(0, -4))) await fs.rm(join(this.dir, n), { force: true });   // cut short by a crash
    return names.filter(n => NAME.test(n));
  }
  /** What is there already, for the offer to be held against the disk. */
  async bytes(): Promise<number> {
    let n = 0;
    for (const name of await fs.readdir(this.dir).catch(() => [])) n += (await fs.stat(join(this.dir, name)).catch(() => undefined))?.size ?? 0;
    return n;
  }
  /** An account stands behind the disk since: what is here shows nothing any more. */
  async clear(): Promise<void> {
    for (const n of await fs.readdir(this.dir).catch(() => [])) if (NAME.test(n.replace(/\.tmp$/, ''))) await fs.rm(join(this.dir, n), { force: true });
    await fs.rmdir(this.dir).catch(() => {});
  }
  private at(name: string): string { if (!NAME.test(name)) throw new Error('not a name of filler'); return join(this.dir, name); }

  async read(name: string, start: number, end: number): Promise<Uint8Array | null> {
    let fh;
    const file = this.at(name);
    try { fh = await fs.open(file, 'r'); } catch { return null; }
    try {
      const out = new Uint8Array(end - start);
      const { bytesRead } = await fh.read(out, 0, out.length, start);
      return out.subarray(0, bytesRead);
    } catch { return null; } finally { await fh.close(); }
  }
  async write(name: string, block: Uint8Array): Promise<void> {
    const file = this.at(name);
    // Not recursive: after the disk was pulled this would fill the one beneath.
    try { await fs.writeFile(`${file}.tmp`, block); await fs.rename(`${file}.tmp`, file); } catch (e) { await fs.rm(`${file}.tmp`, { force: true }).catch(() => {}); throw e; }
  }
  async drop(name: string): Promise<void> { await fs.rm(this.at(name), { force: true }); }
}
