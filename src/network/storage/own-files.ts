/**
 * File records for the files this node OWNS — never a network index (that was
 * `O(total files)`). Anything else is asked of the archives (`node.lookupFiles`;
 * ARCHITECTURE.md §8.5). Owns the index and the confirm-with-an-archive loop.
 */

import type { KeyPair } from '../../core/crypto';
import type { Libp2pNetwork, FileIndexRecord } from '../libp2p-network';
import { signStorageMsg, verifyStorageMsg } from '../storage-signing';
// One builder for signer and verifier (SCREENING.md §3).
import { fileAnnouncePayload, fileRemovePayload, isNewer, isWellFormedFileRecord, payloadFor, tombstoneRetainMs } from '../../engine/content/file-index';
import { keptBytes } from './kept';

/** `at`: when the record it shows was signed. */
export type ArchiveProbe = (cid: string, uploaderPub: string) => Promise<{ present: boolean; removed: boolean; at?: number }>;

/**
 * Own withdrawals remembered, so a replayed older announcement cannot put a
 * withdrawn file back. ASSUMED, not measured: far more files than one device
 * withdraws in normal use; ~150 B each in IndexedDB. Past it the oldest is
 * forgotten, and a replay of THAT file's announcement is taken in again.
 */
export const MAX_OWN_WITHDRAWALS = 10_000;

/** Withdrawals no archive has shown yet that one round asks about, in turn. */
export const TELL_AGAIN_A_ROUND = 20;

/** A record as published: `public` stays on this device (D32 (a)), and where it heard the form. */
function announced(rec: FileIndexRecord): Omit<FileIndexRecord, 'public' | 'formAdopted'> {
  const { public: _local, formAdopted: _from, ...wire } = rec;
  return wire;
}

const formOf = (r: FileIndexRecord): Pick<FileIndexRecord, 'slices' | 'formAt'> => (r.slices === undefined ? {} : { slices: r.slices, formAt: r.formAt });

export class OwnFiles {
  readonly index: Map<string, FileIndexRecord> = new Map();
  /**
   * Own CID → when it was withdrawn (the owner's own clock — T3). Persisted
   * as a `removed` record in place of the file's; oldest out past the cap, and
   * replaced when the owner publishes the CID again.
   */
  private readonly withdrawn = new Map<string, number>();
  /** Asks the archives whether they hold a file record yet — injected by node.ts, which owns the relay bases. */
  private archiveProbe?: ArchiveProbe;
  /** The last one `tellAgain` asked about: the next round goes on after it, so those nobody confirms hold up no others. */
  private lastTold = '';

  constructor(private readonly deps: {
    net: Pick<Libp2pNetwork, 'loadFileIndex' | 'saveFileIndexRecord' | 'deleteFileIndexRecord'
      | 'publishFileAnnouncement' | 'isRunning'>;
    localKeys: Map<string, KeyPair>;
    emit: (event: string, ...args: unknown[]) => void;
    broadcastStorageStats: (pub: string, keys: KeyPair) => Promise<void>;
  }, private readonly maxWithdrawals = MAX_OWN_WITHDRAWALS) {}

  setArchiveProbe(probe: ArchiveProbe): void {
    this.archiveProbe = probe;
  }

  async load(): Promise<void> {
    const persistedIndex = await this.deps.net.loadFileIndex();
    const removed = persistedIndex.filter(r => r.removed).sort((a, b) => a.timestamp - b.timestamp);
    for (const rec of persistedIndex) if (!rec.removed) this.index.set(rec.cid, rec);
    for (const rec of removed) this.noteWithdrawn(rec.cid, rec.uploaderPub, rec.timestamp, false);
  }

  /** Remember (and persist) an own withdrawal; past the cap the oldest goes, record and all. */
  private noteWithdrawn(cid: string, uploaderPub: string, at: number, persist = true, untold = false): Promise<void> {
    this.withdrawn.delete(cid);
    this.withdrawn.set(cid, at);
    const saved = persist
      ? this.deps.net.saveFileIndexRecord({ cid, uploaderPub, sizeBytes: 0, timestamp: at, removed: true, ...(untold && { untold: true as const }) })
      : Promise.resolve();
    for (const old of this.withdrawn.keys()) {
      if (this.withdrawn.size <= this.maxWithdrawals) break;
      this.withdrawn.delete(old);
      if (!this.index.has(old)) void this.deps.net.deleteFileIndexRecord(old);
    }
    return saved;
  }

  /**
   * A file record of one of this node's OWN accounts — another device's
   * announcement or withdrawal, asked of the archives (`syncFromArchives`):
   * clients do not subscribe to the file topic (DECISIONS.md D8). True if it
   * changed the index.
   */
  adopt(ann: Record<string, unknown>): boolean {
    const a = ann as unknown as FileIndexRecord & { removed?: boolean };
    if (!this.deps.localKeys.has(a.uploaderPub)) return false;
    // ⚠ Only the account's own signature may write its index: the index feeds
    // what the account's storage-commit pays for, and `reannounce` re-signs every record
    // with the account's key — an unsigned one made that a signing oracle.
    if (!isWellFormedFileRecord(ann) || !verifyStorageMsg(ann.signature, payloadFor(ann), ann.uploaderPub)) {
      console.warn(`[StorageManager] Ignored a file announcement for ${String(a.cid).slice(0, 16)}… `
        + `in local account ${String(a.uploaderPub).slice(0, 12)}…'s name — not signed by it`);
      return false;
    }
    // A valid signature never expires, and a copy re-published from another
    // peer is not deduplicated: only a record newer than what this index last
    // took for the CID — announcement or withdrawal — may change it.
    const known = this.index.get(a.cid), newest = Math.max(known?.timestamp ?? -Infinity, this.withdrawn.get(a.cid) ?? -Infinity);
    const sameFile = a.timestamp === newest;
    if (sameFile && !(known?.timestamp === newest && !a.removed && isNewer(a, known))) return false;     // the record this index already took — every sync sees it
    if (a.timestamp < newest) {
      console.log(`[StorageManager] Ignored a file ${a.removed ? 'withdrawal' : 'announcement'} for ${a.cid.slice(0, 16)}… `
        + `signed at ${a.timestamp}, not after this account's record at ${newest} — a replay, or superseded`);
      return false;
    }
    if (a.removed) {
      this.index.delete(a.cid);
      void this.noteWithdrawn(a.cid, a.uploaderPub, a.timestamp);
    } else {
      const record: FileIndexRecord = { cid: a.cid, sizeBytes: a.sizeBytes, mimeType: a.mimeType, timestamp: a.timestamp, uploaderPub: a.uploaderPub, ...formOf(a), ...(a.slices === undefined ? {} : { formAdopted: true as const }) };
      // The same CID is the same bytes, so what this device knows of its visibility still holds.
      if (known?.public) record.public = true;
      this.withdrawn.delete(record.cid);
      this.index.set(record.cid, record);
      this.deps.net.saveFileIndexRecord(record);
    }
    this.deps.emit('file:index-updated');
    return true;
  }

  /**
   * Learn what this node's accounts announced or withdrew on other devices,
   * from the archives — the reader the file topic had (DECISIONS.md D8).
   * `fetchOwn` returns one owner's archived records, tombstones included,
   * unverified: `adopt` checks each signature. Oldest first, so a withdrawal
   * lands after the announcement it withdraws. Returns how many changed the index.
   */
  async syncFromArchives(fetchOwn: (owner: string) => Promise<readonly Record<string, unknown>[]>): Promise<number> {
    let changed = 0;
    for (const owner of [...this.deps.localKeys.keys()]) {
      const records = await fetchOwn(owner).catch(() => []);
      const mine = records.filter(r => r?.uploaderPub === owner)
        .sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
      for (const r of mine) if (this.adopt(r)) changed++;
    }
    return changed;
  }

  /**
   * Drop one own record from memory and IDB — a withdrawal by `owner`, remembered as of
   * `withdrawnAt` so a replay of an older announcement cannot restore it. Nothing if the file
   * was announced after it, or a withdrawal as new is known. `untold`: say it again until an archive shows it.
   */
  async forget(cid: string, owner: string, withdrawnAt: number, untold = false): Promise<void> {
    if ((this.index.get(cid)?.timestamp ?? -Infinity) > withdrawnAt || (this.withdrawn.get(cid) ?? -Infinity) >= withdrawnAt) return;
    this.index.delete(cid);
    await this.noteWithdrawn(cid, owner, withdrawnAt, true, untold);
  }

  /** When this file of these accounts was withdrawn, if it is not published again. */
  withdrawnAt(cid: string): number | undefined { return this.index.has(cid) ? undefined : this.withdrawn.get(cid); }

  /** Forget everything, withdrawals included (testnet reset). */
  clear(): void {
    this.index.clear();
    this.withdrawn.clear();
  }

  /** When a file of these accounts was last withdrawn, as far as this device knows. */
  lastWithdrawal(): number { return Math.max(0, ...this.withdrawn.values()); }
  isOwn(cid: string, owner: string): boolean { return this.index.get(cid)?.uploaderPub === owner; }

  inSlices(cid: string): boolean { return !!this.index.get(cid)?.slices; }

  /** This node's own published files, for the publish record. */
  ownRecords(): Array<{ cid: string; sizeBytes: number }> {
    const out: Array<{ cid: string; sizeBytes: number }> = [];
    // A projection of the own-files index, not a second source that could drift.
    for (const rec of this.index.values()) {
      if (!this.deps.localKeys.has(rec.uploaderPub)) continue;
      out.push({ cid: rec.cid, sizeBytes: rec.sizeBytes ?? 0 });
    }
    return out;
  }

  /**
   * One account's published files with their publish time — its priority
   * order (oldest first holds the free space) and its storage commitment (D2).
   * `sizeBytes` is what others keep of it (kept.ts), not how large the file is.
   */
  filesOf(pub: string): Array<{ cid: string; sizeBytes: number; timestamp: number }> {
    const out: Array<{ cid: string; sizeBytes: number; timestamp: number }> = [];
    for (const rec of this.index.values()) {
      if (rec.uploaderPub === pub) out.push({ cid: rec.cid, sizeBytes: keptBytes(rec.sizeBytes ?? 0, !!rec.slices), timestamp: rec.timestamp });
    }
    return out;
  }

  /**
   * Drop other accounts' file records from memory and IDB — the one-time
   * migration off the global index. Call after keys are registered: with
   * `localKeys` empty it would delete our own records.
   */
  async prune(): Promise<void> {
    if (this.deps.localKeys.size === 0) return;
    let dropped = 0;
    for (const [cid, rec] of [...this.index]) {
      if (this.deps.localKeys.has(rec.uploaderPub)) continue;
      this.index.delete(cid);
      await this.deps.net.deleteFileIndexRecord(cid);
      dropped++;
    }
    if (dropped > 0) {
      console.log(`[StorageManager] Dropped ${dropped} foreign file record(s) — the index is own-files-only now`);
      this.deps.emit('file:index-updated');
    }
  }

  /**
   * Others keep this file another way than its record says: said again, at its old place in the order. True if that was news.
   * Only a device that gives it out calls this; the others adopt it.
   */
  async keptIn(cid: string, uploaderPub: string, slices: boolean, keys: KeyPair): Promise<boolean> {
    const had = this.index.get(cid);
    if (!had || had.uploaderPub !== uploaderPub || !!had.slices === slices) return false;
    const { formAdopted: _, ...rest } = had, record: FileIndexRecord = { ...rest, slices, formAt: Math.max(Date.now(), (had.formAt ?? 0) + 1) };
    this.index.set(cid, record);
    await this.deps.net.saveFileIndexRecord(record);
    this.deps.net.publishFileAnnouncement({ ...announced(record), signature: signStorageMsg(fileAnnouncePayload(record), keys) });
    this.deps.emit('file:index-updated');
    return true;
  }

  /** `isPublic`: stored unencrypted. Private files are announced too, but never get a holder list. */
  async announce(
    cid: string, sizeBytes: number, mimeType: string | undefined, uploaderPub: string, keys: KeyPair, isPublic = false, slices = false,
  ): Promise<void> {
    const { net } = this.deps;
    const timestamp = Date.now(), form = slices ? { slices, formAt: timestamp } : {};
    const signature = signStorageMsg(fileAnnouncePayload({ cid, sizeBytes, uploaderPub, timestamp, ...form }), keys);
    const record: FileIndexRecord = { cid, sizeBytes, mimeType, timestamp, uploaderPub, ...form, ...(isPublic && { public: true as const }) };
    this.withdrawn.delete(cid);
    this.index.set(cid, record);
    await net.saveFileIndexRecord(record);
    const message = { ...announced(record), signature };
    net.publishFileAnnouncement(message);
    this.deps.emit('file:index-updated');
    void this.confirm(cid, uploaderPub, undefined, () =>
      net.publishFileAnnouncement(message));
    this.deps.broadcastStorageStats(uploaderPub, keys).catch(() => {});
  }

  /**
   * Publish, then CHECK with an archive, then republish — a fire-and-forget
   * announcement into an empty mesh is silently dropped (SCREENING.md §7).
   * Four attempts over ~3 min, then the 5-minute re-announce is the backstop.
   * `withdrawnAt`: it is the withdrawal signed then that an archive must show, or a later one.
   */
  async confirm(cid: string, uploaderPub: string, withdrawnAt: number | undefined, republish: () => void): Promise<void> {
    if (!this.archiveProbe) return;                 // no archives wired (tests)
    const what = withdrawnAt !== undefined ? 'withdrawal' : 'announcement';
    for (const delayMs of [5_000, 15_000, 45_000, 120_000]) {
      await new Promise((r) => setTimeout(r, delayMs));
      if (!this.deps.net.isRunning()) return;
      const seen = await this.archiveProbe(cid, uploaderPub).catch(() => null);
      if (withdrawnAt === undefined ? seen?.present && !seen.removed : shows(seen, withdrawnAt)) {
        if (withdrawnAt !== undefined) await this.told(cid, uploaderPub, withdrawnAt);
        console.log(`[StorageManager] ${what} confirmed by an archive for ${cid.slice(0, 16)}…`);
        return;
      }
      console.warn(`[StorageManager] ${what} for ${cid.slice(0, 16)}… not in any archive yet — re-publishing`);
      republish();
    }
    console.warn(`[StorageManager] ${what} for ${cid.slice(0, 16)}… still unconfirmed after 4 attempts — `
      + `leaving it to the 5-minute re-announce`);
  }

  /** Re-sign and re-publish every persisted own record (archives that missed one learn it). */
  async reannounce(): Promise<void> {
    if (!this.deps.net.isRunning()) return;
    const records = await this.deps.net.loadFileIndex();
    for (const rec of records) {
      if (rec.removed) continue;                    // a remembered withdrawal, not a file
      const keys = this.deps.localKeys.get(rec.uploaderPub);
      if (!keys) continue;
      const signature = signStorageMsg(fileAnnouncePayload(rec), keys);
      this.deps.net.publishFileAnnouncement({ ...announced(rec), signature });
    }
    await this.tellAgain(records.filter(r => r.removed && r.untold && this.deps.localKeys.has(r.uploaderPub)));
  }

  /** Holders that missed a deletion, and the person's other devices, learn it from the archives alone: one that reached none is told again. */
  private async tellAgain(untold: FileIndexRecord[]): Promise<void> {
    if (!this.archiveProbe) return;
    untold.sort((a, b) => (a.cid < b.cid ? -1 : 1));
    const from = untold.findIndex(r => r.cid > this.lastTold), turn = from < 0 ? untold : [...untold.slice(from), ...untold.slice(0, from)];
    for (const { cid, uploaderPub, timestamp } of turn.slice(0, TELL_AGAIN_A_ROUND)) {
      this.lastTold = cid;
      // Past that no archive keeps it, so none can show it.
      const over = Date.now() - timestamp > tombstoneRetainMs();
      if (over || shows(await this.archiveProbe(cid, uploaderPub).catch(() => null), timestamp)) { await this.told(cid, uploaderPub, timestamp); continue; }
      const keys = this.deps.localKeys.get(uploaderPub);
      if (!keys || !this.deps.net.isRunning() || this.withdrawn.get(cid) !== timestamp) continue;   // published again meanwhile
      this.deps.net.publishFileAnnouncement({ cid, uploaderPub, sizeBytes: 0, timestamp, removed: true, signature: signStorageMsg(fileRemovePayload(cid, uploaderPub, timestamp), keys) });
    }
  }

  /** An archive shows the withdrawal of `at`. Not if it is no longer this device's last word on the file. */
  private async told(cid: string, uploaderPub: string, at: number): Promise<void> {
    if (this.withdrawn.get(cid) === at) await this.deps.net.saveFileIndexRecord({ cid, uploaderPub, sizeBytes: 0, timestamp: at, removed: true });
  }
}

/** An older withdrawal is not enough: holders asked again after it refuse it. */
const shows = (seen: Awaited<ReturnType<ArchiveProbe>> | null, at: number): boolean => !!seen?.present && seen.removed && (seen.at ?? -Infinity) >= at;
