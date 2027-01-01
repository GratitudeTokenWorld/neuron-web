/**
 * An own file goes over from whole copies to slices once enough people are steady, and back when too few are left to make lost slices (docs/research/2027-01-01/pieces.md §10, step 9).
 *
 * Nothing that holds the file now is given up before the new ones are complete: their signed list stands until then, so readers go by it, and if the owner leaves half-way they look after the file as before. The owner has all
 * of the file while it changes. No whole holder is given a slice before that. Going back, holders of a slice are asked for a whole copy only when there is nobody else. Afterwards the old holders are told the new list, which does not name them: what they have is a spare, and goes when they need the room.
 *
 * One file at a time goes over to slices: that sends five times its size. Going back waits for nothing but the fetching of another one: those files are the ones in danger.
 */
import { MIN_REPLICAS, REDUNDANCY_TARGET } from '../../engine/content/custody';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import type { SmokeStore } from '../smoke-store';
import { slicedFromRecord, slicedRecord, type SlicedFile, type SliceFiles } from './slice-files';
import type { TrackedCidRecord } from '../node-records';
import type { TrackedCid } from './types';

/** Who held it before, and who would have stood in. `slices`: which slices, when it was in slices. `settled`: the new form counts with fewer than it should have, for there is nobody else. */
export interface HeldBefore { holders: string[]; standIns: string[]; since: number; slices?: SlicedFile; settled?: boolean }
type BeforeRecord = NonNullable<TrackedCidRecord['was']>;
export const beforeRecord = (w: HeldBefore | undefined): BeforeRecord | undefined => w && { ...w, slices: slicedRecord(w.slices) };
export const beforeFromRecord = (r: BeforeRecord | undefined): HeldBefore | undefined => r && { ...r, slices: slicedFromRecord(r.slices) };
/** Is the old form still the one that counts? */
export const isChanging = (t: TrackedCid): boolean => !!t.was && !t.was.settled && !(t.slices ? t.slices.placed : t.confirmedProviders.size >= REDUNDANCY_TARGET);

/** With so few slices left and nobody to give more to, whole copies are made again: the file still has twice what it takes and more. ASSUMED. */
export const BACK_AT = 30;
/** Not all fifty after this: it stays as it was. */
const PATIENCE_MS = () => STORAGE_EPOCH_MS;
/** The same file does not go over to slices again before this. */
const AGAIN_MS = () => 7 * STORAGE_EPOCH_MS;
/** Nor is one tried again at once that could not be fetched or named. */
const RETRY_MS = () => STORAGE_EPOCH_MS / 24;
const FETCH_MS = 600_000;

export interface ChangeOverDeps {
  tracked: ReadonlyMap<string, TrackedCid>;
  slices: Pick<SliceFiles, 'name'>;
  store: Pick<SmokeStore, 'mended'>;
  /** It is kept in the other way from now on: save it, and give it out. */
  changed: (cid: string, t: TrackedCid) => void;
}

export class ChangeOver {
  private busy?: string;
  /** Another file goes over to slices just now. Worked out once a pass, or each file would look at all others. */
  private one = false;
  private readonly failed = new Map<string, number>();
  private worst?: { cid: string; live: number };
  constructor(private readonly deps: ChangeOverDeps) {}

  clear(): void { this.failed.clear(); this.worst = undefined; }
  /** It is being fetched and cut: nothing of it may be let go. */
  isBusyWith(cid: string): boolean { return this.busy === cid; }

  /** A pass over all files begins. Of those that should go back, the one with the fewest slices left does. */
  look(now = Date.now()): void {
    const { tracked } = this.deps, { worst } = this;
    for (const [c, at] of this.failed) if (now - at >= RETRY_MS()) this.failed.delete(c);
    this.one = [...tracked.values()].some(t => isChanging(t) && now - t.was!.since < PATIENCE_MS());
    this.worst = undefined;
    const t = worst && tracked.get(worst.cid);
    if (t?.slices && !isChanging(t)) void this.start(worst!.cid, t, now);
  }

  /** To slices, now? Not while another one is under way, nor soon after the last time. */
  may(cid: string, t: TrackedCid, now: number): boolean { return !this.one && !this.busy && !this.failed.has(cid) && now - (t.changedAt ?? -Infinity) >= AGAIN_MS(); }

  /** Few of its slices are left and nobody can be given the others. */
  shouldGoBack(cid: string, live: number): void { if (!this.failed.has(cid) && live < (this.worst?.live ?? Infinity)) this.worst = { cid, live }; }

  async start(cid: string, t: TrackedCid, now = Date.now()): Promise<void> {
    const { store, tracked } = this.deps;
    if (t.slices ? !!this.busy : !this.may(cid, t, now)) return;
    this.busy = cid;
    try {
      for (const [i, c] of [cid, ...t.additionalCids].entries()) {        // the root too: an owner of whole copies has let it go
        if (!await store.mended(cid, c, i > 0 ? i - 1 : undefined, FETCH_MS)) throw new Error('not all of it can be fetched');
        if (tracked.get(cid) !== t) return;                         // withdrawn
      }
      const back = !!t.slices, slices = t.slices;
      if (!back && !await this.deps.slices.name(cid, t)) throw new Error('its slices cannot be named');
      if (tracked.get(cid) !== t) return;
      if (back) t.slices = undefined;
      t.was = { holders: [...t.confirmedProviders], standIns: t.listed?.standIns ?? [], since: now, ...(slices ? { slices } : {}) };
      t.changedAt = now;
      t.letGo = undefined;
      t.confirmedProviders.clear();
      this.one = true;
      console.log(`[StorageManager] ${cid.slice(0, 16)}… goes over to ${back ? 'whole copies' : 'slices'}; its ${t.was.holders.length} holders keep it until then`);
      this.deps.changed(cid, t);
    } catch (e) {
      this.failed.set(cid, now);
      console.warn(`[StorageManager] ${cid.slice(0, 16)}… stays as it is kept now: ${e instanceof Error ? e.message : String(e)}`);
    } finally { this.busy = undefined; }
  }

  /** Back in whole copies, and after a day nobody is left to ask for the rest: those there are count, or the old list would name people who go. */
  settle(cid: string, t: TrackedCid, live: number, now: number): void {
    if (!t.was || !isChanging(t) || t.slices || live < MIN_REPLICAS || now - t.was.since < PATIENCE_MS()) return;
    t.was.settled = true;
    console.log(`[StorageManager] ${cid.slice(0, 16)}… is in whole copies with ${live}: there is nobody else`);
    this.deps.changed(cid, t);
  }

  /** Not enough people took a slice in a day: the whole copies count again. Back to whole copies there is no giving up. */
  giveUp(cid: string, t: TrackedCid, now: number): boolean {
    if (!t.was || !isChanging(t) || !t.slices || now - t.was.since < PATIENCE_MS()) return false;
    t.slices = undefined;
    t.confirmedProviders.clear();
    for (const pub of t.was.holders) t.confirmedProviders.add(pub);
    t.was = undefined;
    t.changedAt = now;
    console.log(`[StorageManager] ${cid.slice(0, 16)}… stays in whole copies: too few took a slice`);
    this.deps.changed(cid, t);
    return true;
  }
}
