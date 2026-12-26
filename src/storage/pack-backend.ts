import { promises as fs, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import type { BlockBackend } from '../engine/content/backend.js';
import type { Cid } from '../engine/content/cid.js';
import { syncDir } from './sync-dir.js';

/**
 * Packed block store (D33): blocks appended to a few large files, their places in memory, so a read is ONE positioned
 * read however many blocks there are. Content is immutable and named by its hash, which is what keeps this small: no
 * overwrite, no versions, and any stored copy of a key is as good as another.
 *
 * Pack: 24-byte head (magic, random bytes, checksum = the pack's salt), then records: 24-byte header, key, data. The header's checksum is keyed by
 * the pack's salt, so bytes INSIDE a stranger's block can never be taken for a record when a damaged pack is searched
 * for the next one. A delete appends a tombstone; `compact` rewrites a pack once enough of it is dead.
 */

const PACK_MAGIC = Buffer.from('NPACK001');
const HEAD = 24;
const REC_MAGIC = 0x4b434f42;   // 'BOCK'
const REC = 24;
const PUT = 1, DEL = 2;
/** Most bytes in one flush, so also how much of the newest pack a power cut can have torn: `load` checks that much. */
const BATCH = 8 * 1024 * 1024;
const RETRY_MS = 60_000;
/** What one unreadable sector takes with it. */
const SECTOR = 4096;
/** A lock from another container (its process cannot be seen from here) is live while its owner touches it. */
const BEAT_MS = 10_000, STALE_MS = 60_000;
const NONE = new Uint8Array(0);
/** Directories this process has open: a lock naming our own pid but not listed here was left by a dead process. */
const HELD = new Set<string>();
const KEY = /^[0-9a-zA-Z]{4,128}$/;
const PACK_NAME = /^(\d{8})\.pack$/;

export interface PackOptions {
  /** A pack is sealed past this size. Bounds what one compaction rewrites and one damaged file can lose. */
  packBytes?: number;
  /** Rewrite a sealed pack when this share of it is dead: disk use stays under live ÷ (1 − share), plus one pack. */
  deadShare?: number;
  /** Wait for the disk before `put` resolves (one flush for every put waiting). false: a power cut may lose the last blocks. */
  durable?: boolean;
  /** Packs open at once, besides the one being written; at least 2. A read past it waits for its turn (file-descriptor limits). */
  maxOpen?: number;
  log?: (m: string) => void;
}

interface Pack {
  id: number; salt: number; size: number; dead: number; fd: FileHandle | null; opening: Promise<FileHandle> | null;
  users: number; used: number; gone: boolean; sealed: boolean; retryAt: number; unread: boolean;
}
interface Place { pack: Pack; at: number; len: number; crc: number }
interface Rec { type: number; key: Cid; at: number; dataAt: number; len: number; crc: number; end: number }
/** `from` (compaction and damage only): act only while the key is still at this place; null: only while it is not held. */
interface Write { type: number; key: Cid; data: Uint8Array; from?: Place | null; done: (n: number) => void; fail: (e: unknown) => void }
/** Puts of a key still on disk but not live, and the pack holding the tombstone that keeps them dead. */
interface Grave { puts: number; tomb: Pack | null }

export class PackBackend implements BlockBackend {
  private readonly index = new Map<Cid, Place>();
  /** A tombstone may go only when its key has no dead put left; compaction removes the entry then. */
  private readonly graves = new Map<Cid, Grave>();
  private readonly packs = new Map<number, Pack>();
  private active: Pack | null = null;
  private live = 0;
  private clock = 0;
  private files = 0;                         // open now, or being opened
  private readonly turns: (() => void)[] = [];   // reads waiting for a pack to be closed
  private unchecked = Infinity;              // bytes written since the free space was last looked up
  private short = false;
  private mine = '';                         // what our lock says
  private beating: NodeJS.Timeout | undefined;
  private queue: Write[] = [];
  private pumping: Promise<void> | null = null;
  private compacting: Promise<void> | null = null;
  private closed = false;
  private closing: Promise<void> | null = null;
  private readonly o: Required<PackOptions>;

  private constructor(private root: string, o: PackOptions) {
    this.o = { packBytes: 256 * 1024 * 1024, deadShare: 0.3, durable: true, maxOpen: 256, log: () => {}, ...o };
  }

  /** Opens (or creates) the store and rebuilds the index from the packs. One process per directory: a second one is refused. */
  static async open(root: string, options: PackOptions = {}): Promise<PackBackend> {
    const b = new PackBackend(root, options);
    await fs.mkdir(root, { recursive: true });
    b.root = await fs.realpath(root);
    await b.lock();
    try { await b.load(); } catch (e) { await b.close(); throw e; }
    return b;
  }

  // ── reads ────────────────────────────────────────────────────────────────

  async has(cid: Cid): Promise<boolean> { return this.index.has(cid); }

  /** The whole block, checked against its checksum: a damaged block is a miss (and forgotten), never wrong bytes. Throws when it is held but cannot be asked for. */
  async get(cid: Cid): Promise<Uint8Array | undefined> {
    for (let p = this.index.get(cid); p; p = this.index.get(cid)) {
      const data = await this.read(p, 0, p.len);
      if (data && crc32(data) === p.crc) return data;
      if (this.index.get(cid) !== p) continue;             // compaction moved it meanwhile
      if (data === undefined) throw unasked(cid);
      await this.drop(cid, p).catch(() => {});
      return undefined;
    }
    return undefined;
  }

  /** Bytes [start, end) of a block, clipped to it. NOT checksummed: the caller checks what it asked for, as every reader does. */
  async getRange(cid: Cid, start: number, end: number): Promise<Uint8Array | undefined> {
    for (let p = this.index.get(cid); p; p = this.index.get(cid)) {
      const from = Math.max(0, Math.min(p.len, start)), to = Math.max(from, Math.min(p.len, end));
      const data = await this.read(p, from, to - from);
      if (data) return data;
      if (this.index.get(cid) !== p) continue;
      if (data === undefined) throw unasked(cid);
      return undefined;
    }
    return undefined;
  }

  async sizeOf(cid: Cid): Promise<number | undefined> { return this.index.get(cid)?.len; }
  async bytesUsed(): Promise<number> { return this.live; }
  async list(): Promise<Cid[]> { return [...this.index.keys()]; }
  /** Bytes the packs take, record headers and dead records included: what the disk really gives up. `bytesUsed` is the blocks' data alone. */
  diskBytes(): number { let n = 0; for (const p of this.packs.values()) n += p.size; return n; }

  /** null: the disk cannot give these bytes back (damage). undefined: it could not be asked (too many files open, moved). */
  private async read(p: Place, from: number, len: number): Promise<Uint8Array | null | undefined> {
    const out = Buffer.allocUnsafeSlow(len);   // not from the shared pool: the caller may keep it
    try {
      return await this.using(p.pack, async fd => {
        for (let n = 0; n < len;) {
          const { bytesRead } = await fd.read(out, n, len - n, p.at + from + n);
          if (!bytesRead) return null;
          n += bytesRead;
        }
        return new Uint8Array(out.buffer, out.byteOffset, len);
      });
    } catch (e) {
      if (!p.pack.gone) this.o.log(`[Pack] read failed: ${(e as Error).message}`);
      return (e as NodeJS.ErrnoException).code === 'EIO' ? null : undefined;
    }
  }

  private async drop(key: Cid, p: Place): Promise<void> {
    this.o.log(`[Pack] block ${key.slice(0, 12)}… is damaged on disk — dropped`);
    await this.write(DEL, key, NONE, p);
  }

  // ── writes: one queue, so records never interleave; one flush per batch ────

  /** Resolves with the bytes added, 0 when already held. Rejects when the disk refused it: 0 would claim a copy that does not exist. */
  async put(cid: Cid, bytes: Uint8Array): Promise<number> {
    if (!KEY.test(cid)) throw new Error(`invalid cid: ${cid}`);
    if (this.index.has(cid) && !this.pumping) return 0;    // a delete may be on its way: then the queue decides
    return this.write(PUT, cid, bytes);
  }

  async delete(cid: Cid): Promise<number> {
    if (!KEY.test(cid)) throw new Error(`invalid cid: ${cid}`);
    if (!this.index.has(cid) && !this.pumping && !this.closed) return 0;
    return this.write(DEL, cid, NONE);
  }

  private write(type: number, key: Cid, data: Uint8Array, from?: Place | null): Promise<number> {
    if (this.closed) return Promise.reject(new Error('PackBackend: closed'));
    return new Promise((done, fail) => {
      this.queue.push({ type, key, data, from, done, fail });
      this.pumping ??= this.pump();
    });
  }

  private async pump(): Promise<void> {
    while (this.queue.length) {
      const pack = await this.writable().catch((e: unknown) => { for (const w of this.queue.splice(0)) w.fail(e); return null; });
      if (!pack) continue;
      const full = await this.full();
      const batch: { w: Write; at: number; crc: number }[] = [], parts: Uint8Array[] = [];
      let size = pack.size, flush = false;
      const seen = new Map<Cid, number>();   // the last type queued for a key in THIS batch
      while (this.queue.length && size < this.o.packBytes && batch.length < 512) {
        const w = this.queue[0]!;
        if (parts.length && size - pack.size + REC + w.key.length + w.data.length > BATCH) break;
        this.queue.shift();
        const held = seen.has(w.key) ? seen.get(w.key) === PUT : this.index.has(w.key);
        const skip = w.from === undefined ? held === (w.type === PUT) : seen.has(w.key) || this.index.get(w.key) !== (w.from ?? undefined);
        if (skip) { batch.push({ w, at: -1, crc: 0 }); continue; }
        if (full && w.type === PUT && w.from === undefined) { w.fail(new Error('PackBackend: ENOSPC: the room left is kept for deletes and compaction')); continue; }
        seen.set(w.key, w.type);
        // Compaction's copies always: a failed flush is reported once, so a later one says nothing about bytes written before it.
        flush ||= this.o.durable || w.from !== undefined;
        const key = Buffer.from(w.key, 'latin1'), crc = crc32(w.data);
        parts.push(header(pack.salt, w.type, key, w.data.length, crc), key, w.data);
        batch.push({ w, at: size + REC + key.length, crc });
        size += REC + key.length + w.data.length;
      }
      try {
        const fd = await this.fd(pack);
        await writeAll(fd, parts, pack.size);
        if (flush) await fd.datasync();
      } catch (e) {
        await this.cutOff(pack, batch.filter(b => b.at >= 0).map(({ w, at }) => at - REC - w.key.length));
        for (const { w } of batch) w.fail(e);
        this.sweep();
        continue;
      }
      this.unchecked += size - pack.size;
      pack.size = size;
      for (const { w, at, crc } of batch) w.done(at < 0 ? 0 : this.apply(pack, w.type, w.key, at, w.data.length, crc));
      this.sweep();
    }
    this.pumping = null;                     // in the same step as the last look at the queue, or a write could be left waiting
  }

  /** Whatever a failed batch left in the file goes again, so the next record starts where the index thinks it does and no opening finds a rejected one. */
  private async cutOff(pack: Pack, starts: number[]): Promise<void> {
    try { await (await this.fd(pack)).truncate(pack.size); return; } catch { /* below */ }
    pack.sealed = true;                      // `sweep` rewrites it, without that tail
    if (this.active === pack) this.active = null;
    try {                                    // blanked meanwhile, in case the process stops first
      const fd = await this.fd(pack), { size } = await fd.stat();
      for (const at of starts) if (at < size) await fd.write(Buffer.alloc(REC), 0, REC, at);
    } catch { /* the disk takes nothing at all */ }
  }

  /** A delete appends a record and compaction a whole pack's live blocks before either frees anything: new blocks may not take that room. */
  private async full(): Promise<boolean> {
    if (!this.short && this.unchecked < BATCH) return false;
    const s = await fs.statfs(this.root).catch(() => null);
    this.unchecked = 0;
    return this.short = s !== null && s.bavail * s.bsize < this.o.packBytes + 3 * BATCH;
  }

  /** What a record means for the index, whether just written or read back at opening. Returns the bytes added or freed. */
  private apply(pack: Pack, type: number, key: Cid, at: number, len: number, crc: number): number {
    const freed = this.forget(key), g = this.graves.get(key);
    if (g?.tomb) { g.tomb.dead += REC + key.length; g.tomb = null; }   // this record speaks for the key now
    if (type === PUT) { this.index.set(key, { pack, at, len, crc }); this.live += len; return len; }
    if (g) g.tomb = pack; else pack.dead += REC + key.length;
    return freed;
  }

  /** Drop a key from the index and count its record as dead. Returns the block's size. */
  private forget(key: Cid): number {
    const p = this.index.get(key);
    if (!p) return 0;
    this.index.delete(key);
    this.live -= p.len;
    this.bury(p.pack, key, p.len);
    return p.len;
  }

  private bury(pack: Pack, key: Cid, len: number): void {
    pack.dead += REC + key.length + len;
    const g = this.graves.get(key);
    if (g) g.puts++; else this.graves.set(key, { puts: 1, tomb: null });
  }

  private async writable(): Promise<Pack> {
    if (this.active && !this.active.sealed && this.active.size < this.o.packBytes) return this.active;
    const id = Math.max(0, ...this.packs.keys()) + 1, path = this.pathOf(id);
    const head = Buffer.concat([PACK_MAGIC, randomBytes(12), Buffer.alloc(4)]), salt = crc32(head.subarray(0, HEAD - 4));
    head.writeUInt32LE(salt, HEAD - 4);
    const fd = await fs.open(path, 'wx+');
    try {
      await fd.write(head, 0, HEAD, 0);
      await fd.datasync();                   // even when not durable: a pack without its head is unreadable
      await this.syncDir();
    } catch (e) {
      await fd.close().catch(() => {});
      await fs.rm(path, { force: true }).catch(() => {});  // or the next try would find the name taken
      throw e;
    }
    this.files++;
    this.active = this.adopt(id, HEAD, salt, fd);
    this.hasPlace();                         // the pack written until now may be one too many
    return this.active;
  }

  private adopt(id: number, size: number, salt: number, fd: FileHandle | null): Pack {
    const pack: Pack = { id, salt, size, dead: 0, fd, opening: null, users: 0, used: ++this.clock, gone: false, sealed: false, retryAt: 0, unread: false };
    this.packs.set(id, pack);
    return pack;
  }

  // ── compaction: the remover for deleted blocks' bytes ──────────────────────

  private sweep(): void {
    if (this.compacting || this.closed) return;
    const now = Date.now();
    const pack = [...this.packs.values()].find(p => p !== this.active && now >= p.retryAt && (p.sealed || (p.dead > 0 && p.dead >= (p.size - HEAD) * this.o.deadShare)));
    if (!pack) return;
    this.compacting = this.using(pack, () => this.compact(pack))
      .catch((e: unknown) => {
        pack.retryAt = Date.now() + RETRY_MS;              // a full disk may have room later
        if (!this.closed) this.o.log(`[Pack] compaction of ${pack.id} failed, kept: ${(e as Error).message}`);
      })
      .finally(() => { this.compacting = null; this.sweep(); });
  }

  /** Copies what is still live to the active pack, each copy flushed, then removes the file. A crash in between leaves two copies. */
  private async compact(pack: Pack): Promise<void> {
    const puts: Cid[] = [], moving: Promise<unknown>[] = [];
    let bytes = 0;
    const arrived = async () => {
      bytes = 0;
      const bad = (await Promise.allSettled(moving.splice(0))).find(r => r.status === 'rejected');
      if (bad) throw (bad as PromiseRejectedResult).reason;
    };
    const wait = async (p: Promise<unknown>, len: number) => {   // several share a flush; how many is bounded by memory
      p.catch(() => {});                                         // `arrived` reports it
      moving.push(p);
      if ((bytes += len) >= BATCH / 2 || moving.length >= 256) await arrived();
    };
    for await (const r of this.records(pack)) {
      if (r.type !== PUT) continue;
      puts.push(r.key);
      const here = this.index.get(r.key);
      if (here?.pack === pack && here.at === r.dataAt) await wait(this.move(r.key, here), r.len);
    }
    await arrived();
    // From memory, not from the file: a damaged header hides a tombstone, or a block whose data is still good.
    for (const [key, p] of this.index) if (p.pack === pack) await wait(this.move(key, p), p.len);
    for (const [key, g] of this.graves) if (g.tomb === pack) await wait(this.write(DEL, key, NONE, null), REC);
    await arrived();
    await fs.rm(this.pathOf(pack.id), { force: true });
    this.packs.delete(pack.id);
    pack.gone = true;
    await this.syncDir();                    // the dead puts are gone for good only now, and their tombstones with them
    for (const key of puts) {
      const g = this.graves.get(key);
      if (!g || --g.puts > 0) continue;
      if (g.tomb) g.tomb.dead += REC + key.length;
      this.graves.delete(key);
    }
  }

  private async move(key: Cid, from: Place): Promise<void> {
    const data = await this.read(from, 0, from.len);
    if (data === undefined) throw new Error(`cannot read ${key.slice(0, 12)}…`);
    if (data && crc32(data) === from.crc) await this.write(PUT, key, data, from);
    else if (this.index.get(key) === from) await this.drop(key, from);
  }

  // ── opening ────────────────────────────────────────────────────────────────

  private async load(): Promise<void> {
    const ids = (await fs.readdir(this.root)).map(n => PACK_NAME.exec(n)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
    const torn: Cid[] = [];
    for (const id of ids) {
      const newest = id === ids.at(-1), pack = this.adopt(id, (await fs.stat(this.pathOf(id)) as Stats).size, 0, null);
      const head = Buffer.alloc(HEAD);
      // A killed process may have left the newest pack, or its name, in memory only. Flushed before any copy in it is
      // claimed, or takes the place of an older one.
      if (newest) { await this.using(pack, fd => fd.datasync()); await this.syncDir(); }
      await this.using(pack, fd => fd.read(head, 0, HEAD, 0));
      const salt = crc32(head.subarray(0, HEAD - 4));
      if (!head.subarray(0, 8).equals(PACK_MAGIC) || head.readUInt32LE(HEAD - 4) !== salt) {
        if (!newest || pack.size > HEAD) throw new Error(`${this.pathOf(id)} is not a pack file, or its first ${HEAD} bytes are damaged. Nothing was changed`);
        this.packs.delete(id);                             // a crash while creating it: nothing was ever in it
        await this.release(pack);
        await fs.rm(this.pathOf(id));
        continue;
      }
      pack.salt = salt;
      let end = HEAD;
      for await (const r of this.records(pack)) {
        if (!pack.unread) pack.dead += r.at - end;           // unreadable is not proof that nothing is there
        end = r.end;
        // Two cases where a header may stand over data that never reached the disk: compaction's unflushed copy, whose
        // original is still there, and the newest pack's last flush.
        if (r.type === PUT && (this.index.has(r.key) || (newest && r.end > pack.size - BATCH))) {
          const data = await this.read({ pack, at: r.dataAt, len: r.len, crc: r.crc }, 0, r.len);
          if (data === null || (data && crc32(data) !== r.crc)) {
            this.bury(pack, r.key, r.len);
            torn.push(r.key);
            continue;
          }
        }
        this.apply(pack, r.type, r.key, r.dataAt, r.len, r.crc);
      }
      if (pack.unread) continue;                           // nothing cut off, nothing appended
      if (!newest) { pack.dead += pack.size - end; continue; }
      if (end < pack.size) {                               // so that appending starts at a record boundary
        this.o.log(`[Pack] ${id}: ${pack.size - end} unfinished bytes at the end removed`);
        await this.using(pack, fd => fd.truncate(end));
        pack.size = end;
      }
      this.active = pack;
    }
    for (const key of torn) if (!this.index.has(key)) await this.write(DEL, key, NONE, null);
    this.sweep();
  }

  /** Every readable record in order. A damaged stretch is searched for the next header that carries this pack's checksum. */
  private async *records(pack: Pack): AsyncGenerator<Rec> {
    const size = pack.size, buf = Buffer.allocUnsafe(REC + 128);
    let at = HEAD;
    while (at + REC < size) {
      const bytesRead = await this.peek(pack, buf, Math.min(buf.length, size - at), at);
      const r = parse(buf.subarray(0, bytesRead), pack.salt, at, size);
      if (r) { yield r; at = r.end; continue; }
      const next = await this.nextRecord(pack, at + 1, size);
      if (next < 0) return;
      this.o.log(`[Pack] ${pack.id}: skipped ${next - at} damaged bytes at ${at}`);
      at = next;
    }
  }

  private async nextRecord(pack: Pack, from: number, size: number): Promise<number> {
    const window = Buffer.allocUnsafe(1 << 20), magic = Buffer.alloc(4), overlap = REC + 128;
    magic.writeUInt32LE(REC_MAGIC);
    for (let at = from; at + REC < size; at += window.length - overlap) {
      const bytesRead = await this.peek(pack, window, Math.min(window.length, size - at), at);
      const w = window.subarray(0, bytesRead);
      for (let i = w.indexOf(magic); i >= 0; i = w.indexOf(magic, i + 1)) if (parse(w.subarray(i), pack.salt, at + i, size)) return at + i;
      if (bytesRead < window.length) break;
    }
    return -1;
  }

  /** Reads into `buf`; sectors the disk cannot give read as zeros, which are no record. */
  private async peek(pack: Pack, buf: Buffer, len: number, at: number): Promise<number> {
    const fd = await this.fd(pack), failed = (e: unknown) => { if ((e as NodeJS.ErrnoException).code !== 'EIO') throw e; pack.unread = true; };
    try { return (await fd.read(buf, 0, len, at)).bytesRead; } catch (e) { failed(e); }
    for (let n = 0; n < len;) {
      const step = Math.min(len - n, SECTOR - (at + n) % SECTOR);
      try { await fd.read(buf, n, step, at + n); } catch (e) { failed(e); buf.fill(0, n, n + step); }
      n += step;
    }
    return len;
  }

  // ── files ──────────────────────────────────────────────────────────────────

  private pathOf(id: number): string { return join(this.root, `${String(id).padStart(8, '0')}.pack`); }

  private async fd(pack: Pack): Promise<FileHandle> {
    pack.used = ++this.clock;
    if (pack.fd) return pack.fd;
    if (!pack.opening) {
      this.crowded(pack);                    // closes an idle one to make room
      this.files++;
      pack.opening = fs.open(this.pathOf(pack.id), 'r+').then(fd => { pack.fd = fd; pack.opening = null; return fd; }, e => { pack.opening = null; this.files--; throw e; });
    }
    return pack.opening;
  }

  /** Opening this pack must wait: `maxOpen` others are open and none of them is idle. */
  private crowded(pack: Pack): boolean {
    return !pack.fd && !pack.opening && pack !== this.active && !this.hasPlace();
  }

  /** Closes idle packs, least recently used first, until one more may be opened. false: too few are idle. */
  private hasPlace(): boolean {
    while (this.files - (this.active?.fd ? 1 : 0) >= Math.max(2, this.o.maxOpen)) {   // 2: compaction keeps one for long
      let idle: Pack | undefined;
      for (const p of this.packs.values()) if (p.fd && p !== this.active && p.users === 0 && !(idle && idle.used < p.used)) idle = p;
      if (!idle) return false;
      void this.release(idle);
    }
    return true;
  }

  /** The only way to use a pack that is not the active one: `fd` may close a pack nobody is counted on. */
  private async using<T>(pack: Pack, f: (fd: FileHandle) => Promise<T>): Promise<T> {
    // Counted only once its turn has come: a pack others merely wait for has to look idle, or nobody would ever get its place.
    while (this.crowded(pack)) await new Promise<void>(go => this.turns.push(go));
    pack.users++;
    try {
      return await f(await this.fd(pack));
    } finally {
      pack.users--;
      if (pack.gone) await this.release(pack);
      this.turns.shift()?.();
    }
  }

  private async release(pack: Pack): Promise<void> {
    if (pack.users > 0 || !pack.fd) return;
    const fd = pack.fd;
    pack.fd = null;
    this.files--;
    await fd.close().catch(() => {});
  }

  private syncDir(): Promise<void> { return syncDir(this.root); }

  private async lock(): Promise<void> {
    if (HELD.has(this.root)) throw new Error(`${this.root} is in use by this process`);
    HELD.add(this.root);
    const path = join(this.root, 'lock');
    try {
      const space = await fs.readlink('/proc/self/ns/pid').catch(() => '');   // which pid numbers ours belongs to; '' off Linux
      this.mine = `${process.pid} ${await born(process.pid)} ${space}`;
      for (let i = 0; i < 2; i++) {
        try {
          await fs.writeFile(path, this.mine, { flag: 'wx' });
          this.beating = setInterval(() => void this.beat(), BEAT_MS).unref();
          return;
        } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
        const was = await fs.readFile(path, 'utf8').catch(() => '');
        // Made a moment ago and still empty: its owner is about to write its pid. A power cut leaves an empty one too, but an old one.
        const age = Math.abs(Date.now() - ((await fs.stat(path).catch(() => null))?.mtimeMs ?? 0));
        if (!was && age < 5000) break;
        const [first, birth = '', theirs = ''] = was.split(' '), pid = Number(first);
        if (theirs && theirs !== space) {
          if (age < STALE_MS) throw new Error(`${this.root} is in use by another container, or was until ${Math.round(age / 1000)} s ago: free ${STALE_MS / 1000} s after its last sign of life`);
        } else if (pid !== process.pid && alive(pid) && (!birth || birth === await born(pid))) throw new Error(`${this.root} is in use by process ${pid}. If that is not a storage node, delete ${path}`);
        // Its owner is gone. Moved aside, not deleted: another process may have replaced it since we read it.
        const aside = `${path}.${process.pid}`;
        await fs.rename(path, aside).catch(() => {});
        if (await fs.readFile(aside, 'utf8').catch(() => was) !== was) { await fs.rename(aside, path); break; }
        await fs.rm(aside, { force: true });
      }
      throw new Error(`cannot lock ${this.root}: another process is opening it`);
    } catch (e) { HELD.delete(this.root); throw e; }
  }

  /** Shows the owner is alive. A node paused for longer than {@link STALE_MS} may find that another took over: then it must not write again. */
  private async beat(): Promise<void> {
    const path = join(this.root, 'lock');
    if (await fs.readFile(path, 'utf8').catch(() => this.mine) === this.mine) await fs.utimes(path, new Date(), new Date()).catch(() => {});
    else if (!this.closed) { this.closed = true; this.o.log(`[Pack] ${this.root} was taken over by another process: nothing more is written here`); }
  }

  /** Finishes what is queued, then closes. Reads after this miss. */
  close(): Promise<void> {
    this.closed = true;
    return this.closing ??= (async () => {
      while (this.pumping || this.compacting) { await this.pumping; await this.compacting; }
      this.index.clear();
      this.graves.clear();
      for (const p of this.packs.values()) { p.gone = true; await this.release(p); }
      clearInterval(this.beating);
      const path = join(this.root, 'lock');
      if (await fs.readFile(path, 'utf8').catch(() => '') === this.mine) await fs.rm(path, { force: true });
      HELD.delete(this.root);
    })();
  }
}

const unasked = (cid: Cid): Error => new Error(`PackBackend: block ${cid.slice(0, 12)}… is held but cannot be read now`);

function alive(pid: number): boolean {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Which process had this pid: after a reboot the number may belong to another. Linux only; '' elsewhere. */
async function born(pid: number): Promise<string> {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8'), boot = await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8');
    return `${boot.trim()}:${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`;
  } catch { return ''; }
}

/** magic u32 · type u8 · key length u8 · 0 u16 · data length u32 · data crc u32 · 0 u32 · header crc u32 (over the rest, the key and the pack's salt). */
function header(salt: number, type: number, key: Buffer, len: number, crc: number): Buffer {
  const h = Buffer.alloc(REC);
  h.writeUInt32LE(REC_MAGIC, 0); h.writeUInt8(type, 4); h.writeUInt8(key.length, 5);
  h.writeUInt32LE(len, 8); h.writeUInt32LE(crc, 12);
  h.writeUInt32LE(crc32(key, crc32(h.subarray(0, 20), salt)), 20);
  return h;
}

function parse(b: Buffer, salt: number, at: number, size: number): Rec | null {
  if (b.length < REC || b.readUInt32LE(0) !== REC_MAGIC) return null;
  const type = b.readUInt8(4), kl = b.readUInt8(5), len = b.readUInt32LE(8);
  if (b.length < REC + kl || (type !== PUT && type !== DEL)) return null;
  const key = b.subarray(REC, REC + kl);
  if (crc32(key, crc32(b.subarray(0, 20), salt)) !== b.readUInt32LE(20)) return null;
  const dataAt = at + REC + kl;
  if (dataAt + len > size) return null;                    // cut short
  return { type, key: key.toString('latin1'), at, dataAt, len, crc: b.readUInt32LE(12), end: dataAt + len };
}

async function writeAll(fd: FileHandle, parts: Uint8Array[], at: number): Promise<void> {
  for (let i = 0; i < parts.length; i += 1000) {           // under IOV_MAX
    const slice = parts.slice(i, i + 1000), want = slice.reduce((n, p) => n + p.length, 0);
    const { bytesWritten } = await fd.writev(slice, at);
    if (bytesWritten !== want) {                           // a short write: finish it plainly
      const rest = Buffer.concat(slice).subarray(bytesWritten);
      for (let n = 0; n < rest.length;) n += (await fd.write(rest, n, rest.length - n, at + bytesWritten + n)).bytesWritten;
    }
    at += want;
  }
}
