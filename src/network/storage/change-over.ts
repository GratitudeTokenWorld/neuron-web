/**
 * An own file goes over from whole copies to slices once enough people are steady, and back when too few are left to make lost slices (docs/research/2027-01-01/pieces.md §10, step 9).
 *
 * Nothing that holds the file now is given up before the new ones are complete: their signed list stands until then, so readers go by it, and if the owner leaves half-way they look after the file as before. The owner has all
 * of the file while it changes. No whole holder is given a slice before that. Going back, holders of a slice are asked for a whole copy only when there is nobody else. Afterwards the old holders are told the new list, which does not name them: what they have is a spare, and goes when they need the room.
 *
 * One file at a time: giving one out in slices sends five times its size.
 */
import { REDUNDANCY_TARGET } from '../../engine/content/custody';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import type { SmokeStore } from '../smoke-store';
import type { SliceFiles } from './slice-files';
import type { TrackedCid } from './types';

/** Who held it before, and who would have stood in. */
export interface HeldBefore { holders: string[]; standIns: string[]; since: number }
/** Is the old form still the one that counts? */
export const isChanging = (t: TrackedCid): boolean => !!t.was && !(t.slices ? t.slices.placed : t.confirmedProviders.size >= REDUNDANCY_TARGET);

/** With so few slices left and nobody to give more to, whole copies are made again: the file still has twice what it takes and more. ASSUMED. */
export const BACK_AT = 30;
/** Not all fifty after this: it stays as it was. */
const PATIENCE_MS = () => STORAGE_EPOCH_MS;
/** The same file does not change again before this. */
const AGAIN_MS = () => 7 * STORAGE_EPOCH_MS;
const FETCH_MS = 600_000;

export interface ChangeOverDeps {
  tracked: ReadonlyMap<string, TrackedCid>;
  slices: Pick<SliceFiles, 'name'>;
  store: Pick<SmokeStore, 'hasLocalBlock' | 'bringBack'>;
  /** It is kept in the other way from now on: save it, and give it out. */
  changed: (cid: string, t: TrackedCid) => void;
}

export class ChangeOver {
  private busy = false;
  private readonly last = new Map<string, number>();
  constructor(private readonly deps: ChangeOverDeps) {}

  clear(): void { this.last.clear(); }

  /** Now? Not while another one is under way, nor soon after the last time. */
  may(cid: string, now: number): boolean {
    if (this.busy || now - (this.last.get(cid) ?? -Infinity) < AGAIN_MS()) return false;
    for (const t of this.deps.tracked.values()) if (isChanging(t)) return false;
    return true;
  }

  async start(cid: string, t: TrackedCid, now = Date.now()): Promise<void> {
    const { store, tracked } = this.deps;
    if (!this.may(cid, now)) return;
    this.busy = true;
    for (const [c, at] of this.last) if (now - at >= AGAIN_MS()) this.last.delete(c);
    this.last.set(cid, now);
    try {
      for (const [i, c] of [cid, ...t.additionalCids].entries()) {        // the root too: an owner of whole copies has let it go
        if (!await store.hasLocalBlock(c) && !await store.bringBack(cid, c, i > 0 ? i - 1 : undefined, FETCH_MS)) throw new Error('not all of it can be fetched');
        if (tracked.get(cid) !== t) return;                         // withdrawn
      }
      const back = !!t.slices;
      if (!back && !await this.deps.slices.name(cid, t)) throw new Error('its slices cannot be named');
      if (tracked.get(cid) !== t) return;
      if (back) t.slices = undefined;
      t.was = { holders: [...t.confirmedProviders], standIns: t.listed?.standIns ?? [], since: now };
      t.confirmedProviders.clear();
      console.log(`[StorageManager] ${cid.slice(0, 16)}… goes over to ${back ? 'whole copies' : 'slices'}; its ${t.was.holders.length} holders keep it until then`);
      this.deps.changed(cid, t);
    } catch (e) { console.warn(`[StorageManager] ${cid.slice(0, 16)}… stays as it is kept now: ${e instanceof Error ? e.message : String(e)}`); } finally { this.busy = false; }
  }

  /** Not enough people took a slice in a day: the whole copies count again. Back to whole copies there is no giving up. */
  giveUp(cid: string, t: TrackedCid, now: number): boolean {
    if (!t.was || !isChanging(t) || !t.slices || now - t.was.since < PATIENCE_MS()) return false;
    t.slices = undefined;
    t.confirmedProviders.clear();
    for (const pub of t.was.holders) t.confirmedProviders.add(pub);
    t.was = undefined;
    console.log(`[StorageManager] ${cid.slice(0, 16)}… stays in whole copies: too few took a slice`);
    this.deps.changed(cid, t);
    return true;
  }
}
