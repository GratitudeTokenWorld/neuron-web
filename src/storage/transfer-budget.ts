import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { DEFAULT_CHUNK_SIZE } from '../engine/content/chunking.js';
import { syncDir } from './sync-dir.js';

/** The largest block an account is given: a full chunk, and room for what encrypting it adds (28 bytes, `manifest-codec.ts`). */
export const MAX_BLOCK_BYTES = DEFAULT_CHUNK_SIZE + 1024;

/**
 * A hard limit on what an operator's storage account can be charged for (D33): bytes downloaded and requests made in a
 * calendar period (UTC). Everything is counted BEFORE it is requested and handed back only when it is known not to have
 * been sent, so many readers at once cannot pass the limit together. HTTP headers are not counted.
 *
 * The file is written ahead: it always claims at least what has been used, so a crash over-counts (by at most
 * {@link stepOf} per crash) and never under-counts. It is one node's count: nodes sharing an account each need their
 * own file and their own share of the limit.
 */

export type Limit = number | 'unlimited';

/** Every field is required: no limit is something the operator writes down, never what an omission means. */
export interface BudgetLimits {
  period: 'day' | 'month';
  downloadBytes: Limit;
  /** GET and HEAD. Apart from `writes` so that readers can never use up what stores new blocks. */
  reads: Limit;
  /** PUT, LIST and DELETE: providers price the first two far above a read. A tenth of it and of `downloadBytes` is kept for the last two. */
  writes: Limit;
}

export interface Reservation {
  /** The bytes that really came. Call only when the whole answer was read: an unfinished one stays counted in full. */
  settle(bytes: number): void;
}

/** What `S3Backend` asks before every request. Rejects when the request must not be sent. */
export interface TransferMeter {
  reserve(kind: RequestKind, downloadBytes: number): Promise<Reservation>;
}

/**
 * `upkeep`: listing and deleting. Counted as writes, but readers and uploads cannot use up what is kept for them.
 * `root`: reading a leased file's manifest, a few KB. Counted as a read, and served from what is kept once readers have
 * used up the rest: owners check a holder by it, and one that cannot answer is dropped after two checks (D33.3).
 */
export type RequestKind = 'read' | 'write' | 'upkeep' | 'root';

/** Counts nothing and refuses nothing. For tests and tools; a node uses a {@link TransferBudget}, which still counts when unlimited. */
export const UNMETERED: TransferMeter = { reserve: async () => ({ settle() {} }) };

type Counter = 'downloadBytes' | 'reads' | 'writes';
type Counts = Record<Counter, number>;
const COUNTERS: Counter[] = ['downloadBytes', 'reads', 'writes'];

export class BudgetExceededError extends Error {
  override readonly name = 'BudgetExceededError';
  constructor(readonly counter: Counter, readonly resetsAt: number) {
    super(`storage account limit reached (${counter}); it resets at ${new Date(resetsAt).toISOString()}`);
  }
}

export interface BudgetState {
  period: 'day' | 'month';
  startedAt: number;
  resetsAt: number;
  /** Requests in flight are inside `used` at their largest possible size. `blocked`: the largest block, or one more request, would be refused. */
  downloadBytes: { used: number; limit: Limit; blocked: boolean };
  reads: { used: number; limit: Limit; blocked: boolean };
  writes: { used: number; limit: Limit; blocked: boolean };
  /** Remote reads have stopped (downloads or read requests are used up). */
  readsBlocked: boolean;
  /** Requests refused since this process started or the period began. */
  refused: number;
  /** The part of `used` claimed before a crash and possibly never spent. */
  uncertain: Counts;
}

/** `prev`: the period left behind when the clock last moved into a new one, while the clock may still come back to it. */
interface Stored { v: 1; owner: string; period: 'day' | 'month'; start: number; counted: Counts; claimed: Counts; uncertain: Counts; prev?: { start: number; counted: Counts } }
interface Prev { start: number; used: Counts; claimed: Counts }

export interface BudgetOptions {
  now?: () => number;
  /** The largest single download. A limit below it could never serve a full block, so it is refused at start. */
  blockBytes?: number;
  /** The part of each limit only listing and deleting may use: without a listing a restarted node can do nothing. */
  upkeep?: { downloadBytes: number; writes: number };
}

/** Two pages of a listing at their largest (`s3-backend.ts`). */
const UPKEEP_BYTES = 4 * 1024 * 1024;

const zero = (): Counts => ({ downloadBytes: 0, reads: 0, writes: 0 });

export class TransferBudget implements TransferMeter {
  private readonly owner = randomBytes(8).toString('hex');
  private readonly now: () => number;
  private readonly blockBytes: number;
  private readonly kept = zero();
  private start = 0;
  private used = zero();
  /** What the file on disk claims for this period; `used` may not pass it before the file is rewritten. */
  private claimed = zero();
  private uncertain = zero();
  /**
   * The period before this one. A clock stepped forward into this period and back (NTP, a board without a clock) must
   * not open a second limit: while the clock is behind `start`, every request must fit this one too. Replaced at each roll.
   */
  private prev: Prev | null = null;
  private refused = 0;
  private saving: Promise<void> | null = null;
  private closed = false;
  /** Our first write has taken the file over. */
  private opened = false;

  private constructor(private readonly file: string, private readonly limits: BudgetLimits, o: BudgetOptions) {
    this.now = o.now ?? Date.now;
    this.blockBytes = o.blockBytes ?? MAX_BLOCK_BYTES;
    if (limits?.period !== 'day' && limits?.period !== 'month') throw new Error('TransferBudget: period must be day or month');
    for (const c of COUNTERS) {
      const l = limits[c];
      if (l !== 'unlimited' && !(Number.isSafeInteger(l) && l >= 0)) {
        throw new Error(`TransferBudget: ${c} needs a limit, or the word 'unlimited'`);
      }
    }
    const d = limits.downloadBytes;
    if (d !== 'unlimited' && d > 0 && d < this.blockBytes) {
      throw new Error(`TransferBudget: a download limit of ${d} bytes is below one block (${this.blockBytes})`);
    }
    if (limits.reads !== 'unlimited') this.kept.reads = Math.floor(limits.reads / 20);   // for roots alone
    for (const c of ['downloadBytes', 'writes'] as const) {
      const l = limits[c];
      if (l !== 'unlimited') this.kept[c] = o.upkeep?.[c] ?? Math.min(Math.floor(l / 2), Math.max(Math.ceil(l / 10), c === 'downloadBytes' ? UPKEEP_BYTES : 0));
    }
  }

  /** No file = nothing used yet. A file that cannot be read stops here: starting from zero would hand out the limit twice. */
  static async open(file: string, limits: BudgetLimits, options: BudgetOptions = {}): Promise<TransferBudget> {
    const b = new TransferBudget(file, limits, options);
    b.start = periodStart(b.now(), limits.period);
    const s = await readState(file);
    if (s) {
      // A clock set back must not open a fresh period, so only a period that has ENDED is left behind.
      const over = b.now() >= periodEnd(s.start, s.period);
      if (!over) {
        if (s.period === limits.period) b.start = s.start;
        b.used = { ...s.claimed };
        for (const c of COUNTERS) b.uncertain[c] = s.uncertain[c] + s.claimed[c] - s.counted[c];
        if (s.prev && s.period === limits.period) b.prev = { start: s.prev.start, used: { ...s.prev.counted }, claimed: { ...s.prev.counted } };
      } else if (s.period === limits.period) {
        b.prev = { start: s.start, used: { ...s.claimed }, claimed: { ...s.claimed } };
      }
    }
    await fs.mkdir(dirname(file), { recursive: true });
    await b.write({ ...b.used });
    await b.sweep();
    return b;
  }

  async reserve(kind: RequestKind, downloadBytes: number): Promise<Reservation> {
    if (this.closed) throw new Error('TransferBudget: closed');
    if (!(Number.isSafeInteger(downloadBytes) && downloadBytes >= 0)) throw new Error('TransferBudget: invalid size');
    this.roll();
    const ask = zero();
    ask[kind === 'read' || kind === 'root' ? 'reads' : 'writes'] = 1;
    ask.downloadBytes = downloadBytes;
    const prev = this.behind();
    for (const c of COUNTERS) {
      const limit = this.limits[c];
      if (ask[c] === 0 || limit === 'unlimited') continue;
      // Roots leave half of the kept downloads, or a restart could not list the account.
      const room = limit - (kind === 'upkeep' ? 0 : kind === 'root' ? (c === 'reads' ? 0 : Math.ceil(this.kept[c] / 2)) : this.kept[c]);
      if (this.used[c] + ask[c] > room || (prev && prev.used[c] + ask[c] > room)) {
        this.refused++;
        throw new BudgetExceededError(c, this.used[c] + ask[c] > room ? periodEnd(this.start, this.limits.period) : this.start);
      }
    }
    // Counted before the first await, so requests made together each see the others.
    const start = this.start;
    this.add(ask, 1);
    if (prev) for (const c of COUNTERS) prev.used[c] += ask[c];
    try {
      await this.cover();
    } catch (e) {
      if (this.start === start) this.add(ask, -1);
      if (prev && this.prev === prev) for (const c of COUNTERS) prev.used[c] -= ask[c];
      throw e;
    }
    if (this.start !== start) return this.reserve(kind, downloadBytes);   // the period ended while the file was written
    let open = true;
    return {
      settle: (bytes) => {
        if (!open) return;
        open = false;
        // More than was reserved is possible only when an account sends more than it announced; it counts too.
        if (this.start === start) this.used.downloadBytes += bytes - downloadBytes;
        if (prev && this.prev === prev) prev.used.downloadBytes += bytes - downloadBytes;
      },
    };
  }

  state(): BudgetState {
    this.roll();
    const prev = this.behind();
    const row = (c: Counter, need: number) => {
      const limit = this.limits[c];
      const over = (used: number) => limit !== 'unlimited' && used + need > limit - this.kept[c];
      return { used: this.used[c], limit, blocked: over(this.used[c]) || (prev !== null && over(prev.used[c])) };
    };
    const downloadBytes = row('downloadBytes', this.blockBytes), reads = row('reads', 1), writes = row('writes', 1);
    return {
      period: this.limits.period, startedAt: this.start, resetsAt: periodEnd(this.start, this.limits.period),
      downloadBytes, reads, writes, readsBlocked: downloadBytes.blocked || reads.blocked,
      refused: this.refused, uncertain: { ...this.uncertain },
    };
  }

  /** Writes the exact count and refuses everything after. A request still open stays counted at its largest size. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.saving?.catch(() => {});
    this.roll();
    await this.write({ ...this.used });
  }

  private add(n: Counts, sign: 1 | -1): void {
    for (const c of COUNTERS) this.used[c] += sign * n[c];
  }

  /** The period before, while the clock is behind this one's start. */
  private behind(): Prev | null {
    return this.prev && this.now() < this.start ? this.prev : null;
  }

  private roll(): void {
    if (this.now() < periodEnd(this.start, this.limits.period)) return;
    // What the file claims for the period left behind covers it until the next write.
    this.prev = { start: this.start, used: { ...this.used }, claimed: { ...this.claimed } };
    this.start = periodStart(this.now(), this.limits.period);
    this.used = zero();
    this.claimed = zero();
    this.uncertain = zero();
    this.refused = 0;
  }

  private async cover(): Promise<void> {
    while (COUNTERS.some(c => this.used[c] > this.claimed[c] || (this.prev !== null && this.prev.used[c] > this.prev.claimed[c]))) {
      if (this.closed) throw new Error('TransferBudget: closed');   // `close` writes the file last, and alone
      this.saving ??= this.write(this.ahead()).finally(() => { this.saving = null; });
      await this.saving;
    }
  }

  /** Claim a step past what is used, so that one file write covers many requests. */
  private ahead(): Counts {
    const out = zero();
    for (const c of COUNTERS) {
      const limit = this.limits[c];
      const want = this.used[c] + this.stepOf(c);
      out[c] = limit === 'unlimited' ? want : Math.max(this.used[c], Math.min(limit, want));
    }
    return out;
  }

  /** 1% of the limit (at least one block): the most a crash can over-count, against one file write per hundredth of the limit. */
  private stepOf(c: Counter): number {
    const limit = this.limits[c];
    const least = c === 'downloadBytes' ? this.blockBytes : 1;
    if (limit === 'unlimited') return c === 'downloadBytes' ? Math.max(least, 2 ** 30) : 1000;
    return Math.max(least, Math.ceil(limit / 100));
  }

  private async write(claimed: Counts): Promise<void> {
    const start = this.start;
    const prev = this.prev, prevCounted = prev ? { ...prev.used } : undefined;
    const s: Stored = {
      v: 1, owner: this.owner, period: this.limits.period, start,
      counted: { ...this.used }, claimed, uncertain: { ...this.uncertain },
      ...(prev ? { prev: { start: prev.start, counted: prevCounted! } } : {}),
    };
    // Two processes on one file would each spend the whole limit. The later one owns it; the earlier stops here.
    const there = await readState(this.file);
    if (there && this.opened && there.owner !== this.owner) throw new Error(`TransferBudget: ${this.file} is in use by another process`);
    const tmp = `${this.file}.${this.owner}.tmp`;
    try {
      const fh = await fs.open(tmp, 'w', 0o600);
      try { await fh.writeFile(JSON.stringify(s)); await fh.sync(); } finally { await fh.close(); }
      await fs.rename(tmp, this.file);
    } catch (e) { await fs.rm(tmp, { force: true }).catch(() => {}); throw e; }
    this.opened = true;
    await syncDir(dirname(this.file));       // or a power cut could bring back the lower claim
    if (this.start === start) this.claimed = claimed;
    if (prev) prev.claimed = prevCounted!;
  }

  /** Removes what killed processes left: the file is ours now, so no other process has a use for its temporary one. */
  private async sweep(): Promise<void> {
    const dir = dirname(this.file), start = `${basename(this.file)}.`;
    for (const n of await fs.readdir(dir).catch(() => [])) {
      if (n.startsWith(start) && /^[0-9a-f]{16}\.tmp$/.test(n.slice(start.length))) await fs.rm(join(dir, n), { force: true }).catch(() => {});
    }
  }
}

async function readState(file: string): Promise<Stored | null> {
  let text: string;
  try { text = await fs.readFile(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  let s: Partial<Stored> | null = null;
  try { s = JSON.parse(text) as Partial<Stored>; } catch { /* refused below */ }
  const counts = (v: unknown): boolean => COUNTERS.every(c => {
    const n = (v as Counts | undefined)?.[c];
    return Number.isSafeInteger(n) && n! >= 0;
  });
  if (!s || s.v !== 1 || (s.period !== 'day' && s.period !== 'month') || !Number.isSafeInteger(s.start)
    || !counts(s.counted) || !counts(s.claimed) || !counts(s.uncertain)
    || (s.prev !== undefined && !(Number.isSafeInteger(s.prev?.start) && counts(s.prev?.counted)))) {
    throw new Error(`TransferBudget: ${file} is unreadable; move it away only if the account's usage may start from zero`);
  }
  return s as Stored;
}

function periodStart(at: number, period: 'day' | 'month'): number {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), period === 'day' ? d.getUTCDate() : 1);
}

function periodEnd(start: number, period: 'day' | 'month'): number {
  const d = new Date(start);
  return period === 'day'
    ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
    : Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

const UNITS: Record<string, number> = { '': 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 };

/**
 * `S3_LIMIT_DOWNLOAD` (`500GB`), `S3_LIMIT_READS`, `S3_LIMIT_WRITES` (counts), each a number or `unlimited`, and
 * `S3_LIMIT_PERIOD` (`month`, the default and the billing cycle, or `day`). A missing limit is an error that names it.
 */
export function budgetLimitsFromEnv(env: Record<string, string | undefined> = process.env): BudgetLimits {
  const read = (name: string, units: boolean): Limit => {
    const v = env[name]?.trim();
    if (!v) throw new Error(`${name} is not set: give a limit, or 'unlimited' to accept any charge`);
    return parseLimit(name, v, units);
  };
  const period = env.S3_LIMIT_PERIOD?.trim() || 'month';
  if (period !== 'day' && period !== 'month') throw new Error('S3_LIMIT_PERIOD must be day or month');
  return {
    period, downloadBytes: read('S3_LIMIT_DOWNLOAD', true),
    reads: read('S3_LIMIT_READS', false), writes: read('S3_LIMIT_WRITES', false),
  };
}

/**
 * One limit as an operator writes it: a whole number, with `units` also `500GB` and the like, or the word `unlimited`.
 * Throws naming `name`; there is no default.
 */
export function parseLimit(name: string, value: string | number, units: boolean): Limit {
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value >= 0) return value;
  } else {
    const v = value.trim();
    if (v.toLowerCase() === 'unlimited') return 'unlimited';
    const m = /^(\d+(?:\.\d+)?)\s*([KMGT]B)?$/i.exec(v);
    const n = m && (units || !m[2]) ? Math.floor(Number(m[1]) * UNITS[(m[2] ?? '').toUpperCase()]!) : NaN;
    if (Number.isSafeInteger(n)) return n;
  }
  throw new Error(`${name} is not a whole number${units ? ' (or such as 500GB)' : ''} or 'unlimited'`);
}
