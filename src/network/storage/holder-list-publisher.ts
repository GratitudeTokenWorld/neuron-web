/**
 * The owner's side of D32 (a): sign which holders of an own file this node has
 * itself proven, and who stands in for them while the owner is away
 * (watch.ts); a public file's list goes to the relays, and every list to the
 * file's holders, when it changes. `confirmedProviders` is the set of holders —
 * only `admitProven` writes it (D7) — never the merely assigned, never a
 * stranger's receipt; those are stand-ins at most.
 *
 * O(own files); a set that stands still is posted once an epoch, because a relay
 * may have lost it (a cap, a rebuild) and lists expire (maxListAgeMs). No topic.
 */

import { isChanging } from './change-over';
import type { KeyPair } from '../../core/crypto';
import type { FileIndexRecord } from '../libp2p-network';
import { sharedParts, type TrackedCid } from './types';
import { chooseHolders, holderListPayload, MAX_LISTED_HOLDERS, parseHolderList, partsHash, type HolderList } from '../../engine/content/holder-list';
import { REDUNDANCY_TARGET } from '../../engine/content/custody';
import { giveNumbers, numbersFor } from '../../engine/content/slice-plan';
import { SLICES_AIM, SLICES_MAX } from '../../engine/content/slices';
import { noteAssigned } from './confirmed-holders';
import { MAX_SLICE_HOLDERS } from './slice-files';
import { MAX_OFFLINE_MS, STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { signStorageMsg } from '../storage-signing';

/** Post a signed list to the relays; how many hold it now (account-resolver.ts → postHolderList). */
export type HolderListTransport = (list: HolderList) => Promise<number>;

/** Between two lists of one file: 10 min at production timing. ASSUMED. */
export const listMinIntervalMs = () => Math.max(5_000, STORAGE_EPOCH_MS / 144);
/** The same while the file still gains its first ten: an owner may close the app minutes after an upload. ASSUMED. */
export const listFillingMs = () => Math.min(30_000, listMinIntervalMs());
/** An unchanged list is posted again after this: a day at production timing. ASSUMED. */
export const listRepostMs = () => STORAGE_EPOCH_MS;
/** And to the holders, who keep it on disk, after this; one that missed it gets it from another (watch.ts). ASSUMED. */
export const listTellMs = () => 7 * STORAGE_EPOCH_MS;
/** Stand-ins named, where the holders leave room for them. */
export const STAND_INS = MAX_LISTED_HOLDERS - REDUNDANCY_TARGET;
/** How often a file whose stand-ins went away looks for others. */
export const standInLookMs = () => STORAGE_EPOCH_MS / 24;
/** After a post no relay took. ASSUMED. */
export const LIST_RETRY_MS = 2 * 60_000;
/** ASSUMED; at the 30 s tick, a third of a relay's per-address limit. */
export const MAX_LIST_POSTS_PER_TICK = 10;

export interface HolderListDeps {
  tracked: ReadonlyMap<string, TrackedCid>;
  fileRecord: (cid: string) => FileIndexRecord | undefined;
  keysOf: (pub: string) => KeyPair | undefined;
  isLive: (pub: string, now: number) => boolean;
  /** Up to `count` providers who could hold this file beside `taken`, the best first. */
  pickStandIns: (cid: string, tracked: TrackedCid, taken: readonly string[], count: number) => string[];
  /** Send the list to the holders it names; how many it had an address for. */
  /** `before`: who held it until now, and is to learn that it does not any more. */
  tell: (list: HolderList, before: readonly string[]) => number;
  network: () => string;
  saveTracked: (cid: string, tracked: TrackedCid) => void;
}

export class HolderListPublisher {
  private transport?: HolderListTransport;
  private running = false;
  /** CID → last attempt no relay took. Untracked CIDs are dropped each tick. */
  private readonly triedAt = new Map<string, number>();
  /** CID → when it last looked for stand-ins. Dropped with `triedAt`. */
  private readonly lookedAt = new Map<string, number>();

  constructor(private readonly deps: HolderListDeps) {}

  setTransport(transport: HolderListTransport): void { this.transport = transport; }

  clear(): void { this.triedAt.clear(); this.lookedAt.clear(); }

  /** One pass over the own files; returns how many lists were taken, by a relay or, of a private file, by its holders. */
  async publishDue(now = Date.now()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      for (const m of [this.triedAt, this.lookedAt]) for (const cid of [...m.keys()]) if (!this.deps.tracked.has(cid)) m.delete(cid);
      const due = [...this.deps.tracked].flatMap(([cid, t]) => {
        const names = this.dueNames(cid, t, now);
        return names ? [{ cid, tracked: t, ...names }] : [];
      });
      // Never tried first, so files no relay takes cannot starve the others.
      // Then sets that changed, before the longest unposted of those that did not.
      const waited = (d: typeof due[number]) => (d.changed ? 0 : d.tracked.listed!.at);
      due.sort((a, b) => (this.triedAt.get(a.cid) ?? 0) - (this.triedAt.get(b.cid) ?? 0) || waited(a) - waited(b));
      let taken = 0;
      for (const d of due.slice(0, MAX_LIST_POSTS_PER_TICK)) if (await this.publish(d, now)) taken++;
      return taken;
    } finally { this.running = false; }
  }

  /** Whom to name for this file now, or undefined. */
  private dueNames(cid: string, tracked: TrackedCid, now: number): Names | undefined {
    const record = this.deps.fileRecord(cid);
    if (!record || record.uploaderPub !== tracked.ownerPub || !this.deps.keysOf(tracked.ownerPub)) return undefined;
    const isPrivate = record.public !== true;   // fails closed: a record not marked public never reaches a relay
    if (!isPrivate && !this.transport) return undefined;
    if (isChanging(tracked)) return undefined;   // the old list stands
    const numbers = tracked.slices?.numbers;
    const holders = chooseHolders(numbers ? [...tracked.confirmedProviders].filter(p => numbers.has(p)) : tracked.confirmedProviders, p => this.deps.isLive(p, now), numbers && SLICES_MAX);
    // Announced again: the old list no longer counts beside the newer record, so nothing is kept back.
    const listed = tracked.listed && tracked.listed.at >= record.timestamp ? tracked.listed : undefined;
    // A set that shrank waits one lease: repair drops lapsed holders before it has replaced
    // them, and an owner back from an absence would swap ten good names for one. Not one
    // half renewed: its missing names were replaced, so the old ones are the bad ones.
    if (listed && !tracked.was) {
      const fresh = holders.filter(p => !listed.holders.includes(p)).length;
      if (holders.length < listed.holders.length && fresh * 2 < listed.holders.length) {
        if (listed.shrunkAt === undefined || listed.shrunkAt > now) this.noteShrunk(cid, tracked, now);
        if (now - listed.shrunkAt! < MAX_OFFLINE_MS) return undefined;
      } else if (listed.shrunkAt !== undefined) this.noteShrunk(cid, tracked, undefined);
    }
    if (holders.length === 0) return undefined;
    if (now - (this.triedAt.get(cid) ?? -Infinity) < LIST_RETRY_MS) return undefined;
    // In slices, a holder that got another number is another one.
    const others = holders.join() !== listed?.holders.join() || !!numbers && holders.some((p, i) => numbers.get(p) !== listed?.numbers?.[i]);
    const filling = !!listed && listed.holders.length < (numbers ? SLICES_AIM : REDUNDANCY_TARGET) && holders.length > listed.holders.length;
    if (listed && others && now - listed.at < (filling ? listFillingMs() : listMinIntervalMs())) return undefined;
    const standIns = this.standInsFor(cid, tracked, holders, others, now);
    const changed = others || (!!numbers && standIns.some(p => !numbers.has(p))) || [...standIns].sort().join() !== [...listed?.standIns ?? []].sort().join();
    if (listed && now - listed.at < (changed ? listFillingMs() : isPrivate ? listTellMs() : listRepostMs())) return undefined;
    return { holders, standIns, changed, isPrivate };
  }

  /**
   * The stand-ins stay as long as they are there: each change is a list signed and sent again. New ones come after them,
   * first those this owner has already asked to hold the file, some of whom may have it.
   */
  private standInsFor(cid: string, tracked: TrackedCid, holders: readonly string[], others: boolean, now: number): string[] {
    const want = Math.min(STAND_INS, (tracked.slices ? SLICES_MAX : MAX_LISTED_HOLDERS) - holders.length);
    const kept = (tracked.listed?.standIns ?? []).filter(p => !holders.includes(p));
    const live = kept.filter(p => this.deps.isLive(p, now));
    if (!others && (2 * live.length >= want || now - (this.lookedAt.get(cid) ?? -Infinity) < standInLookMs())) return kept.slice(0, want);
    this.lookedAt.set(cid, now);
    const fresh = live.length < want ? this.deps.pickStandIns(cid, tracked, [...holders, ...live], want - live.length) : [];
    return [...new Set([...live, ...fresh, ...kept])].filter(p => !holders.includes(p)).slice(0, want);
  }

  private noteShrunk(cid: string, tracked: TrackedCid, at: number | undefined): void {
    tracked.listed!.shrunkAt = at;
    this.deps.saveTracked(cid, tracked);
  }

  private async publish({ cid, tracked, holders, standIns, changed, isPrivate }: Names & { cid: string; tracked: TrackedCid }, now: number): Promise<boolean> {
    const owner = tracked.ownerPub;
    // Newer than the last list either way: dueNames waited past it, or the record is newer than it.
    const timestamp = Math.max(now, this.deps.fileRecord(cid)?.timestamp ?? 0);
    const s = tracked.slices;
    // Stand-ins have theirs before they are called: the owner is away then. Nobody else named has the same.
    if (s) giveNumbers(s.numbers, numbersFor(standIns, s.numbers, [...holders, ...standIns]));
    const numbers = s && [...holders, ...standIns].map(p => s.numbers.get(p)!);
    const unsigned = {
      cid, owner, timestamp, holders, standIns, parts: partsHash(sharedParts(tracked)),
      ...(s ? { slices: { lists: s.lists.map(l => l.cid), numbers: numbers! } } : {}), ...(isPrivate ? { private: true as const } : {}),
    };
    const keys = this.deps.keysOf(owner);
    if (!keys) return false;
    const list = parseHolderList({ ...unsigned, signature: signStorageMsg(holderListPayload(unsigned, this.deps.network()), keys) });
    this.triedAt.set(cid, now);
    if (!list) {
      console.warn(`[StorageManager] No holder list for ${cid.slice(0, 16)}… — not a form the relays accept`);
      return false;
    }
    const relays = isPrivate ? 0 : await this.transport!(list).catch(() => 0);
    // Withdrawn or re-tracked while it was posted: saving would bring the old entry back.
    if (this.deps.tracked.get(cid) !== tracked) { this.triedAt.delete(cid); return relays > 0; }
    const toldAt = tracked.listed?.toldAt;
    const tell = (isPrivate || relays > 0) && (changed || toldAt === undefined || now - toldAt >= listTellMs());
    const told = tell ? this.deps.tell(list, tracked.was ? [...tracked.was.holders, ...tracked.was.standIns].filter(p => !holders.includes(p)) : []) : 0;
    if (relays + told === 0) {
      console.log(`[StorageManager] Holder list for ${cid.slice(0, 16)}… taken by no ${isPrivate ? 'holder' : 'relay'} — retrying in ${LIST_RETRY_MS / 1000} s`);
      return false;
    }
    this.triedAt.delete(cid);
    tracked.listed = { holders, standIns, ...(numbers ? { numbers } : {}), at: timestamp, toldAt: told > 0 ? now : toldAt };
    tracked.was = undefined;
    // So one that took the file over in the owner's absence may be counted (storage-manager.ts → selectProviders).
    noteAssigned(tracked.assigned ??= new Set(), standIns, tracked.confirmedProviders, s && MAX_SLICE_HOLDERS);
    this.deps.saveTracked(cid, tracked);
    console.log(`[StorageManager] Holder list for ${cid.slice(0, 16)}… published: ${holders.length} holder(s), `
      + `${standIns.length} stand-in(s), ${relays} relay(s), sent to ${told} holder(s)`);
    return true;
  }
}

/** `changed`: since the last list. */
interface Names { holders: string[]; standIns: string[]; changed: boolean; isPrivate: boolean }
