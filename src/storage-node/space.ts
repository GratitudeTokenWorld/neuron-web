import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { computeCID } from '../network/smoke/cid.js';
import { hexOfBlockName } from '../storage/block-name.js';
import { syncDir } from '../storage/sync-dir.js';
import { StoreUnavailableError, type BlockStore } from './block-store.js';

/**
 * The space a server node offers, enforced (research/2026-12-26/storage-node.md §6 step 5). Smoke reaches it through
 * block-store-served.ts.
 *
 * - The limit is the operator's; there is no default. A block is charged at least {@link MIN_CHARGE}; `maxBlocks`
 *   bounds the index's memory, which the byte limit alone does not.
 * - A pushed block is counted while it arrives, against the room that evicting every released and spare block would
 *   leave: past it the push is refused mid-stream and nothing is written. Nothing is evicted for it until its bytes are
 *   shown to be the named block, so garbage frees nothing.
 * - Blocks go only under pressure (a push, a lower limit), never on a clock: released first, then spares (held, counted
 *   by nobody), each oldest first, and leased blocks only when nothing else is left, which only a lower limit or a
 *   start over the limit may do. Every file leasing such a block then loses its custody whole, and
 *   `onCustodyLost` says so, so the holder can tell the network.
 * - A file's lease is all or nothing: every block must be on the disk at its indexed size, or nothing changes.
 * - A disk gone while running (the store not `present`) is an outage: nothing is written, evicted or forgotten, and no
 *   lease is granted.
 * - State is a snapshot plus a journal of absolute records, each flushed before the call resolves. A torn last line
 *   (a kill during a write) was never acknowledged and is dropped; anything else unreadable stops the program, which
 *   never starts empty over a file it could not read (S61), nor over a store full of blocks with no index at all, nor
 *   over a store missing most of its indexed blocks: a disk not mounted looks like that, and every lease would end.
 */

export const MIN_CHARGE = 512;
/** Files one block may count for; with the block bound this bounds the file map. */
export const MAX_FILES_PER_BLOCK = 64;
/** Heap per held block, rounded up from 484 B MEASURED at 200k entries (Node 24). */
const ENTRY_HEAP = 512;
const COMPACT_AT = 64 * 1024;
const SNAPSHOT = 'space.snap', JOURNAL = 'space.log';

type Cls = 'released' | 'spare';
interface Held { size: number; cls: Cls; since: number; files: Set<string> }
type Rec = ['b', number, string, number, Cls] | ['d', number, string] | ['f', number, string, string[]] | ['x', number, string];

export class SpaceRefusedError extends Error {
  override readonly name = 'SpaceRefusedError';
  constructor(message: string, readonly tooLarge = false) { super(message); }
}

/** The caller's `admit` said no: nothing was written. */
export class NotAdmittedError extends Error {
  override readonly name = 'NotAdmittedError';
}

export interface SpaceOptions {
  /** Most bytes the node holds. Required. */
  limitBytes: number;
  /** Where the index lives: not inside the block store. */
  dir: string;
  /** Most blocks held, so the index fits in memory. Default: a sixteenth of this machine's RAM (ASSUMED share). */
  maxBlocks?: number;
  /** Pushes read at once; each buffers up to its `maxBytes`. Past it a push is refused as busy. Default 16. */
  maxIntakes?: number;
  /** A push silent this long is refused and its room given back. Default 30 s. */
  idleMs?: number;
  /** A push still arriving after this long is refused. Default 10 min. */
  totalMs?: number;
  /** Start with no index over a store that holds blocks: each becomes a spare once its bytes check out. */
  adopt?: boolean;
  /** Start although most indexed blocks are gone from the store: they are forgotten and their files reported lost. */
  acceptLoss?: boolean;
  onCustodyLost?: (files: string[]) => void;
  /** Every block forgotten without the holder asking (evicted, or gone from the disk), spares included. */
  onBlocksGone?: (names: string[]) => void;
  log?: (m: string) => void;
}

export interface SpaceState {
  limit: number; charged: number; reserved: number;
  released: number; spare: number; leased: number; files: number;
}

const charge = (size: number): number => Math.max(size, MIN_CHARGE);
const NAME = /^[a-z0-9]{8,128}$/;
const FILE = /^[\x21-\x7e]{1,256}$/;
const positive = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) > 0;

export class SpaceKeeper {
  private readonly blocks = new Map<string, Held>();
  /** Leased files and their blocks. Removed by release, lapse and losing a block. */
  private readonly files = new Map<string, string[]>();
  /** Blocks no file leases, per class, first to go first: insertion order is age, as a block entering a class is new in it. */
  private readonly queue: Record<Cls, Set<string>> = { released: new Set(), spare: new Set() };
  private seq = 0;
  private charged = 0;
  /** What leased blocks are charged: the part of the limit no push can make room in. */
  private leasedCharged = 0;
  private reserved = 0;
  private intakes = 0;
  private limit: number;
  private tail: Promise<unknown> = Promise.resolve();
  private journal: FileHandle | null = null;
  private journalBytes = 0;
  private snapshotBytes = 0;
  private broken: Error | null = null;
  private readonly o: Required<SpaceOptions>;

  private constructor(private readonly store: BlockStore, o: SpaceOptions) {
    if (!(Number.isSafeInteger(o.limitBytes) && o.limitBytes >= 0)) throw new Error('SpaceKeeper: limitBytes is required');
    for (const k of ['maxBlocks', 'maxIntakes', 'idleMs', 'totalMs'] as const) {
      if (o[k] !== undefined && !positive(o[k])) throw new Error(`SpaceKeeper: bad ${k}`);
    }
    this.o = {
      maxBlocks: Math.floor(totalmem() / 16 / ENTRY_HEAP), maxIntakes: 16, idleMs: 30_000, totalMs: 600_000, adopt: false, acceptLoss: false,
      onCustodyLost: () => {}, onBlocksGone: () => {}, log: () => {}, ...o,
    };
    this.limit = o.limitBytes;
  }

  static async open(store: BlockStore, o: SpaceOptions): Promise<SpaceKeeper> {
    const k = new SpaceKeeper(store, o);
    const found = await k.load();
    const names = await store.names();
    if (!found && names.length && !k.o.adopt) {
      throw new Error(`SpaceKeeper: no index in ${o.dir}, but the store holds ${names.length} block(s) whose leases are not known: restore the index, or start with adopt to keep them as spares. Nothing was changed`);
    }
    const there = new Set(names);
    let gone = 0;
    for (const n of k.blocks.keys()) if (!there.has(n)) gone++;
    // One can be a kill between a delete and its record.
    if (gone > 1 && gone * 2 > k.blocks.size && !k.o.acceptLoss) {
      throw new Error(`SpaceKeeper: the store lacks ${gone} of the ${k.blocks.size} blocks indexed in ${o.dir}: is its disk mounted? Start with acceptLoss to forget them. Nothing was changed`);
    }
    await fs.mkdir(o.dir, { recursive: true });
    k.journal = await fs.open(join(o.dir, JOURNAL), 'a');
    await k.run(() => k.reconcile(names));
    return k;
  }

  // ── reading ──────────────────────────────────────────────────────────────

  state(): SpaceState {
    let released = 0, spare = 0, leased = 0;
    for (const b of this.blocks.values()) {
      if (b.files.size) leased++; else if (b.cls === 'released') released++; else spare++;
    }
    return { limit: this.limit, charged: this.charged, reserved: this.reserved, released, spare, leased, files: this.files.size };
  }

  /** 'leased', 'released', 'spare', or undefined when not held. */
  classOf(name: string): 'leased' | Cls | undefined {
    const b = this.blocks.get(name);
    return b && (b.files.size ? 'leased' : b.cls);
  }

  /** Leased files and their blocks. */
  leases(): [string, string[]][] { return [...this.files].map(([f, n]) => [f, [...n]]); }

  // ── taking in ────────────────────────────────────────────────────────────

  /**
   * Reads a pushed block, counting it as it comes. Resolves with the bytes added (0: already held). Throws
   * {@link SpaceRefusedError} once it passes the room a push may have or `maxBytes`, or stalls; nothing is written or
   * counted then, and nothing is evicted. `admit`, asked once the bytes are shown to be the block, can refuse it
   * ({@link NotAdmittedError}); a block already held is not asked about. `leaseAs`: leased under that file in the same
   * record, so nothing can evict it in between; not when it was held already.
   */
  async intake(name: string, body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, maxBytes: number,
    admit?: (size: number) => boolean | Promise<boolean>, leaseAs?: string): Promise<number> {
    const reader = 'getReader' in body ? body.getReader() : null;
    const iter = reader ? null : body[Symbol.asyncIterator]();
    let held = 0, done = false, counted = false;
    try {
      if (this.store.paused) throw new StoreUnavailableError('paused: taking in nothing new');
      let hex: string;
      try { hex = hexOfBlockName(name); } catch { throw new Error(`not a block name: ${name.slice(0, 80)}`); }
      if (!(await this.store.present())) throw new StoreUnavailableError('the disk is not there');
      // Held already: still read and hashed, so a garbage body sets nothing off for a block held here.
      const already = await this.intact(name);
      const repair = !already && this.blocks.has(name);   // the copy on the disk is damaged; its room is counted already
      if (this.intakes >= this.o.maxIntakes) throw new StoreUnavailableError('busy: too many pushes at once');
      this.intakes++; counted = true;
      const hash = createHash('sha256');
      const parts: Uint8Array[] = [];
      let total = 0;
      const started = Date.now();
      for (;;) {
        const r = await this.next(reader, iter!, started);
        if (r.done) { done = true; break; }
        total += r.value.length;
        if (total > maxBytes) throw new SpaceRefusedError(`larger than ${maxBytes} bytes`, true);
        const need = charge(total) - held;
        if (need > 0 && !repair && !already) {
          if (this.leasedCharged + this.reserved + need > this.limit) throw new SpaceRefusedError('no room left');
          this.reserved += need; held += need;
        }
        hash.update(r.value);
        if (!already) parts.push(r.value);
      }
      if (hash.digest('hex') !== hex) throw new Error(`the bytes given are not block ${name.slice(0, 20)}…`);
      if (already) return 0;
      if (admit && !(await admit(total))) throw new NotAdmittedError(`${name.slice(0, 20)}… is not taken in here`);
      const bytes = new Uint8Array(total);
      let at = 0;
      for (const p of parts) { bytes.set(p, at); at += p.length; }
      return await this.run(async () => {
        if (await this.intact(name)) return 0;   // another push of it finished first
        if (this.store.paused) throw new StoreUnavailableError('paused: taking in nothing new');
        if (this.blocks.has(name)) return this.replace(name, bytes);
        await this.evict(charge(total), 1, false);
        if (!this.fits(charge(total), 1)) throw new SpaceRefusedError('no room left');
        const added = await this.store.write(name, bytes);
        const recs = [this.setBlock(name, total, 'spare')];
        if (leaseAs) recs.push(this.rec(['f', 0, leaseAs, [name]]));
        await this.commit(recs);
        return added;
      });
    } finally {
      this.reserved -= held;
      if (counted) this.intakes--;
      // Not awaited: a stalled source may never answer.
      if (!done) {
        if (reader) void reader.cancel().catch(() => {});
        else void iter?.return?.()?.catch(() => {});
      }
    }
  }

  private async next(reader: ReadableStreamDefaultReader<Uint8Array> | null, iter: AsyncIterator<Uint8Array>, started: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = Math.max(0, Math.min(this.o.idleMs, started + this.o.totalMs - Date.now()));
    const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new SpaceRefusedError('the push stalled')), wait); });
    try { return await Promise.race([reader ? reader.read() : iter.next(), late]); } finally { clearTimeout(timer); }
  }

  /** Held, and the store has it at the size indexed. A truncated copy (power lost before it reached the disk) is not. */
  private async intact(name: string): Promise<boolean> {
    const b = this.blocks.get(name);
    return b !== undefined && (await this.store.size(name)) === b.size;
  }

  /** The right bytes over a damaged copy. The index stays as it is, leases too: same name, same bytes, same size. */
  private async replace(name: string, bytes: Uint8Array): Promise<number> {
    // Missing because the disk is gone is an outage: index and leases stay for when it is back.
    if (!(await this.store.present())) throw new StoreUnavailableError('the disk is not there');
    await this.store.delete(name);
    try {
      const added = await this.store.write(name, bytes);
      this.o.log(`[Space] ${name.slice(0, 20)}… was damaged on the disk and is replaced`);
      return added;
    } catch (e) {
      if (!(await this.store.present().catch(() => false))) throw new StoreUnavailableError('the disk is not there');
      const recs: Rec[] = [];
      const files = this.unrecord(name, recs);
      try { await this.commit(recs); } finally {
        if (files.length) this.o.onCustodyLost(files);
        this.o.onBlocksGone([name]);
      }
      throw e;
    }
  }

  // ── custody ──────────────────────────────────────────────────────────────

  /** Leases `file` = these blocks, all or nothing. Resolves with the names not held; empty when leased. */
  lease(file: string, names: string[]): Promise<string[]> {
    return this.run(async () => {
      if (!FILE.test(file) || !names.length || new Set(names).size !== names.length) throw new Error('SpaceKeeper: bad lease');
      const missing = names.filter(n => !this.blocks.has(n));
      if (missing.length) return missing;
      // Indexed is not enough: the receipt that follows says the bytes are on the disk.
      const damaged: string[] = [];
      for (const n of names) if (!(await this.intact(n))) damaged.push(n);
      if (damaged.length) {
        if (!(await this.store.present())) throw new StoreUnavailableError('the disk is not there');
        return damaged;
      }
      if (names.some(n => { const f = this.blocks.get(n)!.files; return !f.has(file) && f.size >= MAX_FILES_PER_BLOCK; })) {
        throw new Error(`SpaceKeeper: a block already counts for ${MAX_FILES_PER_BLOCK} files`);
      }
      const before = this.files.get(file) ?? [];
      const recs: Rec[] = [this.rec(['f', 0, file, names])];
      recs.push(...this.orphans(before, 'released'));
      await this.commit(recs);
      return [];
    });
  }

  /**
   * The holder deleted the block itself (a withdrawal, its own copy handed off). Files counting it end as released,
   * not as lost: the caller chose this, so nothing is reported. Resolves with the bytes freed.
   */
  remove(name: string): Promise<number> {
    return this.run(async () => {
      const freed = await this.store.delete(name);   // a refusal stops here: still held, still counted
      const b = this.blocks.get(name);
      if (!b) return freed;
      const recs: Rec[] = [];
      for (const f of [...b.files]) {
        const rest = this.files.get(f)!.filter(n => n !== name);
        recs.push(this.rec(['x', 0, f]), ...this.orphans(rest, 'released'));
      }
      recs.push(this.rec(['d', 0, name]));
      await this.commit(recs);
      return freed;
    });
  }

  /**
   * A block the store did not have when read. With the disk there it is lost: forgotten and told now, not at the next
   * start. Resolves true when it is (or was) gone, false when it cannot be said: the disk is not there, or it has it.
   */
  forgetLost(name: string): Promise<boolean> {
    return this.run(async () => {
      if (!this.blocks.has(name)) return true;
      // The disk last: gone between the two answers, it must not turn an outage into a loss.
      if ((await this.store.size(name)) !== undefined || !(await this.store.present())) return false;
      const recs: Rec[] = [];
      const files = this.unrecord(name, recs);
      try { await this.commit(recs); } finally {
        if (files.length) this.o.onCustodyLost(files);
        this.o.onBlocksGone([name]);
      }
      this.o.log(`[Space] ${name.slice(0, 20)}… is gone from the disk${files.length ? `, custody lost: ${files.length} file(s)` : ''}`);
      return true;
    });
  }

  /** Is `name` a file held here for someone? A file is leased under its root's name. */
  holdsFile(name: string): boolean { return this.files.has(name); }

  /** The owner ended the lease: its blocks are released, the first to go under pressure. */
  release(file: string): Promise<void> { return this.unlease(file, 'released'); }

  /** The lease lapsed: its blocks stop counting but stay, as spares. */
  lapse(file: string): Promise<void> { return this.unlease(file, 'spare'); }

  private unlease(file: string, cls: Cls): Promise<void> {
    return this.run(async () => {
      const names = this.files.get(file);
      if (!names) return;
      await this.commit([this.rec(['x', 0, file]), ...this.orphans(names, cls)]);
    });
  }

  /** The operator's new limit; over it, blocks go now, leased ones last. Resolves with the files whose custody was lost. */
  setLimit(limitBytes: number): Promise<string[]> {
    if (!(Number.isSafeInteger(limitBytes) && limitBytes >= 0)) throw new Error('SpaceKeeper: bad limit');
    return this.run(async () => { this.limit = limitBytes; return this.evict(0, 0, true); });
  }

  /** Finishes what is under way, then closes the journal. */
  async close(): Promise<void> {
    await this.tail.catch(() => {});
    await this.journal?.close();
    this.journal = null;
    this.broken ??= new Error('SpaceKeeper: closed');
  }

  // ── eviction ─────────────────────────────────────────────────────────────

  private fits(bytes: number, blocks: number): boolean {
    return this.charged + bytes <= this.limit && this.blocks.size + blocks <= this.o.maxBlocks;
  }

  /** Until `bytes` more in `blocks` more fit: released, then spare, oldest first; leased last and only if allowed. */
  private async evict(bytes: number, blocks: number, leasedToo: boolean): Promise<string[]> {
    const lost: string[] = [], gone: string[] = [];
    let checked = false;
    // Leased blocks oldest first, sorted once and only when it comes to them; those orphaned meanwhile are in `queue`.
    let leased: Iterator<string> | null = null;
    const next = (): string | undefined => {
      for (const cls of ['released', 'spare'] as const) for (const n of this.queue[cls]) return n;
      if (!leasedToo) return undefined;
      leased ??= [...this.blocks].filter(([, b]) => b.files.size).sort(([, x], [, y]) => x.since - y.since).map(([n]) => n)[Symbol.iterator]();
      for (;;) {
        const r = leased.next();
        if (r.done) return undefined;
        if (this.blocks.get(r.value)?.files.size) return r.value;
      }
    };
    try {
      while (!this.fits(bytes, blocks)) {
        const name = next();
        if (name === undefined) break;
        // With the disk gone a delete finds nothing, and forgetting the block would turn an outage into a loss.
        if (!checked && !(await this.store.present())) throw new StoreUnavailableError('the disk is not there: nothing evicted');
        checked = true;
        const { size } = this.blocks.get(name)!;
        await this.store.delete(name);   // a refusal stops here: the block is still held and still counted
        const recs: Rec[] = [];
        const files = this.unrecord(name, recs);
        lost.push(...files);
        gone.push(name);
        await this.commit(recs);
        this.o.log(`[Space] evicted ${name.slice(0, 20)}… (${size} bytes)${files.length ? `, custody lost: ${files.length} file(s)` : ''}`);
      }
    } finally {
      if (lost.length) this.o.onCustodyLost(lost);
      if (gone.length) this.o.onBlocksGone(gone);
    }
    return lost;
  }

  // ── records ──────────────────────────────────────────────────────────────

  private setBlock(name: string, size: number, cls: Cls): Rec { return this.rec(['b', 0, name, size, cls]); }

  /** Records forgetting `name` into `recs`; resolves with the files that lose custody whole. */
  private unrecord(name: string, recs: Rec[]): string[] {
    const files = [...this.blocks.get(name)?.files ?? []];
    for (const f of files) {
      const names = this.files.get(f)!.filter(n => n !== name);
      recs.push(this.rec(['x', 0, f]), ...this.orphans(names, 'spare'));
    }
    recs.push(this.rec(['d', 0, name]));
    return files;
  }

  /** Blocks among `names` that no file counts any more enter `cls` now. */
  private orphans(names: string[], cls: Cls): Rec[] {
    const out: Rec[] = [];
    for (const n of names) {
      const b = this.blocks.get(n);
      if (b && !b.files.size) out.push(this.setBlock(n, b.size, cls));
    }
    return out;
  }

  /** Numbers the record and applies it in memory; {@link commit} makes it durable. */
  private rec(r: Rec): Rec {
    r[1] = ++this.seq;
    this.apply(r);
    return r;
  }

  private apply(r: Rec): void {
    this.seq = Math.max(this.seq, r[1]);
    switch (r[0]) {
      case 'b': {
        const old = this.blocks.get(r[2]);
        const files = old?.files ?? new Set<string>();
        this.charged += charge(r[3]) - (old ? charge(old.size) : 0);
        if (files.size) this.leasedCharged += charge(r[3]) - charge(old!.size);
        const b: Held = { size: r[3], cls: r[4], since: r[1], files };
        if (old) this.queue[old.cls].delete(r[2]);
        this.blocks.set(r[2], b);
        if (!files.size) this.queue[b.cls].add(r[2]);
        break;
      }
      case 'd': {
        const old = this.blocks.get(r[2]);
        if (!old) break;
        this.charged -= charge(old.size);
        if (old.files.size) this.leasedCharged -= charge(old.size);
        this.queue[old.cls].delete(r[2]);
        this.blocks.delete(r[2]);
        break;
      }
      case 'f':
        this.unlink(r[2]);
        this.files.set(r[2], r[3]);
        for (const n of r[3]) {
          const b = this.blocks.get(n);
          if (!b || b.files.has(r[2])) continue;
          if (!b.files.size) { this.leasedCharged += charge(b.size); this.queue[b.cls].delete(n); }
          b.files.add(r[2]);
        }
        break;
      case 'x': this.unlink(r[2]); this.files.delete(r[2]); break;
    }
  }

  private unlink(file: string): void {
    for (const n of this.files.get(file) ?? []) {
      const b = this.blocks.get(n);
      if (b?.files.delete(file) && !b.files.size) { this.leasedCharged -= charge(b.size); this.queue[b.cls].add(n); }
    }
  }

  /** Appends and flushes. A failure leaves memory ahead of the disk, so every later call refuses. */
  private async commit(recs: Rec[]): Promise<void> {
    if (!recs.length) return;
    if (this.broken) throw this.broken;
    try {
      const text = recs.map(r => JSON.stringify(r) + '\n').join('');
      await this.journal!.appendFile(text);
      await this.journal!.datasync();
      this.journalBytes += Buffer.byteLength(text);
      if (this.journalBytes > Math.max(COMPACT_AT, this.snapshotBytes)) await this.compact();
    } catch (e) {
      this.broken = new Error(`SpaceKeeper: the index could not be written; restart to read it back (${(e as Error).message})`);
      throw this.broken;
    }
  }

  /**
   * Snapshot first, durably, a line per entry so no single string grows with the index; then the journal is emptied.
   * A crash between them replays records the snapshot already has.
   */
  private async compact(): Promise<void> {
    const file = join(this.o.dir, SNAPSHOT), tmp = `${file}.tmp`;
    const fh = await fs.open(tmp, 'w', 0o600);
    let bytes = 0;
    try {
      let buf = JSON.stringify({ v: 2, seq: this.seq }) + '\n';
      const flush = async () => { await fh.appendFile(buf); bytes += Buffer.byteLength(buf); buf = ''; };
      for (const [n, b] of this.blocks) {
        buf += JSON.stringify(['b', b.since, n, b.size, b.cls]) + '\n';
        if (buf.length > 1 << 20) await flush();
      }
      for (const [f, names] of this.files) {
        buf += JSON.stringify(['f', Math.max(1, this.seq), f, names]) + '\n';
        if (buf.length > 1 << 20) await flush();
      }
      await flush();
      await fh.sync();
    } finally { await fh.close(); }
    await fs.rename(tmp, file);
    await syncDir(this.o.dir);
    // Emptied through a fresh handle: Windows refuses to truncate one opened for appending.
    const log = join(this.o.dir, JOURNAL);
    await this.journal!.close();
    this.journal = null;
    const empty = await fs.open(log, 'w');
    try { await empty.sync(); } finally { await empty.close(); }
    this.journal = await fs.open(log, 'a');
    this.journalBytes = 0;
    this.snapshotBytes = bytes;
  }

  /** Resolves with whether any index file was there. Changes nothing on the disk until every complete line has parsed. */
  private async load(): Promise<boolean> {
    const snapPath = join(this.o.dir, SNAPSHOT), logPath = join(this.o.dir, JOURNAL);
    const bad = (path: string, why: string) => new Error(`${path} is unreadable (${why}): restore it, or move the index away to start without it. Nothing was changed`);
    const snap = await readOrNull(snapPath);
    let from = 0;
    if (snap !== null) {
      // Written whole and renamed into place, so never torn.
      if (snap.length === 0 || snap[snap.length - 1] !== 0x0a) throw bad(snapPath, 'cut short');
      let i = 0, seq: unknown;
      for (const line of lines(snap, snap.length)) {
        let v: unknown;
        try { v = JSON.parse(line); } catch { throw bad(snapPath, `line ${i + 1}`); }
        if (i++ === 0) {
          const h = v as { v?: unknown; seq?: unknown } | null;
          if (h?.v !== 2 || !Number.isSafeInteger(h.seq)) throw bad(snapPath, 'not an index');
          seq = h.seq;
        } else {
          if (!validRec(v) || (v[0] !== 'b' && v[0] !== 'f')) throw bad(snapPath, `line ${i}`);
          this.apply(v);
        }
      }
      from = this.seq = seq as number;
      this.snapshotBytes = snap.length;
    }
    const log = await readOrNull(logPath);
    if (log === null) { this.sortQueues(); return snap !== null; }
    // A last line without its newline was never flushed whole, so never acknowledged.
    const end = log.lastIndexOf(0x0a) + 1;
    let i = 0;
    for (const line of lines(log, end)) {
      i++;
      let r: unknown;
      try { r = JSON.parse(line); } catch { throw bad(logPath, `line ${i}`); }
      if (!validRec(r)) throw bad(logPath, `line ${i}`);
      if (r[1] > from) this.apply(r);
    }
    // Cut only now that the rest has parsed; left in place, the next append would join it into one bad line.
    if (end < log.length) {
      this.o.log(`[Space] dropped an unfinished last record (${log.length - end} bytes)`);
      await fs.truncate(logPath, end);
    }
    this.journalBytes = end;
    this.sortQueues();
    return true;
  }

  /** A snapshot lists blocks by when they first came in, not by when they entered their class. */
  private sortQueues(): void {
    for (const cls of ['released', 'spare'] as const) {
      const byAge = [...this.queue[cls]].sort((a, b) => this.blocks.get(a)!.since - this.blocks.get(b)!.since);
      this.queue[cls] = new Set(byAge);
    }
  }

  /**
   * The index against what the store holds: blocks gone or cut short are forgotten (their files lost), blocks not
   * indexed are spares once their bytes are shown to be the block, and deleted otherwise.
   */
  private async reconcile(names: string[]): Promise<void> {
    const held = new Set(names);
    const recs: Rec[] = [];
    const lost: string[] = [], gone: string[] = [];
    for (const [f, ns] of [...this.files]) {
      if (ns.every(n => this.blocks.has(n))) continue;
      recs.push(this.rec(['x', 0, f]), ...this.orphans(ns, 'spare'));
      lost.push(f);
    }
    for (const [name, b] of [...this.blocks]) {
      const listed = held.has(name);
      if (listed && (await this.store.size(name)) === b.size) continue;
      // An account's listing is not its objects: it never deletes or forgets on its word alone (SCREENING §35).
      if (await this.store.vouch(name, b.size)) continue;
      if (listed) {
        this.o.log(`[Space] ${name.slice(0, 20)}… on the disk is not the size indexed: deleted`);
        await this.store.delete(name);
      }
      lost.push(...this.unrecord(name, recs)); gone.push(name);
    }
    for (const name of held) {
      if (this.blocks.has(name)) continue;
      let size: number | undefined, bytes: Uint8Array | undefined;
      try {
        size = await this.store.size(name);
        if (size === undefined) continue;
        bytes = await this.store.read(name, 0, size);
      } catch (e) {
        // An account out of reach or out of budget: neither adopted nor deleted, and asked again at the next start.
        this.o.log(`[Space] ${name.slice(0, 20)}… is not indexed and could not be read now: left as it is (${(e as Error).message})`);
        continue;
      }
      if (bytes?.length === size && (await computeCID(bytes)) === name) recs.push(this.setBlock(name, size, 'spare'));
      else {
        this.o.log(`[Space] ${name.slice(0, 20)}… on the disk is not that block: deleted`);
        await this.store.delete(name);
      }
    }
    await this.commit(recs);
    if (lost.length) { this.o.log(`[Space] ${lost.length} leased file(s) are missing blocks`); this.o.onCustodyLost(lost); }
    if (gone.length) this.o.onBlocksGone(gone);
    if (recs.length) this.o.log(`[Space] index and store reconciled: ${recs.length} change(s)`);
    await this.evict(0, 0, true);
  }

  private run<T>(job: () => Promise<T>): Promise<T> {
    const go = this.tail.then(() => { if (this.broken) throw this.broken; return job(); });
    this.tail = go.catch(() => {});
    return go;
  }
}

async function readOrNull(path: string): Promise<Buffer | null> {
  try { return await fs.readFile(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** Lines of `buf` up to `end`, which follows a newline; never the whole buffer as one string. */
function* lines(buf: Buffer, end: number): Generator<string> {
  for (let at = 0; at < end;) {
    const nl = buf.indexOf(0x0a, at);
    yield buf.toString('utf8', at, nl);
    at = nl + 1;
  }
}

const validBlock = (n: unknown, size: unknown, cls: unknown): boolean =>
  typeof n === 'string' && NAME.test(n) && Number.isSafeInteger(size) && (size as number) >= 0 && (cls === 'released' || cls === 'spare');
const validFile = (id: unknown, names: unknown): boolean =>
  typeof id === 'string' && FILE.test(id) && Array.isArray(names) && names.length > 0 && names.every(n => typeof n === 'string' && NAME.test(n));

function validRec(r: unknown): r is Rec {
  if (!Array.isArray(r) || !Number.isSafeInteger(r[1]) || r[1] < 1) return false;
  switch (r[0]) {
    case 'b': return r.length === 5 && validBlock(r[2], r[3], r[4]);
    case 'd': return r.length === 3 && typeof r[2] === 'string' && NAME.test(r[2]);
    case 'f': return r.length === 4 && validFile(r[2], r[3]);
    case 'x': return r.length === 3 && typeof r[2] === 'string' && FILE.test(r[2]);
    default: return false;
  }
}
