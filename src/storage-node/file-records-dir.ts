import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { RecordFs } from '../network/smoke/local-blocks.js';
import { syncDir } from '../storage/sync-dir.js';

/**
 * SmokeStore's record files (`/cached/<cid>`, `/cached-meta/<cid>`, …) in a directory, for a server, where the
 * browser has IndexedDB. One level of folders, names checked so none leaves the directory; each write lands whole
 * (temp file, flush, rename) before it resolves.
 */
const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
/** What {@link RecordDir.write} names its temp files; no record name starts with a dot. */
const TEMP = /^\.[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}\.tmp$/;

/** The folders SmokeStore files records in: the only ones cleaned at start, whatever directory the operator names. */
const FOLDERS = ['blocks', 'cached', 'cached-meta', 'chunk-index', 'cache-groups', 'listed-by', 'pieces', 'day-shelf', 'going', 'agreed', 'own-pieces', 'unlisted', 'reads', 'filler', 'slices', 'slice-rows', 'taking'];

export class RecordDir implements RecordFs {
  /** File → the last thing asked of it, removed once done: two writes share a temp file, and Windows cannot replace a file being read. */
  private readonly busy = new Map<string, Promise<unknown>>();

  private constructor(private readonly root: string) {}

  private async inTurn<T>(file: string, op: () => Promise<T>): Promise<T> {
    const turn = (this.busy.get(file) ?? Promise.resolve()).then(op);
    const done = turn.catch(() => {});
    this.busy.set(file, done);
    try { return await turn; } finally { if (this.busy.get(file) === done) this.busy.delete(file); }
  }

  /** Opens `root`, deleting the temp files of writes a crash cut short: only those this class names. */
  static async open(root: string): Promise<RecordDir> {
    await fs.mkdir(root, { recursive: true });
    for (const dir of FOLDERS) {
      let names: string[];
      try { names = await fs.readdir(join(root, dir)); } catch { continue; }
      for (const n of names) if (TEMP.test(n)) await fs.rm(join(root, dir, n), { force: true });
    }
    return new RecordDir(root);
  }

  private where(path: string): { dir: string; file?: string } {
    const parts = path.split('/');
    if (parts[0] !== '' || parts.length < 2 || parts.length > 3 || !parts.slice(1).every(p => SEGMENT.test(p))) {
      throw new Error(`RecordDir: bad path ${path.slice(0, 80)}`);
    }
    return { dir: join(this.root, parts[1]!), file: parts[2] };
  }

  private fileOf(path: string): string {
    const { dir, file } = this.where(path);
    if (!file) throw new Error(`RecordDir: ${path.slice(0, 80)} is a folder`);
    return join(dir, file);
  }

  async mkdir(path: string): Promise<void> { await fs.mkdir(this.where(path).dir, { recursive: true }); }

  async exists(path: string): Promise<boolean> {
    const { dir, file } = this.where(path);
    try { await fs.access(file ? join(dir, file) : dir); return true; } catch { return false; }
  }

  /** Empty when not there, as smoke's FileSystem answers. */
  async read(path: string): Promise<Uint8Array> {
    const file = this.fileOf(path);
    try { return new Uint8Array(await this.inTurn(file, () => fs.readFile(file))); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Uint8Array(0);
      throw e;
    }
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const { dir, file } = this.where(path);
    if (!file) throw new Error(`RecordDir: ${path.slice(0, 80)} is a folder`);
    await this.inTurn(join(dir, file), async () => {
      await fs.mkdir(dir, { recursive: true });
      const tmp = join(dir, `.${file}.tmp`);
      const fh = await fs.open(tmp, 'w', 0o600);
      try { await fh.writeFile(data); await fh.sync(); } finally { await fh.close(); }
      await fs.rename(tmp, join(dir, file));
      await syncDir(dir);
    });
  }

  async delete(path: string): Promise<void> {
    const file = this.fileOf(path);
    await this.inTurn(file, () => fs.rm(file, { force: true }));
  }

  async readdir(path: string): Promise<string[]> {
    const { dir, file } = this.where(path);
    if (file) throw new Error(`RecordDir: ${path.slice(0, 80)} is not a folder`);
    try { return (await fs.readdir(dir)).filter(n => SEGMENT.test(n)); } catch { return []; }
  }

  dispose(): void { /* nothing held open */ }
}
