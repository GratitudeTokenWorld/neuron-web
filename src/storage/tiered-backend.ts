import { createHash } from 'node:crypto';
import type { BlockBackend } from '../engine/content/backend.js';
import type { Cid } from '../engine/content/cid.js';
import { RemoteError } from './s3-backend.js';
import { BudgetExceededError } from './transfer-budget.js';

/**
 * A local disk in front of a storage account (D33): the account holds every block, the disk a bounded copy of the ones
 * people read. What each call may claim:
 *
 * - `put` resolves only when the ACCOUNT has the block. The local copy can be evicted, so alone it is not a copy.
 * - `has`, `list` and `bytesUsed` answer from the account's own listing, kept up to date by what this node writes, deletes
 *   and finds missing. They mean "held", not "reachable now", so they cost no request and an outage changes nothing.
 *   Before the first listing has succeeded they throw rather than answer "no" (`has` still says yes to a local block).
 * - `get` returns undefined only for a block that is not held. An unreachable account, a used-up budget or too many
 *   readers throw {@link TierUnavailableError}: none of them says the block is gone.
 * - `delete` drops the local copy, then the account's, and forgets the block only after both. If either fails it throws
 *   and the block still counts as held, so repeating the call finishes it.
 *
 * Bytes returned may be shared by several readers: do not change them. The local backend must be the tier's alone.
 */

/** What the tier needs of an account: every method throws when it got no answer. `S3Backend` is one. */
export interface RemoteStore {
  read(cid: Cid, size: number, root?: boolean): Promise<Uint8Array | undefined>;
  /** Bytes [start, end), inside the object. Optional: without it a range costs the whole block. */
  readRange?(cid: Cid, start: number, end: number): Promise<Uint8Array | undefined>;
  write(cid: Cid, bytes: Uint8Array): Promise<void>;
  remove(cid: Cid): Promise<void>;
  entries(): Promise<{ cid: Cid; size: number }[]>;
}

export class TierUnavailableError extends Error {
  override readonly name = 'TierUnavailableError';
  constructor(message: string, readonly reason: 'unreachable' | 'budget' | 'busy' | 'local') {
    super(`TieredBackend: ${message}`);
  }
}

export interface TieredOptions {
  /** Most bytes the local tier holds, a block under {@link SMALL} counted as that much. A choice of the operator's, so it has no default. */
  localBytes: number;
  /** Downloads at once. With the largest block this bounds the memory cold reads can take. */
  maxDownloads?: number;
  /** Different cold blocks waiting for a download slot; past it a read is refused at once. */
  maxWaiting?: number;
  /** Check local blocks against their hash, or a damaged local copy hides the good one. Off only for a backend with its own checksum. */
  verifyLocal?: boolean;
  /** Wait before asking again for a block the account said it lacks or sent damaged; the second such answer is believed. */
  confirmMs?: number;
  /** Is `cid` the manifest of a file held for someone? Read from the account even once readers have used up its limit (transfer-budget.ts `root`). */
  isRoot?: (cid: Cid) => boolean;
  /** Milliseconds, only ever compared with itself. */
  now?: () => number;
  log?: (m: string) => void;
}

export interface TierState {
  /** false: the account has not been listed yet, so the figures about it are not known. */
  listed: boolean;
  remote: { blocks: number; bytes: number } | null;
  local: { blocks: number; bytes: number; limit: number };
  /** Local blocks the account does not have. Never evicted: this may be the last copy. A `put` uploads one again. */
  localOnly: number;
  /** Blocks for which the account returned other bytes. Not held; a `put` replaces them. */
  damaged: number;
  downloading: number;
  waiting: number;
  /** Failures in a row; 0 after any success. */
  failures: number;
}

/**
 * `askAgainAt`: the account gave a wrong answer or none for this block once. `refusals`: it refused this one so many
 * times in a row, which says nothing about whether it has it; no reader asks again before `retryAt`.
 */
interface Entry { size: number; damaged?: boolean; leaving?: boolean; askAgainAt?: number; refusals?: number; retryAt?: number; rangeBytes?: number }
interface InHand { bytes: Promise<Uint8Array | undefined>; done: Promise<void> }

const FREE_FAILURES = 3;
const MAX_PAUSE_MS = 60_000;
/** Share of the local blocks a second read can protect; the rest is always open to new ones. */
const HOT_SHARE = 0.8;
/** What a block costs in memory, and on disk beside its data, however few bytes it has. */
const SMALL = 512;
/** Longest range asked of the account on its own; a longer one fetches the block, which is then kept on the local disk. */
const DIRECT_RANGE = 64 * 1024;
/** Largest manifest read from what the budget keeps for roots: anyone can lease a file whose "manifest" is a whole large block. */
const MAX_ROOT = 64 * 1024;

interface Ranged { getRange(cid: Cid, start: number, end: number): Promise<Uint8Array | undefined> }

export class TieredBackend implements BlockBackend {
  /** What the account holds. Removed by `delete`, by the account saying "no such object", and by a listing without it. */
  private remote = new Map<Cid, Entry>();
  private remoteBytes = 0;
  /**
   * Local copies, oldest read first; removed by eviction, `delete` and a failed local read. A new block enters `cold`
   * and only a second read moves it to `hot`, so one reader going through every block once cannot push out popular ones.
   */
  private readonly cold = new Map<Cid, true>();
  private readonly hot = new Map<Cid, true>();
  /** Local copies the account lacks, with their sizes (0: not readable yet, so not known). Removed by `put`, `delete`, and a listing that has them. */
  private readonly localOnly = new Map<Cid, number>();
  /** Blocks whose bytes are in memory or on their way, so that all their readers share one download. Removed once the local copy is written or skipped. */
  private readonly inHand = new Map<Cid, InHand>();
  /** Local reads under way, shared by everyone who asks meanwhile. Removed when they end. */
  private readonly reading = new Map<Cid, Promise<Uint8Array | 'kept' | undefined>>();
  /** Blocks a failed `put` may have left in the account, with the number of the last listing then. Removed by `put`, `delete`, and a listing begun later. */
  private readonly unsure = new Map<Cid, number>();
  private listings = 0;
  /** Tail of the writes to one block. Removed when the last of them ends. */
  private readonly writing = new Map<Cid, Promise<unknown>>();
  /** One change to the local tier at a time: room made for a block is not taken by another. */
  private localTail: Promise<unknown> = Promise.resolve();
  /** What changed while a listing ran. Lives as long as that listing. */
  private journal: Map<Cid, Entry | null> | null = null;
  private listed = false;
  private listing: Promise<void> | null = null;
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  private failures = 0;
  private pauseUntil = 0;
  private readonly o: Required<TieredOptions>;

  private constructor(private readonly local: BlockBackend, private readonly account: RemoteStore, o: TieredOptions) {
    if (!(Number.isSafeInteger(o.localBytes) && o.localBytes >= 0)) throw new Error('TieredBackend: localBytes is required');
    this.o = { maxDownloads: 8, maxWaiting: 256, verifyLocal: true, confirmMs: 60_000, isRoot: () => false, now: () => performance.now(), log: () => {}, ...o };
  }

  /** Local blocks are served at once; the account is listed meanwhile, and again on demand until it answers. */
  static async open(local: BlockBackend, account: RemoteStore, options: TieredOptions): Promise<TieredBackend> {
    const t = new TieredBackend(local, account, options);
    for (const cid of await local.list()) t.cold.set(cid, true);
    void t.relist().catch(() => {});
    return t;
  }

  // ── BlockBackend ─────────────────────────────────────────────────────────

  async has(cid: Cid): Promise<boolean> {
    if (this.isLocal(cid)) return true;
    await this.known();
    return this.isLocal(cid) || this.good(cid) !== undefined;
  }

  async list(): Promise<Cid[]> {
    await this.known();
    const out = [...this.localOnly.keys()];
    for (const [cid, e] of this.remote) if (!e.damaged) out.push(cid);
    return out;
  }

  /** Bytes held for the network, each block once, whichever tier it is on. */
  async bytesUsed(): Promise<number> {
    await this.known();
    let n = this.remoteBytes;
    for (const size of this.localOnly.values()) n += size;
    return n;
  }

  async get(cid: Cid): Promise<Uint8Array | undefined> {
    // Each round either returns, or has removed what stopped it (a failed local copy) or waited for the listing.
    let unreadable = false;
    for (let round = 0; round < 4; round++) {
      if (this.isLocal(cid) && !unreadable) {
        const bytes = await this.readLocal(cid);
        if (bytes === 'kept') unreadable = true;
        else if (bytes) return bytes;
      } else if (!this.listed) {
        await this.known();
      } else {
        const entry = this.good(cid);
        if (!entry && this.isLocal(cid)) break;
        if (!entry) return undefined;
        return (this.inHand.get(cid) ?? this.download(cid, entry)).bytes;
      }
    }
    throw new TierUnavailableError(`block ${short(cid)} cannot be read from the local disk`, 'local');
  }

  /** The block's size; undefined when it is not held. Throws as `has` does before the first listing. */
  async sizeOf(cid: Cid): Promise<number | undefined> {
    if (!this.isLocal(cid)) await this.known();
    const size = this.good(cid)?.size ?? this.localOnly.get(cid);
    if (size) return size;
    return this.isLocal(cid) ? (await this.get(cid))?.length : size;
  }

  /**
   * Bytes [start, end) of a block, clipped to it. A short range of a block not on the local disk is asked of the account
   * alone, so a 16 KB probe costs 16 KB, not the block. NOT checked against the hash: the reader checks what it asked for.
   */
  async getRange(cid: Cid, start: number, end: number): Promise<Uint8Array | undefined> {
    const local = this.local as Partial<Ranged>;
    if (this.isLocal(cid) && local.getRange) {
      const bytes = await local.getRange.call(this.local, cid, start, end).catch(() => undefined);
      if (bytes) { this.touch(cid); return bytes; }
    } else if (!this.isLocal(cid) && !this.inHand.has(cid) && this.account.readRange) {
      await this.known();
      const entry = this.good(cid);
      if (!entry) { if (!this.isLocal(cid)) return undefined; }
      else {
        const from = Math.max(0, Math.min(entry.size, start)), to = Math.max(from, Math.min(entry.size, end));
        if (to === from) return new Uint8Array(0);
        // Once ranges would cost as much as the block, it is fetched and kept instead: never over twice the cheaper way.
        const whole = (entry.rangeBytes ?? 0) + to - from >= entry.size && entry.size <= this.o.localBytes;
        if (to - from <= DIRECT_RANGE && !whole) return this.readRange(cid, entry, from, to);
      }
    }
    return (await this.get(cid))?.subarray(start, end);
  }

  /** One range from the account, under the same download slots, pauses and per-block waits as a whole read. */
  private async readRange(cid: Cid, entry: Entry, from: number, to: number): Promise<Uint8Array> {
    this.mayAsk(cid, entry);
    this.checkBusy();
    await this.takeSlot();
    try {
      this.checkPause();   // again, outside the catch: a pause is not one more failure
      let bytes: Uint8Array | undefined;
      try { bytes = await this.account.readRange!(cid, from, to); } catch (e) {
        if (e instanceof RemoteError && e.reason === 'refused') this.refused(entry, e);
        else if (!(e instanceof RemoteError && e.reason === 'wrong-answer')) this.failed(e);
        throw unavailable(e);
      }
      this.failures = 0;
      entry.refusals = entry.retryAt = undefined;
      if (bytes) { entry.rangeBytes = (entry.rangeBytes ?? 0) + bytes.length; return bytes; }
    } finally {
      this.freeSlot();
    }
    throw suspect(cid);   // one "no such object" is not believed: the whole-block read confirms a loss
  }

  put(cid: Cid, bytes: Uint8Array): Promise<number> {
    return this.exclusive(cid, async () => {
      await this.known();
      const had = this.good(cid);
      if (had && had.askAgainAt === undefined) return 0;     // else the account has just denied having it: these bytes repair it
      if (hashOf(bytes) !== cid) throw new Error(`TieredBackend: the bytes given for ${short(cid)} are not that block`);
      await this.account.write(cid, bytes).catch((e) => {
        if (e instanceof RangeError) throw e;     // too large for it, now and later
        if (mayHaveArrived(e)) this.unsure.set(cid, this.listings);
        throw unavailable(e);
      });
      this.unsure.delete(cid);
      const size = bytes.length;
      const alone = this.localOnly.delete(cid);   // held already, on the disk alone: nothing added
      const again = alone || had !== undefined;
      const entry: Entry = { size };
      if (alone) this.cold.set(cid, true);
      this.record(cid, entry);
      // Readers arriving before the local copy is written share these bytes instead of downloading them back.
      await this.hold(cid, entry, Promise.resolve(bytes)).done;
      return again ? 0 : size;
    });
  }

  delete(cid: Cid): Promise<number> {
    return this.exclusive(cid, async () => {
      await this.known();
      const entry = this.remote.get(cid);
      const alone = this.localOnly.get(cid), unsure = this.unsure.has(cid);
      if (!entry && alone === undefined && !unsure) return 0;
      if (entry) entry.leaving = true;   // a download under way must not put the local copy back
      try {
        await this.onLocal(() => this.dropLocal(cid)).catch((e: Error) => { throw new TierUnavailableError(e.message, 'local'); });
        if (entry || unsure) await this.account.remove(cid);
      } catch (e) {
        if (entry) entry.leaving = false;
        throw unavailable(e);
      }
      this.unsure.delete(cid);
      if (entry || unsure) this.record(cid, null);
      if (!entry) return alone ?? 0;
      return alone ?? (entry.damaged ? 0 : entry.size);
    });
  }

  /**
   * The caller's own durable record says the account holds `cid` at `size`, and the listing lacks it or gives another
   * size. A listing may lag, end early or be altered on its way, so it alone never makes a block lost: the block is held
   * as recorded, and its reads decide, as for any block (two "no such object" or wrong answers, `confirmMs` apart).
   * Sends nothing. A block on the local disk alone is left as the listing found it.
   */
  async vouch(cid: Cid, size: number): Promise<void> {
    if (!(Number.isSafeInteger(size) && size >= 0)) throw new Error('TieredBackend: bad size');
    await this.known();
    if (this.localOnly.has(cid)) return;
    const e = this.remote.get(cid);
    if (e && !e.damaged && e.size === size) return;
    this.o.log(`[Tier] the account's listing ${e ? `gives block ${short(cid)} ${e.size} bytes, not ${size}` : `lacks block ${short(cid)}`}: held as recorded until its reads tell`);
    this.record(cid, { size });
  }

  // ── for the operator ─────────────────────────────────────────────────────

  /** List the account again: after other tools changed the bucket, or to check that it still holds everything. */
  async refresh(): Promise<void> {
    await this.relist();
  }

  async state(): Promise<TierState> {
    let damaged = 0;
    for (const e of this.remote.values()) if (e.damaged) damaged++;
    return {
      listed: this.listed,
      remote: this.listed ? { blocks: this.remote.size - damaged, bytes: this.remoteBytes } : null,
      local: {
        blocks: this.localBlocks(), bytes: await this.local.bytesUsed(), limit: this.o.localBytes,
      },
      localOnly: this.localOnly.size, damaged,
      downloading: this.running, waiting: this.waiting.length, failures: this.failures,
    };
  }

  /** Resolves when nothing is under way. Await it before closing the local backend, which stays the caller's. */
  async idle(): Promise<void> {
    while (this.listing || this.inHand.size || this.writing.size) {
      await Promise.allSettled([this.listing, ...[...this.inHand.values()].map(h => h.done), ...this.writing.values()]);
    }
    await this.localTail;
  }

  // ── the account's listing ────────────────────────────────────────────────

  private good(cid: Cid): Entry | undefined {
    const e = this.remote.get(cid);
    return e && !e.damaged ? e : undefined;
  }

  private record(cid: Cid, entry: Entry | null): void {
    this.remoteBytes -= this.good(cid)?.size ?? 0;
    if (entry) { this.remote.set(cid, entry); if (!entry.damaged) this.remoteBytes += entry.size; } else this.remote.delete(cid);
    this.journal?.set(cid, entry);
  }

  private async known(): Promise<void> {
    if (this.listed) return;
    if (!this.listing) this.checkPause();
    await this.relist();
  }

  private relist(): Promise<void> {
    return this.listing ??= this.readListing().finally(() => { this.listing = null; });
  }

  private async readListing(): Promise<void> {
    const journal = this.journal = new Map<Cid, Entry | null>();
    const listing = ++this.listings;
    let found: { cid: Cid; size: number }[];
    try {
      found = await this.account.entries();
      this.failures = 0;
    } catch (e) {
      this.failed(e);
      this.o.log(`[Tier] the account could not be listed: ${unavailable(e).message}`);
      throw unavailable(e);
    } finally {
      this.journal = null;
    }
    const next = new Map<Cid, Entry>();
    for (const { cid, size } of found) {
      const old = this.remote.get(cid);
      next.set(cid, old?.size === size ? old : { size });   // the same object: a download or delete under way compares it
    }
    for (const [cid, entry] of journal) if (entry) next.set(cid, entry); else next.delete(cid);

    for (const [cid, since] of this.unsure) if (since < listing) this.unsure.delete(cid);   // the listing knows

    const before = this.remote;
    this.remote = next;
    this.remoteBytes = 0;
    for (const e of next.values()) if (!e.damaged) this.remoteBytes += e.size;
    for (const cid of [...this.localOnly.keys()]) if (this.good(cid)) { this.localOnly.delete(cid); this.cold.set(cid, true); }
    for (const cid of [...this.cold.keys(), ...this.hot.keys()]) {
      if (this.good(cid)) continue;
      let size = before.get(cid)?.size;
      if (size === undefined) {
        // Only at the first listing, and only for blocks the account lacks. This may be the last copy, so it is checked before it is claimed.
        const bytes = await this.local.get(cid).catch(() => undefined);
        const gone = !bytes && !(await this.local.has(cid).catch(() => true));
        if (!this.isLocal(cid)) continue;
        if (bytes && hashOf(bytes) === cid) size = bytes.length;
        else if (!bytes && !gone) size = 0;                // unreadable is not proof of damage
        else {
          this.o.log(`[Tier] ${short(cid)} on the local disk is damaged and not in the account: not held`);
          await this.onLocal(() => this.dropLocal(cid)).catch((e: Error) => this.o.log(`[Tier] and it could not be deleted: ${e.message}`));
          continue;
        }
      }
      this.cold.delete(cid);
      this.hot.delete(cid);
      this.localOnly.set(cid, size);
    }
    if (this.localOnly.size) this.o.log(`[Tier] ${this.localOnly.size} block(s) are on the local disk only: the account does not have them`);
    this.listed = true;
    void this.onLocal(() => this.makeRoom(0, 0)).catch(() => {});   // the operator may have lowered the limit
  }

  // ── downloads ────────────────────────────────────────────────────────────

  private download(cid: Cid, entry: Entry): InHand {
    this.checkPause();
    this.checkBusy();
    // The slot is kept until the local copy is written, so a slow disk slows downloads instead of filling memory.
    const slot = this.takeSlot();
    const held = this.hold(cid, entry, slot.then(() => this.fetch(cid, entry)));
    void held.done.then(() => this.freeSlot());
    return held;
  }

  private checkBusy(): void {
    if (this.running >= this.o.maxDownloads && this.waiting.length >= this.o.maxWaiting) {
      throw new TierUnavailableError('too many blocks are being fetched from the account', 'busy');
    }
  }

  private takeSlot(): Promise<void> {
    if (this.running < this.o.maxDownloads) { this.running++; return Promise.resolve(); }
    return new Promise((go) => this.waiting.push(go));
  }

  private freeSlot(): void {
    const next = this.waiting.shift();
    if (next) next(); else this.running--;
  }

  private async fetch(cid: Cid, entry: Entry): Promise<Uint8Array | undefined> {
    this.checkPause();   // again: the account may have failed while this waited for its slot
    this.mayAsk(cid, entry);
    let bytes: Uint8Array | undefined;
    let damaged = false;
    try {
      bytes = await this.account.read(cid, entry.size, entry.size <= MAX_ROOT && this.o.isRoot(cid));
      damaged = bytes !== undefined && hashOf(bytes) !== cid;
    } catch (e) {
      damaged = e instanceof RemoteError && e.reason === 'wrong-answer';
      if (!damaged) {
        if (e instanceof RemoteError && e.reason === 'refused') this.refused(entry, e); else this.failed(e);
        throw unavailable(e);
      }
    }
    this.failures = 0;
    entry.refusals = entry.retryAt = undefined;
    if (bytes && !damaged) { entry.askAgainAt = entry.rangeBytes = undefined; return bytes; }
    if (this.remote.get(cid) !== entry) return undefined;   // written again or deleted meanwhile
    // A proxy's page or a store restarting gives the same answers once, so a loss is believed the second time. Until
    // then nobody asks: every reader of this block would spend budget on the same bad answer.
    if (entry.askAgainAt === undefined) {
      entry.askAgainAt = this.o.now() + this.o.confirmMs;
      throw suspect(cid);
    }
    this.record(cid, damaged ? { size: entry.size, damaged: true } : null);
    this.o.log(`[Tier] the account ${damaged ? 'returned other bytes for' : 'no longer has'} block ${short(cid)}, twice`);
    return undefined;
  }

  /** Shares `bytes` with every reader until the local copy is written (or not wanted). */
  private hold(cid: Cid, entry: Entry, bytes: Promise<Uint8Array | undefined>): InHand {
    const held: InHand = {
      bytes,
      done: bytes.then((b) => b && this.onLocal(() => this.admit(cid, entry, b)))
        .catch(() => {})
        .then(() => { if (this.inHand.get(cid) === held) this.inHand.delete(cid); }),
    };
    this.inHand.set(cid, held);
    return held;
  }

  /** A refusal of one block counts against the account once, or a reader asking for that block alone could keep the account shut for everyone. */
  private refused(entry: Entry, e: unknown): void {
    entry.refusals = (entry.refusals ?? 0) + 1;
    if (entry.refusals === 1) this.failed(e);
    if (entry.refusals >= FREE_FAILURES) entry.retryAt = this.o.now() + pauseAfter(entry.refusals);
  }

  /** After a few failures in a row the account is left alone for a while: each try spends budget and makes a reader wait. */
  private failed(e: unknown): void {
    if (e instanceof BudgetExceededError) return;   // refused by us, says nothing about the account
    this.failures++;
    if (this.failures >= FREE_FAILURES) {
      this.pauseUntil = this.o.now() + pauseAfter(this.failures);
    }
  }

  /** Not before the wait this block's last bad answer or refusals set. */
  private mayAsk(cid: Cid, entry: Entry): void {
    if (entry.askAgainAt !== undefined && this.o.now() < entry.askAgainAt) throw suspect(cid);
    if (entry.retryAt !== undefined && this.o.now() < entry.retryAt) {
      throw new TierUnavailableError(`the account refuses block ${short(cid)}; asking again later`, 'unreachable');
    }
  }

  private checkPause(): void {
    if (this.failures >= FREE_FAILURES && this.o.now() < this.pauseUntil) {
      throw new TierUnavailableError('the account is not answering; waiting before the next try', 'unreachable');
    }
  }

  // ── the local tier ───────────────────────────────────────────────────────

  private localBlocks(): number { return this.cold.size + this.hot.size + this.localOnly.size; }

  private isLocal(cid: Cid): boolean {
    return this.hot.has(cid) || this.cold.has(cid) || this.localOnly.has(cid);
  }

  /** 'kept': the copy is there, but cannot be read now. undefined: there is none, or no longer. */
  private readLocal(cid: Cid): Promise<Uint8Array | 'kept' | undefined> {
    let read = this.reading.get(cid);
    if (!read) {
      read = this.readOnce(cid).finally(() => this.reading.delete(cid));
      this.reading.set(cid, read);
    }
    return read;
  }

  private async readOnce(cid: Cid): Promise<Uint8Array | 'kept' | undefined> {
    let bytes: Uint8Array | undefined;
    try { bytes = await this.local.get(cid); } catch (e) {
      this.o.log(`[Tier] ${short(cid)} could not be read from the local disk now: ${(e as Error).message}`);
      return 'kept';
    }
    if (bytes && (!this.o.verifyLocal || hashOf(bytes) === cid)) {
      this.touch(cid);
      if (this.localOnly.has(cid)) this.localOnly.set(cid, bytes.length);
      return bytes;
    }
    // Unreadable is not proof of damage, and this may be the last copy: keep it. Wrong bytes are no copy at all.
    if (this.localOnly.has(cid) && !bytes) return 'kept';
    // Deleted, not just forgotten: a file left behind would make the next write a no-op and every read a download.
    if (this.isLocal(cid)) {
      this.o.log(`[Tier] the local copy of ${short(cid)} could not be used and was dropped`);
      await this.onLocal(() => this.dropLocal(cid)).catch(() => {});
    }
    return undefined;
  }

  private touch(cid: Cid): void {
    if (!this.cold.delete(cid) && !this.hot.delete(cid)) return;   // evicted meanwhile, or never evictable
    this.hot.set(cid, true);
  }

  /** Best effort: the block is in the account, so a full or failing disk costs speed, not a copy. */
  private async admit(cid: Cid, entry: Entry, bytes: Uint8Array): Promise<void> {
    if (this.remote.get(cid) !== entry || entry.leaving || this.isLocal(cid)) return;
    if (!(await this.makeRoom(bytes.length, 1))) return;
    try {
      await this.local.put(cid, bytes);
    } catch (e) {
      this.o.log(`[Tier] block ${short(cid)} was not kept on the local disk: ${(e as Error).message}`);
      return;
    }
    if (this.good(cid)) this.cold.set(cid, true); else this.localOnly.set(cid, bytes.length);
  }

  /** Evicts until `need` more bytes, in so many more blocks, fit. Only blocks the account holds may go. */
  private async makeRoom(need: number, blocks: number): Promise<boolean> {
    if (need > this.o.localBytes) return false;
    const most = Math.floor(this.o.localBytes / SMALL);
    while ((await this.local.bytesUsed()) + need > this.o.localBytes || this.localBlocks() + blocks > most) {
      const victim = this.oldest();
      if (victim === undefined) return false;
      try { await this.dropLocal(victim); } catch (e) {
        this.o.log(`[Tier] could not evict ${short(victim)}: ${(e as Error).message}`);
        return false;
      }
    }
    return true;
  }

  private oldest(): Cid | undefined {
    // Only now, when room is short: what was popular once must not hold the disk for ever.
    while (this.hot.size > HOT_SHARE * (this.hot.size + this.cold.size)) {
      const cid = this.hot.keys().next().value!;
      this.hot.delete(cid);
      this.cold.set(cid, true);
    }
    for (const tier of [this.cold, this.hot]) for (const cid of tier.keys()) if (this.good(cid)) return cid;
    return undefined;
  }

  /** Off the maps first, so no reader is sent to a file being deleted; back on them if the disk refused. */
  private async dropLocal(cid: Cid): Promise<void> {
    const alone = this.localOnly.get(cid);
    const was = this.hot.delete(cid) ? this.hot : this.cold.delete(cid) ? this.cold : null;
    if (!this.localOnly.delete(cid) && !was) return;
    try { await this.local.delete(cid); } catch (e) {
      if (was) was.set(cid, true); else this.localOnly.set(cid, alone!);
      throw e;
    }
  }

  private onLocal<T>(job: () => Promise<T>): Promise<T> {
    const run = this.localTail.then(job);
    this.localTail = run.catch(() => {});
    return run;
  }

  private exclusive<T>(cid: Cid, job: () => Promise<T>): Promise<T> {
    const run = (this.writing.get(cid) ?? Promise.resolve()).then(job);
    const tail = run.catch(() => {}).then(() => { if (this.writing.get(cid) === tail) this.writing.delete(cid); });
    this.writing.set(cid, tail);
    return run;
  }
}

const short = (cid: Cid): string => `${cid.slice(0, 12)}…`;
const hashOf = (bytes: Uint8Array): Cid => createHash('sha256').update(bytes).digest('hex');

const pauseAfter = (failures: number): number => Math.min(MAX_PAUSE_MS, 1000 * 2 ** Math.min(16, failures - FREE_FAILURES));

/** Whether a failed upload may have been stored all the same: not when we never sent it, or the account said it was at fault. */
const mayHaveArrived = (e: unknown): boolean => !(e instanceof BudgetExceededError)
  && !(e instanceof RemoteError && e.status !== undefined && e.status < 500);

const suspect = (cid: Cid): TierUnavailableError =>
  new TierUnavailableError(`the account gave a wrong answer for block ${short(cid)}; asking again later`, 'unreachable');

function unavailable(e: unknown): TierUnavailableError {
  if (e instanceof TierUnavailableError) return e;
  return new TierUnavailableError((e as Error)?.message ?? 'failed', e instanceof BudgetExceededError ? 'budget' : 'unreachable');
}
