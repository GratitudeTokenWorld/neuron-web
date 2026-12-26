/**
 * The owner's side of D32 (a): sign which holders of an own PUBLIC file this
 * node has itself proven, and post the list to the relays when it changes.
 * `confirmedProviders` is that set — only `admitProven` writes it (D7) — never
 * the merely assigned, never a stranger's receipt.
 *
 * O(own files); a set that stands still is posted once an epoch, because a relay
 * may have lost it (a cap, a rebuild) and lists expire (maxListAgeMs). No topic.
 */

import type { KeyPair } from '../../core/crypto';
import type { FileIndexRecord } from '../libp2p-network';
import type { TrackedCid } from './types';
import { chooseHolders, holderListPayload, parseHolderList, type HolderList } from '../../engine/content/holder-list';
import { MAX_OFFLINE_MS, STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { signStorageMsg } from '../storage-signing';

/** Post a signed list to the relays; how many hold it now (account-resolver.ts → postHolderList). */
export type HolderListTransport = (list: HolderList) => Promise<number>;

/** Between two lists of one file: 10 min at production timing. ASSUMED. */
export const listMinIntervalMs = () => Math.max(5_000, STORAGE_EPOCH_MS / 144);
/** An unchanged list is posted again after this: a day at production timing. ASSUMED. */
export const listRepostMs = () => STORAGE_EPOCH_MS;
/** After a post no relay took. ASSUMED. */
export const LIST_RETRY_MS = 2 * 60_000;
/** ASSUMED; at the 30 s tick, a third of a relay's per-address limit. */
export const MAX_LIST_POSTS_PER_TICK = 10;

export interface HolderListDeps {
  tracked: ReadonlyMap<string, TrackedCid>;
  fileRecord: (cid: string) => FileIndexRecord | undefined;
  keysOf: (pub: string) => KeyPair | undefined;
  isLive: (pub: string, now: number) => boolean;
  network: () => string;
  saveTracked: (cid: string, tracked: TrackedCid) => void;
}

export class HolderListPublisher {
  private transport?: HolderListTransport;
  private running = false;
  /** CID → last attempt no relay took. Untracked CIDs are dropped each tick. */
  private readonly triedAt = new Map<string, number>();

  constructor(private readonly deps: HolderListDeps) {}

  setTransport(transport: HolderListTransport): void { this.transport = transport; }

  clear(): void { this.triedAt.clear(); }

  /** One pass over the own files; returns how many lists a relay took. */
  async publishDue(now = Date.now()): Promise<number> {
    if (!this.transport || this.running) return 0;
    this.running = true;
    try {
      for (const cid of [...this.triedAt.keys()]) if (!this.deps.tracked.has(cid)) this.triedAt.delete(cid);
      const due = [...this.deps.tracked].flatMap(([cid, t]) => {
        const holders = this.dueHolders(cid, t, now);
        return holders ? [{ cid, tracked: t, holders }] : [];
      });
      // Never tried first, so files no relay takes cannot starve the others.
      // Then sets that changed, before the longest unposted of those that did not.
      const waited = (d: typeof due[number]) => (d.holders.join() === d.tracked.listed?.holders.join() ? d.tracked.listed.at : 0);
      due.sort((a, b) => (this.triedAt.get(a.cid) ?? 0) - (this.triedAt.get(b.cid) ?? 0) || waited(a) - waited(b));
      let taken = 0;
      for (const d of due.slice(0, MAX_LIST_POSTS_PER_TICK)) if (await this.publish(d.cid, d.tracked, d.holders, now)) taken++;
      return taken;
    } finally { this.running = false; }
  }

  /** The holders to publish for this file now, or undefined. Fails closed: only a record marked public counts. */
  private dueHolders(cid: string, tracked: TrackedCid, now: number): string[] | undefined {
    const record = this.deps.fileRecord(cid);
    if (record?.public !== true || record.uploaderPub !== tracked.ownerPub || !this.deps.keysOf(tracked.ownerPub)) return undefined;
    const holders = chooseHolders(tracked.confirmedProviders, p => this.deps.isLive(p, now));
    // Announced again: the old list no longer counts beside the newer record, so nothing is kept back.
    const listed = tracked.listed && tracked.listed.at >= record.timestamp ? tracked.listed : undefined;
    // A set that shrank waits one lease: repair drops lapsed holders before it has replaced
    // them, and an owner back from an absence would swap ten good names for one. Not one
    // half renewed: its missing names were replaced, so the old ones are the bad ones.
    if (listed) {
      const fresh = holders.filter(p => !listed.holders.includes(p)).length;
      if (holders.length < listed.holders.length && fresh * 2 < listed.holders.length) {
        if (listed.shrunkAt === undefined || listed.shrunkAt > now) this.noteShrunk(cid, tracked, now);
        if (now - listed.shrunkAt! < MAX_OFFLINE_MS) return undefined;
      } else if (listed.shrunkAt !== undefined) this.noteShrunk(cid, tracked, undefined);
    }
    if (holders.length === 0) return undefined;
    if (listed && now - listed.at < (holders.join() === listed.holders.join() ? listRepostMs() : listMinIntervalMs())) return undefined;
    if (now - (this.triedAt.get(cid) ?? -Infinity) < LIST_RETRY_MS) return undefined;
    return holders;
  }

  private noteShrunk(cid: string, tracked: TrackedCid, at: number | undefined): void {
    tracked.listed!.shrunkAt = at;
    this.deps.saveTracked(cid, tracked);
  }

  private async publish(cid: string, tracked: TrackedCid, holders: string[], now: number): Promise<boolean> {
    const owner = tracked.ownerPub;
    // Newer than the last list either way: dueHolders waited past it, or the record is newer than it.
    const timestamp = Math.max(now, this.deps.fileRecord(cid)?.timestamp ?? 0);
    const unsigned = { cid, owner, timestamp, holders };
    const keys = this.deps.keysOf(owner);
    if (!keys) return false;
    const list = parseHolderList({ ...unsigned, signature: signStorageMsg(holderListPayload(unsigned, this.deps.network()), keys) });
    this.triedAt.set(cid, now);
    if (!list) {
      console.warn(`[StorageManager] No holder list for ${cid.slice(0, 16)}… — not a form the relays accept`);
      return false;
    }
    const taken = await this.transport!(list).catch(() => 0);
    if (taken === 0) {
      console.log(`[StorageManager] Holder list for ${cid.slice(0, 16)}… taken by no relay — retrying in ${LIST_RETRY_MS / 1000} s`);
      return false;
    }
    this.triedAt.delete(cid);
    // Withdrawn or re-tracked while it was posted: saving would bring the old entry back.
    if (this.deps.tracked.get(cid) !== tracked) return true;
    tracked.listed = { holders, at: timestamp };
    this.deps.saveTracked(cid, tracked);
    console.log(`[StorageManager] Holder list for ${cid.slice(0, 16)}… published: ${holders.length} holder(s), ${taken} relay(s)`);
    return true;
  }
}
