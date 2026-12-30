import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, fdatasyncSync, fsyncSync, openSync, readFileSync, renameSync, truncateSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { KeyValueStore } from '../network/kv.js';

/**
 * Keyed tables kept in memory and in two files: a snapshot plus a journal of absolute records, each durable before the
 * call that made it returns or resolves (research/2026-12-26/storage-node.md §6 step 6, the shape of space.ts).
 * Each flush ends in a commit line (length + hash of its records), so a crash inside the last flush, even one that
 * lost an earlier page of it, drops only that flush, which was never acknowledged; anything else unreadable stops
 * the open and changes nothing (S61). Damage to an acknowledged last flush looks the same, so what is dropped is
 * kept beside the journal (`.dropped`, the latest only), and an own chain is checked against the relays (head-check.ts). The journal names the snapshot it follows and its sequence numbers run without
 * gaps, so a missing or older snapshot stops the open instead of loading as less. Overwrites and deletes are folded
 * into a new snapshot once the journal outgrows it, so the files stay within twice the live data plus
 * {@link COMPACT_AT}. Files are mode 0600. A failed write breaks the journal for good and calls `onBroken`.
 */

export const COMPACT_AT = 64 * 1024;
/** Whether `value` may be stored under `table`/`key`; called on every record read back. */
export type Validate = (table: string, key: string, value: unknown) => boolean;
export interface JournalOptions {
  log?: (m: string) => void;
  /** Called once when a write fails: memory is then ahead of the disk, so a server should stop. */
  onBroken?: (e: Error) => void;
  /** Whether a journal with neither file may start empty (default true). */
  create?: boolean;
  /** Called once its files are open. */
  onOpen?: () => void;
}
type Line = [number, string, string, unknown];

export class Journal {
  private readonly tables = new Map<string, Map<string, unknown>>();
  private fd = -1;
  private seq = 0;
  private journalBytes = 0;
  private snapshotBytes = 0;
  private pending: string[] = [];
  private waiters: { ok: () => void; fail: (e: Error) => void }[] = [];
  private scheduled = false;
  private broken: Error | null = null;
  private readonly snapPath: string;
  private readonly logPath: string;
  private readonly log: (m: string) => void;

  private constructor(private readonly dir: string, name: string, private readonly validate: Validate, private readonly opts: JournalOptions) {
    this.snapPath = join(dir, `${name}.snap`);
    this.logPath = join(dir, `${name}.log`);
    this.log = opts.log ?? (() => {});
  }

  /** Reads both files back; throws, changing nothing, if any committed line does not parse or validate. */
  static open(dir: string, name: string, validate: Validate, opts: JournalOptions = {}): Journal {
    const j = new Journal(dir, name, validate, opts);
    if (j.load() === 'none') j.startLog();
    j.fd = openPrivate(j.logPath, 'a');
    syncDir(dir);
    opts.onOpen?.();
    return j;
  }

  get(table: string, key: string): unknown { return this.tables.get(table)?.get(key); }
  entries(table: string): IterableIterator<[string, unknown]> { return (this.tables.get(table) ?? new Map<string, unknown>()).entries(); }
  values(table: string): IterableIterator<unknown> { return (this.tables.get(table) ?? new Map()).values(); }

  /** Applied now; resolves once durable, flushed with every other put of the same turn. `undefined` deletes. */
  put(table: string, key: string, value: unknown): Promise<void> {
    let line: string;
    try { line = this.record(table, key, value); } catch (e) { return Promise.reject(e); }
    return new Promise((ok, fail) => {
      this.pending.push(line);
      this.waiters.push({ ok, fail });
      if (!this.scheduled) { this.scheduled = true; setImmediate(() => { this.scheduled = false; this.flush([]); }); }
    });
  }

  /** Applied and durable when it returns. */
  putNow(table: string, key: string, value: unknown): void { this.flush([this.record(table, key, value)], true); }

  /** Empties `tables`, durably; with `prefix`, only of the keys that begin with it. */
  clear(tables: readonly string[], prefix = ''): void {
    this.flush([], true);
    for (const t of tables) for (const k of this.tables.get(t)?.keys() ?? []) if (k.startsWith(prefix)) this.tables.get(t)!.delete(k);
    this.guard(() => this.compact());
  }

  close(): void {
    if (this.fd < 0) return;
    this.flush([]);
    closeSync(this.fd);
    this.fd = -1;
    this.broken ??= new Error('Journal: closed');
  }

  private record(table: string, key: string, value: unknown): string {
    if (this.broken) throw this.broken;
    const line: Line = [this.seq + 1, table, key, value === undefined ? null : value];
    // Checked going in as on the way back, so nothing is written that the next start would refuse.
    if (!validLine(line, this.validate)) throw new Error(`Journal: refused a record for ${table}`);
    // Encoded before applying: a value JSON cannot hold changes nothing.
    const text = encode(line) + '\n';
    this.seq++;
    this.apply(line);
    return text;
  }

  private apply([, table, key, value]: Line): void {
    let t = this.tables.get(table);
    if (value === null) { t?.delete(key); return; }
    if (!t) this.tables.set(table, t = new Map());
    t.set(key, value);
  }

  /** Writes what is pending plus `lines` as one committed batch, then settles the waiters. A failure breaks the journal. */
  private flush(lines: string[], rethrow = false): void {
    const text = this.pending.join('') + lines.join('');
    const waiters = this.waiters;
    this.pending = []; this.waiters = [];
    try {
      if (text) this.guard(() => {
        const buf = frameBatch(text);
        writeAll(this.fd, buf);
        fdatasyncSync(this.fd);
        this.journalBytes += buf.length;
        if (this.journalBytes > Math.max(COMPACT_AT, this.snapshotBytes)) this.compact();
      });
      for (const w of waiters) w.ok();
    } catch (e) {
      for (const w of waiters) w.fail(e as Error);
      if (rethrow) throw e;
    }
  }

  private guard(job: () => void): void {
    if (this.broken) throw this.broken;
    try { job(); } catch (e) {
      this.broken = new Error(`Journal ${this.logPath} could not be written; restart to read it back (${(e as Error).message})`);
      this.log(this.broken.message);
      this.opts.onBroken?.(this.broken);
      throw this.broken;
    }
  }

  /** Snapshot first, durably, then a fresh journal that names it: a crash between them replays records the snapshot has. */
  private compact(): void {
    const tmp = `${this.snapPath}.tmp`;
    const fd = openPrivate(tmp, 'w');
    let bytes = 0;
    try {
      let buf = JSON.stringify({ v: 1, seq: this.seq }) + '\n';
      const out = () => { const b = Buffer.from(buf); writeAll(fd, b); bytes += b.length; buf = ''; };
      for (const [table, rows] of this.tables) {
        for (const [key, value] of rows) {
          buf += encode([this.seq, table, key, value]) + '\n';
          if (buf.length > 1 << 20) out();
        }
      }
      out();
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, this.snapPath);
    syncDir(this.dir);
    // Closed first: Windows refuses to replace a file that is open.
    closeSync(this.fd);
    this.fd = -1;
    this.startLog();
    this.fd = openPrivate(this.logPath, 'a');
    this.snapshotBytes = bytes;
  }

  /** A journal holding only its header, written whole and renamed into place, so never torn. */
  private startLog(): void {
    const tmp = `${this.logPath}.tmp`;
    const fd = openPrivate(tmp, 'w');
    try { writeAll(fd, Buffer.from(JSON.stringify({ v: 1, from: this.seq }) + '\n')); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, this.logPath);
    syncDir(this.dir);
    this.journalBytes = 0;
  }

  private load(): 'none' | 'loaded' {
    const bad = (path: string, why: string) => new Error(`${path} is unreadable (${why}): restore it, or move it away to start without it. Nothing was changed`);
    const parse = (path: string, text: string, n: number): Line => {
      let v: unknown;
      try { v = decode(text); } catch { throw bad(path, `line ${n}`); }
      if (!validLine(v, this.validate)) throw bad(path, `line ${n}`);
      return v;
    };
    const snap = readOrNull(this.snapPath);
    const log = readOrNull(this.logPath);
    if (log === null) {
      if (snap === null && this.opts.create === false) throw new Error(`${this.logPath} is missing: restore it, or initialise a new data directory`);
      if (snap !== null) throw bad(this.logPath, 'missing');
      return 'none';
    }
    let from = 0;
    if (snap !== null) {
      // Written whole and renamed into place, so never torn.
      if (snap.length === 0 || snap[snap.length - 1] !== 0x0a) throw bad(this.snapPath, 'cut short');
      let n = 0;
      for (const [text] of lines(snap, 0, snap.length)) {
        if (n++ === 0) {
          const head = parseObject(text);
          if (head?.v !== 1 || !Number.isSafeInteger(head.seq)) throw bad(this.snapPath, 'not a snapshot');
          from = head.seq as number;
        } else {
          const l = parse(this.snapPath, text, n);
          if (l[3] === null) throw bad(this.snapPath, `line ${n}`);
          this.apply(l);
        }
      }
      this.seq = from;
      this.snapshotBytes = snap.length;
    }
    const headEnd = log.indexOf(0x0a) + 1;
    const head = headEnd > 0 ? parseObject(log.toString('utf8', 0, headEnd - 1)) : null;
    if (head?.v !== 1 || !Number.isSafeInteger(head.from) || (head.from as number) < 0) throw bad(this.logPath, 'not a journal');
    // A journal written after a snapshot this one does not reach: that snapshot is missing or an older copy.
    if ((head.from as number) > from) throw bad(this.snapPath, snap === null ? 'missing' : 'older than its journal');
    let next = (head.from as number) + 1;
    const end = log.lastIndexOf(0x0a) + 1;
    let batchStart = headEnd, batchLine = 2, kept = headEnd, n = 1;
    for (const [text, at, after] of lines(log, headEnd, end)) {
      n++;
      if (!text.startsWith('{"c":')) continue;
      const commit = parseObject(text);
      if (!commit || typeof commit.c !== 'string' || !Number.isSafeInteger(commit.n)) continue;
      const body = log.subarray(batchStart, at);
      if (body.length === commit.n && digest(body) === commit.c) {
        let m = batchLine;
        for (const [rec] of lines(log, batchStart, at)) {
          const l = parse(this.logPath, rec, m++);
          if (l[0] !== next++) throw bad(this.logPath, `line ${m - 1}, a record missing before it`);
          if (l[0] > from) { this.apply(l); this.seq = l[0]; }
        }
        kept = after;
      } else if (!(body.length === commit.n && after === end)) {
        // Only the last flush can have lost a page: every earlier one was synced before the next was written.
        throw bad(this.logPath, `line ${n}`);
      }
      batchStart = after; batchLine = n + 1;
    }
    // Behind a newer snapshot, a journal must reach it, as one cut off by a crash mid-compaction does: else it is an older copy.
    if ((head.from as number) < from && next - 1 < from) throw bad(this.logPath, 'older than its snapshot');
    // Cut only now that the rest has parsed; left in place, the next append would join it to the unfinished flush.
    if (kept < log.length) {
      const aside = `${this.logPath}.dropped`;
      const fd = openPrivate(aside, 'w');
      try { writeAll(fd, log.subarray(kept)); fsyncSync(fd); } finally { closeSync(fd); }
      this.log(`[Journal] dropped an unfinished last flush in ${this.logPath} (${log.length - kept} bytes, kept in ${aside})`);
      truncateSync(this.logPath, kept);
    }
    this.journalBytes = kept - headEnd;
    return 'loaded';
  }
}

/** The key-value store of a server node: one table in its own journal, each set durable before it returns. */
export class FileKv implements KeyValueStore {
  private constructor(private readonly j: Journal) {}
  static open(dir: string, opts?: JournalOptions): FileKv {
    return new FileKv(Journal.open(dir, 'kv', (t, _k, v) => t === 'kv' && typeof v === 'string', opts));
  }
  get(key: string): string | null { return (this.j.get('kv', key) as string | undefined) ?? null; }
  set(key: string, value: string): void { this.j.putNow('kv', key, value); }
  close(): void { this.j.close(); }
}

/** Records text as one flush: the records, then a commit line holding their length and hash. */
export function frameBatch(text: string): Buffer {
  const body = Buffer.from(text);
  return Buffer.concat([body, Buffer.from(JSON.stringify({ c: digest(body), n: body.length }) + '\n')]);
}

const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex').slice(0, 32);

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; }
}

function validLine(v: unknown, validate: Validate): v is Line {
  return Array.isArray(v) && v.length === 4 && Number.isSafeInteger(v[0]) && v[0] >= 1
    && typeof v[1] === 'string' && typeof v[2] === 'string' && v[2].length > 0
    && (v[3] === null || validate(v[1], v[2], v[3]));
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const renameKeys = (o: Record<string, unknown>, f: (k: string) => string) => Object.fromEntries(Object.entries(o).map(([k, v]) => [f(k), v]));

// Bytes travel as {"$b": base64}; a caller's own key starting with $ gets one more $, so no stored object reads back
// as bytes. The replacer reads the holder, since a Buffer's toJSON runs before it.
function encode(v: unknown): string {
  return JSON.stringify(v, function (this: Record<string, unknown>, k, val) {
    const raw = this[k];
    if (raw instanceof Uint8Array) return { $b: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64') };
    return isPlain(val) && Object.keys(val).some(x => x.startsWith('$')) ? renameKeys(val, x => x.startsWith('$') ? `$${x}` : x) : val;
  });
}

function decode(text: string): unknown {
  return JSON.parse(text, (_k, val) => {
    if (!isPlain(val)) return val;
    const keys = Object.keys(val);
    if (keys.length === 1 && keys[0] === '$b' && typeof val.$b === 'string') return new Uint8Array(Buffer.from(val.$b, 'base64'));
    return keys.some(x => x.startsWith('$')) ? renameKeys(val, x => x.startsWith('$') ? x.slice(1) : x) : val;
  });
}

function writeAll(fd: number, buf: Buffer): void {
  for (let at = 0; at < buf.length;) at += writeSync(fd, buf, at);
}

function openPrivate(path: string, flags: 'a' | 'w'): number {
  const fd = openSync(path, flags, 0o600);
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  return fd;
}

/** A new or renamed file's name is durable only once its directory is flushed. Windows has no such call. */
export function syncDir(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function readOrNull(path: string): Buffer | null {
  try { return readFileSync(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** Lines of `buf` from `start` to `end` (each just after a newline) with their bounds; never the whole buffer as one string. */
function* lines(buf: Buffer, start: number, end: number): Generator<[string, number, number]> {
  for (let at = start; at < end;) {
    const nl = buf.indexOf(0x0a, at);
    yield [buf.toString('utf8', at, nl), at, nl + 1];
    at = nl + 1;
  }
}
