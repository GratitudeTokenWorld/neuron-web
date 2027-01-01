/**
 * Shows the empty space this device offers (engine/content/filler.ts; docs/research/2027-01-01/space-check.md): fills it with blocks worked out from its own key, signs for them
 * each day like for files, and is walked over them by the same people and relays. Files come first: filler is made only for what they leave, and goes when they need the room.
 *
 * A block here that is damaged or gone is made again; the shelf is over those from the first on without a gap.
 */

import { bytesToHex, randomBytes } from '@noble/hashes/utils';
import { hashHex, utf8ToBytes, type Hex } from '../../engine/core/hash';
import { dayOf } from '../../engine/content/checker-draw';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { signDayShelf, type DayShelf } from '../../engine/content/day-check';
import type { ShelfPost } from '../../engine/content/day-pay';
import { FILLER_BYTES, FILLER_MOST, FILLER_PASSES, fillerLatestMs, fillerName, fillerShelf } from '../../engine/content/filler';
import { GIVES_GB } from '../../engine/content/gives';
import { GROUP, pathInGroups, PIECE, pieceGroups, rootOfGroups } from '../../engine/content/shelf-root';
import type { SmokeStore } from '../smoke-store';
import { isDiskFull } from '../smoke/cid';
import type { Walk } from '../smoke/timed';
import type { FillerFiles } from './filler-files';
import { makeFillerAside, stopFillerWorker, type FillerJob, type MadeFiller } from './filler-maker';
import { FULL_FOR_MS } from './room';
import { noteTold, SignedShelf, type SignedShelfDeps } from './signed-shelf';

/** Nothing is made before the app has been open so long: many open it for minutes. ASSUMED. */
export const FILL_AFTER_MS = 10 * 60_000;
/** Blocks made before it is asked again how many are wanted: a minute's work. */
const AT_A_TIME = 64;
/** Blocks that go together when the disk is full. */
const GIVE_WAY = 16;
/** Of what one gives for the free gigabyte, shown as files and filler together: {@link GIVES_LEAST_GB} are asked. Of all that is offered, never taken by files and filler together. ASSUMED. */
const SHOW = 0.9, LEAVE = 0.05;
const GB = 1024 ** 3;

/** Blocks: how many there should be, and past how many some go at once, whatever was signed today. */
export interface FillerRoom { aim: number; most: number }
/** `offered`, `here` and `shown` in bytes: what this device offers, holds in all, and holds for others in a way that counts. */
export function fillerRoom(offered: number, here: number, shown: number): FillerRoom {
  const blocks = (bytes: number): number => Math.max(0, Math.min(FILLER_MOST, Math.floor(bytes / FILLER_BYTES)));
  return { aim: blocks(Math.min(SHOW * Math.min(offered, GIVES_GB * GB) - shown, (1 - LEAVE) * offered - here)), most: blocks(offered - here) };
}

export interface FillerKeeperDeps extends SignedShelfDeps {
  store: Pick<SmokeStore, 'isStarted' | 'notes' | 'besideChecks' | 'getSmokeHostname'>;
  files: FillerFiles;
  /** Undefined: it cannot be told now, and what is here stays. */
  room: () => Promise<FillerRoom | undefined>;
  post: (p: ShelfPost) => Promise<Array<[relay: string, answer: string | undefined]>>;
  make?: (job: FillerJob) => Promise<MadeFiller | undefined>;
}

interface Kept { day: number; me: string; network: string; salt: string; signed: DayShelf; blocks: number }

export class FillerKeeper extends SignedShelf {
  /** Number → the root over its pieces; of `whose`. */
  private have = new Map<number, Hex>();
  private whose?: string;
  private told?: { day: number; kept: Kept; by: Set<string> };
  private lost?: number;
  private full?: { most: number; at: number };
  private queue: Promise<unknown> = Promise.resolve();
  private filling = false;
  constructor(private readonly deps: FillerKeeperDeps) { super(deps, 'filler'); }

  /** Bytes of filler here. */
  bytes(): number { return this.have.size * FILLER_BYTES; }

  /** Filler of another account, network or way of making it has another name. */
  private tag(me: string): string { return hashHex(utf8ToBytes(`${this.deps.network()}|${me}|${FILLER_PASSES}`)).slice(0, 16); }
  private name(index: number): string { return `${this.whose}${fillerName(index)}`; }
  protected override reader(): Parameters<Walk>[1] { return (cid, start, end) => this.deps.files.read(`${this.whose}${cid}`, start, end); }

  /** One at a time: what is laid must not change meanwhile. */
  private alone<T>(job: () => Promise<T>): Promise<T> { const run = this.queue.then(job); this.queue = run.catch(() => {}); return run; }

  /** What is here of this account's; the rest goes. False: there is no place for any. */
  private async known(me: string): Promise<boolean> {
    const tag = this.tag(me);
    if (this.whose === tag) return true;
    const { files, store } = this.deps, here = await files.list();
    if (!here) return false;
    const notes = new Set(await store.notes.list('filler')), have = new Map<number, Hex>();
    for (const name of new Set([...here, ...notes])) {
      const index = name.startsWith(`${tag}filler`) && here.includes(name) && notes.has(name) ? Number(name.slice(tag.length + 6)) : NaN;
      const groups = Number.isSafeInteger(index) ? await store.notes.read('filler', name) : undefined;
      if (groups?.byteLength === 32 * FILLER_BYTES / GROUP) have.set(index, rootOfGroups(groups)); else { await files.drop(name); await store.notes.drop('filler', name); }
    }
    this.have = have;
    this.whose = tag;
    return true;
  }

  private async drop(index: number): Promise<void> {
    this.have.delete(index);
    await this.deps.files.drop(this.name(index));
    await this.deps.store.notes.drop('filler', this.name(index));
  }
  /** The highest numbers go first. */
  private async cut(to: number): Promise<number> {
    const over = [...this.have.keys()].sort((a, b) => b - a).slice(0, Math.max(0, this.have.size - to));
    for (const i of over) await this.drop(i);
    return over.length;
  }

  /** The disk has no room for a file: some filler goes, and for a day no more is made. False: there is none. */
  giveWay(now = Date.now()): Promise<boolean> {
    return this.alone(async () => {
      const me = this.deps.me();
      if (me) await this.known(me);   // just after a start it is not
      const gone = await this.cut(Math.max(0, this.have.size - GIVE_WAY));
      this.full = { most: this.have.size, at: now };
      if (gone > 0) console.log(`[StorageManager] ${gone * FILLER_BYTES / 1024 ** 2} MB of filler made room on a full disk`);
      return gone > 0;
    });
  }

  /** Every few seconds where the disk can be asked: a file must not find it full while there is filler. */
  async relieve(): Promise<void> { while (this.deps.files.tight?.() && await this.giveWay()); }
  /** No account is left here whose space it could show. */
  forget(): Promise<void> { return this.alone(async () => { if (this.deps.store.isStarted()) await this.clear(); }); }

  private async room(now = Date.now()): Promise<FillerRoom | undefined> {
    const r = await this.deps.room();
    return r && this.full && now - this.full.at < FULL_FOR_MS ? { ...r, aim: Math.min(r.aim, this.full.most) } : r;
  }
  /** This device offers nothing any more. */
  private async clear(): Promise<void> {
    for (const name of new Set([...await this.deps.files.list() ?? [], ...await this.deps.store.notes.list('filler')])) { await this.deps.files.drop(name); await this.deps.store.notes.drop('filler', name); }
    this.have = new Map();
  }

  /** Makes up to {@link AT_A_TIME} blocks, and lets go of what there is no room for. True: there are more to make. */
  async fill(): Promise<boolean> {
    const { deps } = this, me = deps.me();
    if (this.filling || !deps.store.isStarted()) return false;
    this.filling = true;
    try {
      const room = await this.room();
      if (!room) return false;
      if (!me || room.most === 0) { await this.alone(() => this.clear()); return false; }
      if (!await this.alone(() => this.known(me))) return false;
      await this.alone(() => this.cut(room.most));
      if (deps.files.tight?.()) { await this.relieve(); return false; }
      const { full } = this;
      for (let i = 0, made = 0; i < room.aim; i++) {
        if (this.have.has(i)) continue;
        if (made++ === AT_A_TIME) return true;
        await deps.store.besideChecks.quiet();
        const got = await (deps.make ?? makeFillerAside)({ network: deps.network(), holder: me, index: i });
        // Also when some gave way to a file meanwhile: what is made now would take that room again.
        if (!got || this.full !== full || !deps.store.isStarted() || deps.me() !== me || deps.files.tight?.()) return false;
        const { block, groups } = got;
        try {
          await this.alone(async () => {
            await deps.files.write(this.name(i), block);
            await deps.store.notes.write('filler', this.name(i), groups);
            this.have.set(i, rootOfGroups(groups));
          });
        } catch (e) {
          if (!isDiskFull(e)) throw e;
          await this.giveWay();
          return false;
        }
      }
      stopFillerWorker();
      return false;
    } finally { this.filling = false; }
  }

  /** Signs for the day, once, and hands it to the relays until each has it. */
  async round(now = Date.now()): Promise<void> {
    const { deps } = this, day = dayOf(now);
    await this.alone(async () => {
      const me = deps.me(), network = deps.network();
      if (!me || !deps.store.isStarted() || !await this.known(me)) return;
      if (!this.signedOn(day) && this.lost !== day && (day + 1) * STORAGE_EPOCH_MS - now >= fillerLatestMs()) {
        const kept = await this.kept();
        if (kept?.day === day && kept.me === me && kept.network === network) this.open(kept); else await this.lay(day, me, network);
      }
    });
    const t = this.told;
    if (t?.day === day) noteTold(day, t.by, await deps.post({ shelf: t.kept.signed, salt: t.kept.salt, lines: [] }));
  }

  private async kept(): Promise<Kept | undefined> {
    const raw = await this.deps.store.notes.read('day-shelf', 'filler');
    try { return raw && raw.byteLength > 0 ? JSON.parse(new TextDecoder().decode(raw)) as Kept : undefined; } catch { return undefined; }
  }
  /** The roots of the blocks from the first on, without a gap. */
  private roots(most = Infinity): Hex[] { const out: Hex[] = []; for (let r; out.length < most && (r = this.have.get(out.length)); ) out.push(r); return out; }

  private open(kept: Kept): void {
    const roots = this.roots(kept.blocks), shelf = roots.length > 0 && roots.length === kept.blocks ? fillerShelf(kept.me, roots) : undefined;
    if (shelf?.root.hash === kept.signed?.root?.hash && shelf) this.put(kept, shelf); else this.lost = kept.day;   // no second one that day
  }
  private put(kept: Kept, shelf: ReturnType<typeof fillerShelf>): void {
    this.told = { day: kept.day, kept, by: new Set() };
    this.use(kept.day, kept.me, kept.signed, shelf);
  }

  /** Only now what files have taken goes: a block dropped after the signing fails the checks of the day. */
  private async lay(day: number, me: string, network: string): Promise<void> {
    const room = await this.room();
    if (!room) return;
    await this.cut(room.aim);
    const roots = this.roots();
    if (roots.length === 0) return;
    const shelf = fillerShelf(me, roots), signed = signDayShelf({ network, day, holder: me, root: shelf.root, kind: 'filler' }, p => this.deps.sign(p, me));
    const kept: Kept = { day, me, network, salt: bytesToHex(randomBytes(16)), signed, blocks: roots.length };
    await this.deps.store.notes.write('day-shelf', 'filler', new TextEncoder().encode(JSON.stringify(kept)));
    this.put(kept, shelf);
    console.log(`[StorageManager] Shelf of empty space, day ${day} signed: ${(shelf.root.bytes / GB).toFixed(2)} GB`);
  }

  protected async path(cid: string, index: number): Promise<string[]> {
    const { files, store } = this.deps, name = `${this.whose}${cid}`, at = Math.floor(index * PIECE / GROUP);
    const groups = await store.notes.read('filler', name), around = await files.read(name, at * GROUP, (at + 1) * GROUP);
    if (groups && around?.byteLength === GROUP && bytesToHex(pieceGroups(around)) === bytesToHex(groups.subarray(at * 32, at * 32 + 32))) return pathInGroups(groups, index, around);
    await this.alone(() => this.drop(Number(cid.slice(6))));
    throw new Error('a block of filler is gone or damaged; it is made again');
  }
}
