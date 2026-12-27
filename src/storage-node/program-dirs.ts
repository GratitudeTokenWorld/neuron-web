import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, statfsSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { GB_BYTES } from '../engine/content/storage-settlement.js';
import { FileSystemBackend } from '../storage/fs-backend.js';
import { ServedBlocks } from './block-store-served.js';
import { lockDataDir } from './data-dir.js';
import { syncDir } from './journal.js';
import { ConfigError } from './program-config.js';
import { MIN_CHARGE } from './space.js';

/**
 * The block and index directories of the storage node program carry a marker written only by `init`, as the data
 * and mark directories do (data-dir.ts, published-mark.ts): an unmounted volume's mount point is an empty directory,
 * and must never read as a first start. Both markers name the same node, so two nodes never share one blocksDir.
 */
export const BLOCKS_MARK = 'neuron-blocks';
export const INDEX_MARK = 'neuron-index';
/** data-dir.ts's marker (program-dirs.test.ts keeps the two equal). */
export const DATA_MARK = 'neuron-data';

export interface StoreDirs { dataDir: string; blocksDir: string; indexDir: string }

/** The node a marker names; undefined when there is no marker. */
function markId(dir: string, mark: string): string | undefined {
  const path = join(dir, mark);
  if (!existsSync(path)) return undefined;
  const id = /^node ([0-9a-f]{32})$/m.exec(readFileSync(path, 'utf8'))?.[1];
  if (!id) throw new ConfigError(`${path} names no node (made by an earlier version?): run init on empty directories: not started`);
  return id;
}

/**
 * With `init`, creates both directories (mode 0700) and their markers, and the data directory itself; without it,
 * both must exist and be marked, and so must the data directory. A data directory initialised before whose block or
 * index directory has lost its marker is refused even by `init`: that is a volume not mounted, not a new node.
 */
export function prepareStoreDirs(d: StoreDirs, init: boolean): void {
  // Index first: a kill between the two then leaves an index whose node the blocks marker can still take.
  const pairs: Array<[string, string, string]> = [[d.indexDir, INDEX_MARK, 'an index'], [d.blocksDir, BLOCKS_MARK, 'a blocks']];
  const dataMarked = existsSync(join(d.dataDir, DATA_MARK));
  if (!init) {
    if (!existsSync(d.dataDir)) throw new Error(`${d.dataDir} does not exist (a volume not mounted?): not started`);
    if (!dataMarked) throw new Error(`${d.dataDir} is not a data directory (no ${DATA_MARK} file; run init first, or is a volume not mounted?): not started`);
  }
  for (const [dir, mark, what] of pairs) {
    if (existsSync(join(dir, mark))) continue;
    if (!init || dataMarked) {
      throw new Error(`${dir} is not ${what} directory (no ${mark} file; a volume not mounted?): not started`);
    }
  }
  const index = markId(d.indexDir, INDEX_MARK), blocks = markId(d.blocksDir, BLOCKS_MARK);
  // Each node's start would take the other's blocks for spares, and evict them.
  if (blocks !== undefined && blocks !== index) {
    throw new ConfigError(`${d.blocksDir} is the blocks directory of another node than this one (index ${d.indexDir}): give each node its own blocksDir: not started`);
  }
  if (!init) return;
  const id = index ?? randomBytes(16).toString('hex');
  for (const [dir, mark] of pairs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(dir, 0o700);
    if (existsSync(join(dir, mark))) continue;
    const fd = openSync(join(dir, mark), 'w', 0o600);
    try { writeSync(fd, `neuron ${mark.slice('neuron-'.length)} directory\nnode ${id}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    syncDir(dir);
  }
  // Last: a marked data directory then implies both were marked.
  mkdirSync(d.dataDir, { recursive: true, mode: 0o700 });
}

/**
 * Both store directories locked until `release`, the index first. The blocks too: settings copied for a second node
 * on one host, with the same blocksDir, would otherwise run two space keepers over one disk.
 */
export async function lockStoreDirs(d: StoreDirs): Promise<{ release(): Promise<void> }> {
  const index = await lockDataDir(d.indexDir);
  try {
    const blocks = await lockDataDir(d.blocksDir);
    return { release: async () => { await blocks.release(); await index.release(); } };
  } catch (e) { await index.release(); throw e; }
}

/** Bytes an unprivileged process may still write on the disk under `dir`, MEASURED now; undefined when not known. */
export function freeBytes(dir: string, statfs: (p: string) => { bavail: number; bsize: number } = statfsSync): number | undefined {
  try {
    const s = statfs(dir) as { bavail: number; bsize: number; frsize?: number };
    const unit = s.frsize || s.bsize;
    const free = s.bavail * unit;
    return Number.isFinite(free) && free >= 0 ? free : undefined;
  } catch { return undefined; }
}

export const gb = (bytes: number): string => `${(bytes / GB_BYTES).toFixed(1)} GB`;

/** Free space kept on the block disk while running: the index, records and logs may share it, and pushes under way need it. ASSUMED. */
export const KEEP_FREE_BYTES = 256 * 1024 * 1024;

const freeUnknown = (dir: string) => `the free space under ${dir} could not be measured: not started`;

/**
 * Why `offerGB` cannot be offered, or undefined. Not below what is `leased` for files: the space keeper would evict
 * those blocks at once, and a mistyped offer must never delete what others count on. Not past the disk, where `free`
 * bytes are left and this node `held` some already: an offer the disk cannot hold is a promise broken later. Both
 * limits come from one range, so on a full disk they never contradict each other.
 */
export function offerError(offerGB: number, d: { free: number | undefined; held: number; leased: number }, dir: string): string | undefined {
  if (d.free === undefined) return freeUnknown(dir);
  const least = Math.ceil(d.leased / GB_BYTES * 100) / 100;
  // What is held already has its place, however full the disk is.
  const room = Math.max(d.held, d.leased) + Math.max(0, d.free - KEEP_FREE_BYTES);
  const most = Math.max(least, Math.floor(room / GB_BYTES * 100) / 100);
  if (offerGB * GB_BYTES < d.leased) {
    return `offerGB is ${offerGB} GB, but this node holds ${gb(d.leased)} for files it keeps: a lower offer would`
      + ` delete them. Keep offerGB at ${least} or more until those leases end: not started`;
  }
  if (offerGB * GB_BYTES <= room || offerGB <= most) return undefined;
  return `offerGB is ${offerGB} GB, but the disk under ${dir} has ${gb(d.free)} free (${gb(KEEP_FREE_BYTES)} of it is kept free)`
    + (d.held ? ` and this node holds ${gb(d.held)} there` : '') + `: lower offerGB to at most ${most}: not started`;
}

/** What the blocks leased for files are charged (space.ts): the part of the offer only a lapse or release frees. */
export async function leasedBytes(blocks: ServedBlocks): Promise<number> {
  const names = new Set(blocks.keeper.leases().flatMap(([, n]) => n));
  let total = 0;
  for (const n of names) total += Math.max((await blocks.store.size(n)) ?? 0, MIN_CHARGE);
  return total;
}

/**
 * The space keeper's start errors an operator must act on, as {@link ConfigError}s (no restart can help); anything
 * else as it was.
 */
export function spaceOpenError(e: unknown, d: { blocksDir: string; indexDir: string }): unknown {
  if (e instanceof Error && e.message.startsWith('SpaceKeeper: no index')) {
    return new ConfigError(`${d.indexDir} holds no space index, but ${d.blocksDir} holds blocks whose leases are not known:`
      + ` restore the index directory, or move the blocks (every file there but ${BLOCKS_MARK}) away: not started`);
  }
  return e;
}

export interface OpenBlocksOptions extends StoreDirs { offerGB: number; log?: (m: string) => void; free?: typeof freeBytes }

/**
 * The blocks with the offer applied, once {@link offerError} finds nothing against it. Released and spare blocks over
 * a lowered offer go, as under any pressure.
 */
export async function openBlocks(o: OpenBlocksOptions): Promise<ServedBlocks> {
  const backend = new FileSystemBackend(o.blocksDir);
  const free = (o.free ?? freeBytes)(o.blocksDir);
  if (free === undefined) throw new ConfigError(freeUnknown(o.blocksDir));
  let blocks: ServedBlocks;
  // No limit yet: the keeper evicts down to its limit as it opens, before anything here could look.
  try { blocks = await ServedBlocks.open(backend, { dir: o.indexDir, limitBytes: Number.MAX_SAFE_INTEGER, log: o.log ?? (() => {}) }); } catch (e) {
    throw spaceOpenError(e, o);
  }
  try {
    const bad = offerError(o.offerGB, { free, held: await backend.bytesUsed(), leased: await leasedBytes(blocks) }, o.blocksDir);
    if (bad) throw new ConfigError(bad);
    await blocks.keeper.setLimit(Math.floor(o.offerGB * GB_BYTES));
    return blocks;
  } catch (e) { await blocks.close(); throw e; }
}

/**
 * Whether the store should take nothing new, from the free space MEASURED now: the offer was checked against the disk
 * only at start, and something else may fill it since. Pausing evicts nothing; what is held is still served.
 * Not known: as it was.
 */
export function diskPaused(free: number | undefined, paused: boolean): boolean {
  return free === undefined ? paused : free < KEEP_FREE_BYTES;
}

/** Re-measures the disk under `dir` every `everyMs` and pauses or resumes `store`; returns the stop. */
export function watchDisk(store: { paused: boolean }, dir: string, log: (m: string) => void,
  free: (dir: string) => number | undefined = freeBytes, everyMs = 10_000): () => void {
  const check = () => {
    const f = free(dir);
    const next = diskPaused(f, store.paused);
    if (next === store.paused) return;
    store.paused = next;
    log(next ? `the disk under ${dir} has ${gb(f!)} free: taking in nothing new until there is room` : `the disk under ${dir} has room again: taking in`);
  };
  check();
  const t = setInterval(check, everyMs);
  t.unref();
  return () => clearInterval(t);
}

export interface OpenStore { blocks: ServedBlocks; close(): Promise<void> }

/** The blocks as `run` uses them: both directories locked before either is touched, the disk watched, until `close`. */
export async function openStore(o: OpenBlocksOptions & { everyMs?: number }): Promise<OpenStore> {
  const lock = await lockStoreDirs(o);
  try {
    const blocks = await openBlocks(o);
    const unwatch = watchDisk(blocks.store, o.blocksDir, o.log ?? (() => {}), o.free, o.everyMs);
    return { blocks, close: async () => { unwatch(); try { await blocks.close(); } finally { await lock.release(); } } };
  } catch (e) { await lock.release(); throw e; }
}
