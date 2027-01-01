import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statfsSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { GB_BYTES } from '../engine/content/storage-price.js';
import { blockNameOfHex } from '../storage/block-name.js';
import { FileSystemBackend } from '../storage/fs-backend.js';
import { TieredBackend, type RemoteStore, type TierState } from '../storage/tiered-backend.js';
import { ServedBlocks } from './block-store-served.js';
import type { RangedBackend } from './block-store.js';
import { lockDataDir } from './data-dir.js';
import { FillerDir } from './program-filler.js';
import { syncDir } from './journal.js';
import { accountStartError, claimAccount, describeAccount, openAccount, pauseOf, type Account, type AccountOptions, type Pause } from './program-account.js';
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

/** The node the index marker names (the account's owner object names the same); undefined before init. */
export const nodeIdOf = (d: StoreDirs): string | undefined => markId(d.indexDir, INDEX_MARK);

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
  const below = belowLeased(offerGB, d.leased);
  if (below) return below;
  const least = Math.ceil(d.leased / GB_BYTES * 100) / 100;
  // What is held already has its place, however full the disk is.
  const room = Math.max(d.held, d.leased) + Math.max(0, d.free - KEEP_FREE_BYTES);
  const most = Math.max(least, Math.floor(room / GB_BYTES * 100) / 100);
  if (offerGB * GB_BYTES <= room || offerGB <= most) return undefined;
  return `offerGB is ${offerGB} GB, but the disk under ${dir} has ${gb(d.free)} free (${gb(KEEP_FREE_BYTES)} of it is kept free)`
    + (d.held ? ` and this node holds ${gb(d.held)} there` : '') + `: lower offerGB to at most ${most}: not started`;
}

/** An offer below what is leased for files: the space keeper would delete those blocks at once. Checked with or without an account. */
export function belowLeased(offerGB: number, leased: number): string | undefined {
  if (offerGB * GB_BYTES >= leased) return undefined;
  return `offerGB is ${offerGB} GB, but this node holds ${gb(leased)} for files it keeps: a lower offer would`
    + ` delete them. Keep offerGB at ${Math.ceil(leased / GB_BYTES * 100) / 100} or more until those leases end: not started`;
}

/**
 * Why `localGB`, the disk in front of an account, cannot be had, or undefined. Checked against the real disk as an
 * offer is without an account; the account itself is not measured (an operator's bucket may grow as it likes).
 */
export function localError(localGB: number, d: { free: number | undefined; held: number }, dir: string): string | undefined {
  if (d.free === undefined) return freeUnknown(dir);
  const room = d.held + Math.max(0, d.free - KEEP_FREE_BYTES);
  if (localGB * GB_BYTES <= room) return undefined;
  return `localGB is ${localGB} GB, but the disk under ${dir} has ${gb(d.free)} free (${gb(KEEP_FREE_BYTES)} of it is kept free)`
    + (d.held ? ` and ${gb(d.held)} of blocks there` : '') + `: lower localGB to at most ${Math.floor(room / GB_BYTES * 100) / 100}: not started`;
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
export function spaceOpenError(e: unknown, d: { blocksDir: string; indexDir: string; tier?: unknown }): unknown {
  if (e instanceof Error && e.message.startsWith('SpaceKeeper: no index')) {
    return new ConfigError(`${d.indexDir} holds no space index, but ${d.tier ? `${d.blocksDir} or the account` : d.blocksDir} holds blocks whose leases are not known:`
      + ` restore the index directory, or move the blocks (every file there but ${BLOCKS_MARK}${d.tier ? ', and every object under the prefix' : ''}) away: not started`);
  }
  return e;
}

/**
 * The local disk in front of an account (TieredBackend) as the space keeper reads it: whether the disk is there is the
 * local one's answer. The account being out of reach is not "gone": the tier throws for what it cannot read, and its
 * listing, not a request, says what is held.
 */
export class DiskInFront implements RangedBackend {
  private constructor(readonly tier: TieredBackend, private readonly local: FileSystemBackend) {}

  static async open(local: FileSystemBackend, remote: RemoteStore, o: { localBytes: number; log: (m: string) => void; isRoot: (cid: string) => boolean }): Promise<DiskInFront> {
    const removed = await local.removeLeftovers();
    if (removed) o.log(`[ServedBlocks] removed ${removed} unfinished write(s)`);
    await local.pinRoot();
    return new DiskInFront(await TieredBackend.open(local, remote, o), local);
  }

  has(cid: string) { return this.tier.has(cid); }
  get(cid: string) { return this.tier.get(cid); }
  put(cid: string, bytes: Uint8Array) { return this.tier.put(cid, bytes); }
  delete(cid: string) { return this.tier.delete(cid); }
  bytesUsed() { return this.tier.bytesUsed(); }
  list() { return this.tier.list(); }
  sizeOf(cid: string) { return this.tier.sizeOf(cid); }
  getRange(cid: string, start: number, end: number) { return this.tier.getRange(cid, start, end); }
  present() { return this.local.present(); }
  vouch(cid: string, size: number) { return this.tier.vouch(cid, size); }
}

export interface OpenBlocksOptions extends StoreDirs {
  offerGB: number;
  log?: (m: string) => void;
  free?: typeof freeBytes;
  /** An account behind the blocks, with `localGB` of the disk in front of it; the offer is then not checked against the disk. */
  tier?: { remote: RemoteStore; localGB: number };
}

/**
 * The blocks with the offer applied, once {@link offerError} finds nothing against it. Released and spare blocks over
 * a lowered offer go, as under any pressure.
 */
export async function openBlocks(o: OpenBlocksOptions): Promise<ServedBlocks> {
  const disk = new FileSystemBackend(o.blocksDir);
  const free = (o.free ?? freeBytes)(o.blocksDir);
  if (free === undefined) throw new ConfigError(freeUnknown(o.blocksDir));
  const log = o.log ?? (() => {});
  let backend: RangedBackend = disk;
  let blocks: ServedBlocks | undefined;
  if (o.tier) {
    const bad = localError(o.tier.localGB, { free, held: await disk.bytesUsed() }, o.blocksDir);
    if (bad) throw new ConfigError(bad);
    backend = await DiskInFront.open(disk, o.tier.remote, {
      localBytes: Math.floor(o.tier.localGB * GB_BYTES), log, isRoot: hex => blocks?.keeper.holdsFile(blockNameOfHex(hex)) ?? false,
    });
  }
  // No limit yet: the keeper evicts down to its limit as it opens, before anything here could look.
  try { blocks = await ServedBlocks.open(backend, { dir: o.indexDir, limitBytes: Number.MAX_SAFE_INTEGER, log }); } catch (e) {
    throw spaceOpenError(e, o);
  }
  try {
    const leased = await leasedBytes(blocks);
    const bad = o.tier ? belowLeased(o.offerGB, leased) : offerError(o.offerGB, { free, held: await disk.bytesUsed() + await new FillerDir(o.blocksDir).bytes(), leased }, o.blocksDir);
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

/** Filler gives way, 128 MB at a time and looked at every ten seconds, while the disk still has twice what pauses the node: so it pauses for filler only when something else fills the disk faster. */
export const fillerTight = (dir: string, free = freeBytes(dir)): boolean => free !== undefined && free < 2 * KEEP_FREE_BYTES;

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

/** The last start that listed the account: when, how many pages of a listing, and whether it went on to run. */
export const START_FILE = 'account-start.json';
/**
 * After a start that listed the account but did not reach running, the next listing waits so long per page of it, at
 * most {@link MAX_LISTING_WAIT_MS} (both ASSUMED). Each start lists the whole prefix and the service restarts without
 * limit, so a start failing later (the relays down) would otherwise spend the write limit on listings.
 */
export const LISTING_WAIT_PER_PAGE_MS = 60_000;
export const MAX_LISTING_WAIT_MS = 3_600_000;
/** Longest a close waits for local copies under way (ASSUMED; the program gives up its own stop after 20 s). */
const CLOSE_WAIT_MS = 5_000;
/** Keys in one page of a listing (S3's most). */
const LIST_PAGE = 1000;

export interface StartRecord { at: number; pages: number; running: boolean }

/** When the next listing may be sent; undefined: now. A record from the future (the clock set back) holds nothing back. */
export function nextListingAt(last: StartRecord | undefined, now: number): number | undefined {
  if (!last || last.running || last.at > now) return undefined;
  const at = last.at + Math.min(MAX_LISTING_WAIT_MS, last.pages * LISTING_WAIT_PER_PAGE_MS);
  return now < at ? at : undefined;
}

/** Pacing only: a file that cannot be read holds nothing back. */
function readStart(dir: string): StartRecord | undefined {
  try {
    const r = JSON.parse(readFileSync(join(dir, START_FILE), 'utf8')) as Partial<StartRecord>;
    return Number.isSafeInteger(r.at) && Number.isSafeInteger(r.pages) && typeof r.running === 'boolean' ? r as StartRecord : undefined;
  } catch { return undefined; }
}

function writeStart(dir: string, r: StartRecord): void {
  const file = join(dir, START_FILE), tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(r), { mode: 0o600 });
  renameSync(tmp, file);
}

export interface OpenStore {
  blocks: ServedBlocks;
  /** With an account behind the blocks. */
  account?: Account;
  /** The tier's figures (bytes on the disk and in the account); undefined without an account. */
  tierState(): Promise<TierState | undefined>;
  /** Whether the node takes in nothing new, and why, as of now. */
  pause(): Pause;
  /** The start went on to run: the next one may list the account at once ({@link nextListingAt}). */
  running(): Promise<void>;
  close(): Promise<void>;
}

export interface OpenStoreOptions extends Omit<OpenBlocksOptions, 'tier'> {
  everyMs?: number;
  /** The account's settings; opened here, under the lock, and its owner checked before anything is read. */
  account?: AccountOptions & { localGB: number };
}

/**
 * The blocks as `run` uses them: both directories locked before either is touched, the account's owner object checked,
 * the disk watched, until `close`. An account that does not answer stops the start before the index is read: nothing
 * is forgotten, evicted or deleted for it, and the restart asks again.
 */
export async function openStore(o: OpenStoreOptions): Promise<OpenStore> {
  const lock = await lockStoreDirs(o);
  let account: Account | undefined;
  try {
    if (o.account) {
      account = await openAccount(o.account, o.indexDir);
      const now = o.account.now ?? Date.now;
      const next = nextListingAt(readStart(o.indexDir), now());
      if (next !== undefined) {
        throw new Error(`${describeAccount(account.where)}: the last start listed it and did not go on to run; the next listing waits until`
          + ` ${new Date(next).toISOString()}, so that restarts do not spend its write limit: nothing was changed`);
      }
      const id = nodeIdOf(o);
      if (!id) throw new ConfigError(`${o.indexDir} names no node: run init: not started`);
      try { await claimAccount(account, id, false); } catch (e) { throw accountStartError(e, account); }
    }
    let blocks: ServedBlocks;
    try {
      blocks = await openBlocks({ ...o, tier: account ? { remote: account.remote, localGB: o.account!.localGB } : undefined });
    } catch (e) { throw account ? accountStartError(e, account) : e; }
    const tier = blocks.store.backend instanceof DiskInFront ? blocks.store.backend.tier : undefined;
    const listed = async (running: boolean) => {
      if (!tier) return;
      const objects = (await tier.state()).remote?.blocks ?? 0;
      writeStart(o.indexDir, { at: (o.account!.now ?? Date.now)(), pages: Math.ceil((objects + 1) / LIST_PAGE), running });
    };
    try { await listed(false); } catch (e) { await blocks.close(); throw e; }
    // The disk's own flag, so that the pause can say which reason holds; the account's is read afresh at each write.
    const disk = { paused: false };
    const unwatch = watchDisk(disk, o.blocksDir, o.log ?? (() => {}), o.free, o.everyMs);
    const budget = account?.budget;
    blocks.store.pausedBy = () => pauseOf(disk.paused, budget).paused;
    const backend = blocks.store.backend;
    const acc = account;
    return {
      blocks,
      account: acc,
      tierState: async () => backend instanceof DiskInFront ? backend.tier.state() : undefined,
      pause: () => pauseOf(disk.paused, budget),
      running: () => listed(true),
      close: async () => {
        unwatch();
        try {
          await blocks.close();
          // Copies still on their way to the disk: another process may have the directory once the lock goes. Not for
          // longer than a stop may take; what is left then ends with the process.
          let t: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([tier?.idle(), new Promise<void>(ok => { t = setTimeout(ok, CLOSE_WAIT_MS); })]);
          clearTimeout(t);
        } finally {
          try { await acc?.close(); } finally { await lock.release(); }
        }
      },
    };
  } catch (e) {
    await account?.close().catch(() => {});
    await lock.release();
    throw e;
  }
}

/** `init` with an account: the owner object written if the bucket has none, refused if it names another node. */
export async function claimStoreAccount(o: StoreDirs & { account: AccountOptions }): Promise<void> {
  const lock = await lockStoreDirs(o);
  try {
    const account = await openAccount(o.account, o.indexDir);
    try {
      const id = nodeIdOf(o);
      if (!id) throw new ConfigError(`${o.indexDir} names no node: not started`);
      await claimAccount(account, id, true);
    } catch (e) { throw accountStartError(e, account); } finally { await account.close(); }
  } finally { await lock.release(); }
}
