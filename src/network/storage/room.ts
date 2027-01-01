/**
 * Files kept here that are on no line of their owner's (engine/content/day-pay.ts). An owner that hides who keeps its files gets its fee back while they keep
 * them; one that says it stores nothing could have terabytes kept. Neither is refused, for nobody here can tell: such a file is a spare. It is not counted in the space this device
 * says it has left, goes first when a file needs the room, and all of them together may take a tenth of what is offered. The copies of a popular
 * file past the ten its owner lists live here too: those somebody still reads stay longest.
 *
 * A line pays when ALL referees show it. One that only some show is either an owner that hides it from the others to have its fee back, or a relay that leaves it out to have the
 * file deleted, and nobody here can tell which: such a file ages ten times slower. A day on a line of all takes back only a little, or a line given one day in ten would do.
 * Nothing is judged before each referee has kept lines for a month: one that lost its disk knows of none.
 */

import type { SmokeStore } from '../smoke-store';
import { heldForSomeone, type ClaimSet } from './claims';

/** Days without a line before a file is a spare. ASSUMED: an owner gives its line within the hour it is online, a line that grows within a day. */
export const SPARE_AFTER_DAYS = 3;
/** Days after which the spares' share holds for it, and since when the relays must have kept lines. */
export const SHARE_AFTER_DAYS = 30;
/** What a day adds to a file's age: on no line, on one that only some relays show, on one of all. In tenths of a day. ASSUMED. */
const NO_LINE = 10, SOME_RELAYS = 1, LISTED = -2;
/** How long a device that ran out of room counts as no larger than it was then; after that it tries again, for a person may have made room. ASSUMED. */
export const FULL_FOR_MS = 24 * 3_600_000;
/** Of what is offered, the part spares may take, and what they may take on the smallest device. ASSUMED. */
const SHARE = 10, SHARE_LEAST = 1024 ** 3;

interface Aged {
  /** Tenths of a day without a line. */ age: number; /** The day it was last counted. */ on: number;
  /** It is on a line of all relays now: it counts, whatever its age. */ listed: boolean;
  /** Taken over while its owner was away, who could give no line for it. */ slow?: boolean;
  /** The last day somebody was given a piece of it. */ read: number; /** Of it alone: blocks a listed file has too are not in it. */ bytes: number;
}

export interface RoomDeps {
  store: Pick<SmokeStore, 'isStarted' | 'listCached' | 'partsOf' | 'listedByAnotherRoot' | 'readClaims' | 'blockSize' | 'notes' | 'deleteBlock' | 'noteLease' | 'noteSpare' | 'dropsSpares' | 'storageUsedBytes'>;
  /** Bytes this device offers. */
  offered: () => number;
  /** Is this owner the person this device belongs to? No line is given for that. Also while it is not known who that is. */
  isMine: (owner: string) => boolean;
  /** Days since when every referee has kept lines, or 0. */
  linesKeptDays: (day: number) => number;
  today: () => number;
  /** These went. */
  dropped: (roots: string[]) => void;
}

export class Room {
  private files?: Map<string, Aged>;
  private readonly served = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private full?: { bytes: number; at: number };
  constructor(private readonly deps: RoomDeps) {}

  /** A piece of a block held here was given to somebody. */
  read(cid: string): void { this.served.add(cid); }

  /**
   * The browser refused a write: whatever was offered, this device has room for no more than it holds. Nothing else shows that, for a browser does not
   * say how much it allows (app/device-space.ts). Without this it would go on taking requests it can only fail.
   */
  async diskFull(now = Date.now()): Promise<void> { this.full = { bytes: await this.deps.store.storageUsedBytes(), at: now }; }
  /** What it held then, for a day. */
  fullAt(now = Date.now()): number | undefined { return this.full && now - this.full.at < FULL_FOR_MS ? this.full.bytes : undefined; }
  /** What is offered, or less where the device turned out to have less. */
  private size(): number { return Math.min(this.deps.offered(), this.fullAt() ?? Infinity); }

  /** One at a time: two would each make the same room. */
  private alone<T>(job: () => Promise<T>): Promise<T> { const run = this.queue.then(job); this.queue = run.catch(() => {}); return run; }

  private async known(): Promise<Map<string, Aged>> {
    if (this.files) return this.files;
    const files = new Map<string, Aged>(), { notes } = this.deps.store;
    for (const root of await notes.list('unlisted')) {
      try {
        const u = JSON.parse(new TextDecoder().decode(await notes.read('unlisted', root))) as Aged;
        if ([u.age, u.on, u.read, u.bytes].every(n => Number.isFinite(n))) files.set(root, u);
      } catch { /* counted anew from today */ }
    }
    return this.files = files;
  }
  private isSpare(u: Aged, days = SPARE_AFTER_DAYS): boolean { return !u.listed && u.age >= days * NO_LINE; }
  /** Least read first, and of those the longest without a line. */
  private spares(files: ReadonlyMap<string, Aged>, days = SPARE_AFTER_DAYS): Array<[string, Aged]> {
    return [...files].filter(([, u]) => this.isSpare(u, days)).sort(([, a], [, b]) => a.read - b.read || b.age - a.age);
  }

  /**
   * This device took a file over for its absent owner (stand-in.ts). It ages slowly, or repair would be undone within days of an absence; not for as long as the
   * absence lasts, for an owner with one friend among its holders can have stand-ins called whenever it likes.
   */
  tookOver(root: string): Promise<void> {
    return this.alone(async () => {
      const files = await this.known(), day = this.deps.today();
      if (!files.has(root)) await this.note(files, root, { age: 0, on: day, listed: false, slow: true, read: day, bytes: 0 });
    });
  }

  /** What is held that counts: for the beacon, the receipts, and whether there is room. */
  async usedBytes(): Promise<number> {
    const used = await this.deps.store.storageUsedBytes(), files = await this.known();
    return Math.max(0, used - [...files.values()].reduce((n, u) => n + (this.isSpare(u) ? u.bytes : 0), 0));
  }

  /** Is there room for one more file, of at least so many `bytes`? In the browser what must go for it goes now; a server drops spares block by block as it needs. */
  hasRoom(bytes = 0): Promise<boolean> {
    return this.alone(async () => {
      const used = await this.usedBytes(), offered = this.size();
      if (used >= offered || used + bytes > offered) return false;
      if (!this.deps.store.dropsSpares) await this.makeRoom(bytes);
      return true;
    });
  }
  private async makeRoom(bytes = 0): Promise<void> {
    const files = await this.known(), offered = this.size() - bytes, out: string[] = [];
    let used = await this.deps.store.storageUsedBytes();
    for (const [root, u] of this.spares(files)) {
      if (used < offered || (bytes > 0 && used === offered)) break;
      used -= u.bytes;
      out.push(root);
    }
    await this.drop(files, out);
  }

  /** At least once a day, with the files that are on a line of all relays, and those on one that only some of them show. */
  round(listed: ReadonlySet<string>, doubtful: ReadonlySet<string>, day: number): Promise<void> {
    return this.alone(async () => {
      const { deps } = this, { store } = deps, files = await this.known(), served = new Set(this.served);
      if (!store.isStarted() || deps.linesKeptDays(day) < SHARE_AFTER_DAYS) return;
      const counted = new Set<string>(), unlisted: string[] = [], here = new Set<string>();
      for (const root of await store.listCached()) {
        const claims: ClaimSet | null | undefined = await store.readClaims(root).catch(() => undefined);
        if (claims === undefined) here.add(root);   // it cannot be read now: as it was
        if (!claims || !heldForSomeone(claims) || await store.listedByAnotherRoot(root, root)) continue;
        here.add(root);
        if (!listed.has(root) && !claims.claims.some(c => deps.isMine(c.uploaderPub))) { unlisted.push(root); continue; }
        const blocks = [root, ...await store.partsOf(root)];
        for (const b of blocks) counted.add(b);
        const was = files.get(root);
        if (!was) continue;
        if (!was.listed) await store.noteLease(root, blocks);
        const u: Aged = { ...was, listed: true, slow: false, bytes: 0, age: was.on === day ? was.age : was.age + LISTED, on: day };
        if (u.age > 0) await this.note(files, root, u); else await this.forget(files, root);
      }
      for (const root of files.keys()) if (!here.has(root)) await this.forget(files, root);
      for (const root of unlisted) {
        const blocks = [root, ...await store.partsOf(root)], was = files.get(root), read = blocks.some(b => served.has(b));
        let bytes = 0;
        for (const b of blocks) if (!counted.has(b)) { counted.add(b); bytes += await store.blockSize(b).catch(() => undefined) ?? 0; }
        const older = !was || was.on === day ? 0 : doubtful.has(root) || was.slow ? SOME_RELAYS : NO_LINE;
        const u: Aged = { age: Math.min((was?.age ?? 0) + older, SHARE_AFTER_DAYS * NO_LINE), on: day, listed: false, ...(was?.slow ? { slow: true } : {}), read: read ? day : was?.read ?? 0, bytes };
        await this.note(files, root, u);
        if (this.isSpare(u)) await store.noteSpare(root);
      }
      for (const c of served) this.served.delete(c);

      const most = Math.max(SHARE_LEAST, deps.offered() / SHARE), out: string[] = [];
      let taken = 0;
      for (const [root, u] of this.spares(files, SHARE_AFTER_DAYS).reverse()) if (taken + u.bytes > most) out.push(root); else taken += u.bytes;
      await this.drop(files, out);
      if (!store.dropsSpares) await this.makeRoom();
    });
  }

  private async note(files: Map<string, Aged>, root: string, u: Aged): Promise<void> {
    files.set(root, u);
    await this.deps.store.notes.write('unlisted', root, new TextEncoder().encode(JSON.stringify(u)));
  }
  private async forget(files: Map<string, Aged>, root: string): Promise<void> {
    files.delete(root);
    await this.deps.store.notes.drop('unlisted', root);
  }
  private async drop(files: Map<string, Aged>, roots: readonly string[]): Promise<void> {
    if (roots.length === 0) return;
    let bytes = 0;
    for (const root of roots) {
      bytes += files.get(root)!.bytes;
      await this.deps.store.deleteBlock(root);
      await this.forget(files, root);
    }
    console.log(`[StorageManager] ${roots.length} file(s) on no line of their owner's made room: ${(bytes / 1_048_576).toFixed(1)} MB`);
    this.deps.dropped([...roots]);
  }
}
