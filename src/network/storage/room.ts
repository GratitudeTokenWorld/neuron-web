/**
 * Files kept here that are on no line of their owner's (engine/content/day-pay.ts). An owner that hides who keeps its files gets its fee back while they keep
 * them; one that says it stores nothing could have terabytes kept. Neither is refused, for nobody here can tell: such a file is a spare. It is not counted in the space this device
 * says it has left, goes first when a file needs the room, and all of them together may take a tenth of what is offered. The copies of a popular
 * file past the ten its owner lists live here too: those somebody still reads stay longest.
 *
 * A line counts when ALL referees show it: one that is at some of them only pays nobody. That lets a relay that lost or left out lines empty every device, so this waits until
 * each has kept lines for a month, and stops while many people's are missing (day-shelf.ts → relaysDiffer).
 */

import type { SmokeStore } from '../smoke-store';
import { heldForSomeone, type ClaimSet } from './claims';

/** Days without a line before a file is a spare. ASSUMED: an owner gives its line within the hour it is online, a line that grows within a day. */
export const SPARE_AFTER_DAYS = 3;
/** Days after which the spares' share holds for it, and since when the relays must have kept lines. */
export const SHARE_AFTER_DAYS = 30;
/** Of what is offered, the part spares may take, and what they may take on the smallest device. ASSUMED. */
const SHARE = 10, SHARE_LEAST = 1024 ** 3;

interface Unlisted { /** The first day without a line. */ since: number; /** The last day somebody was given a piece of it. */ read: number; /** Of it alone: blocks a listed file has too are not in it. */ bytes: number }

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
  private files?: Map<string, Unlisted>;
  private readonly served = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly deps: RoomDeps) {}

  /** A piece of a block held here was given to somebody. */
  read(cid: string): void { this.served.add(cid); }

  /** One at a time: two would each make the same room. */
  private alone<T>(job: () => Promise<T>): Promise<T> { const run = this.queue.then(job); this.queue = run.catch(() => {}); return run; }

  private async known(): Promise<Map<string, Unlisted>> {
    if (this.files) return this.files;
    const files = new Map<string, Unlisted>(), { notes } = this.deps.store;
    for (const root of await notes.list('unlisted')) {
      try {
        const u = JSON.parse(new TextDecoder().decode(await notes.read('unlisted', root))) as Unlisted;
        if ([u.since, u.read, u.bytes].every(n => Number.isFinite(n))) files.set(root, u);
      } catch { /* counted anew from today */ }
    }
    return this.files = files;
  }
  private isSpare(u: Unlisted, day = this.deps.today()): boolean { return day - u.since >= SPARE_AFTER_DAYS; }
  /** Least read first, and of those the longest without a line. */
  private spares(files: ReadonlyMap<string, Unlisted>, days = SPARE_AFTER_DAYS): Array<[string, Unlisted]> {
    return [...files].filter(([, u]) => this.deps.today() - u.since >= days).sort(([, a], [, b]) => a.read - b.read || a.since - b.since);
  }

  /** What is held that counts: for the beacon, the receipts, and whether there is room. */
  async usedBytes(): Promise<number> {
    const used = await this.deps.store.storageUsedBytes(), files = await this.known();
    return Math.max(0, used - [...files.values()].reduce((n, u) => n + (this.isSpare(u) ? u.bytes : 0), 0));
  }

  /** Is there room for one more file? In the browser what must go for it goes now; a server drops spares block by block as it needs. */
  hasRoom(): Promise<boolean> {
    return this.alone(async () => {
      if (await this.usedBytes() >= this.deps.offered()) return false;
      if (!this.deps.store.dropsSpares) await this.makeRoom();
      return true;
    });
  }
  private async makeRoom(): Promise<void> {
    const files = await this.known(), offered = this.deps.offered(), out: string[] = [];
    let used = await this.deps.store.storageUsedBytes();
    for (const [root, u] of used >= offered ? this.spares(files) : []) {
      if (used < offered) break;
      used -= u.bytes;
      out.push(root);
    }
    await this.drop(files, out);
  }

  /** Once a day, with the files that are on a line. */
  round(listed: ReadonlySet<string>, day: number): Promise<void> {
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
        if (this.isSpare(was, day)) await store.noteLease(root, blocks);
        await this.forget(files, root);
      }
      for (const root of files.keys()) if (!here.has(root)) await this.forget(files, root);
      for (const root of unlisted) {
        const blocks = [root, ...await store.partsOf(root)], was = files.get(root), read = blocks.some(b => served.has(b));
        let bytes = 0;
        for (const b of blocks) if (!counted.has(b)) { counted.add(b); bytes += await store.blockSize(b).catch(() => undefined) ?? 0; }
        const u: Unlisted = { since: was?.since ?? day, read: read ? day : was?.read ?? 0, bytes };
        files.set(root, u);
        await store.notes.write('unlisted', root, new TextEncoder().encode(JSON.stringify(u)));
        if (this.isSpare(u, day)) await store.noteSpare(root);
      }
      for (const c of served) this.served.delete(c);

      const most = Math.max(SHARE_LEAST, deps.offered() / SHARE), out: string[] = [];
      let taken = 0;
      for (const [root, u] of this.spares(files, SHARE_AFTER_DAYS).reverse()) if (taken + u.bytes > most) out.push(root); else taken += u.bytes;
      await this.drop(files, out);
      if (!store.dropsSpares) await this.makeRoom();
    });
  }

  private async forget(files: Map<string, Unlisted>, root: string): Promise<void> {
    files.delete(root);
    await this.deps.store.notes.drop('unlisted', root);
  }
  private async drop(files: Map<string, Unlisted>, roots: readonly string[]): Promise<void> {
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
