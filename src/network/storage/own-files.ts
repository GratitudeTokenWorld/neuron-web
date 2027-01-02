/**
 * File records for the files this node OWNS — never a network index (that was
 * `O(total files)`). Anything else is asked of the archives (`node.lookupFiles`;
 * ARCHITECTURE.md §8.5). Owns the index and the confirm-with-an-archive loop.
 */

import type { KeyPair } from '../../core/crypto';
import type { Libp2pNetwork, FileIndexRecord } from '../libp2p-network';
import { signStorageMsg, verifyStorageMsg } from '../storage-signing';
// One builder for signer and verifier (SCREENING.md §3).
import { fileAnnouncePayload, fileRemovePayload, isNewer, isWellFormedFileRecord, payloadFor, tombstoneRetainMs, datedAt, ranksAt, withdrawalTimes, FILE_QUERY_LIMIT_MAX, type FileRecord } from '../../engine/content/file-index';
import { keptBytes } from './kept';

/** `at`: the time the record it shows has among its signer's (`ranksAt`). */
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

/** Own files one sync asks about by name, in turn, once the page of withdrawals is full. */
export const ASK_BY_NAME_A_ROUND = 20;

/** Where the last round of `tellAgain` and of `askByName` ended. */
const LAST_TOLD_KEY = 'neuron_last_told', LAST_NAMED_KEY = 'neuron_last_named';

/** The names from the one after `last` on, and round again: those nobody answers for hold up no others. */
function inTurn<T extends { cid: string }>(all: T[], last: string): T[] {
  all.sort((a, b) => (a.cid < b.cid ? -1 : 1));
  const from = all.findIndex(r => r.cid > last);
  return from < 0 ? all : [...all.slice(from), ...all.slice(0, from)];
}

const triedAgain = (e: unknown): void => console.warn('[StorageManager] A withdrawal is not written down, tried again with the next announcements:', e);

type Times = Pick<FileRecord, 'timestamp' | 'upTo'>;

/** The withdrawal of a file as the archives take it, whatever this device's clock did before `now`: it takes back all dated before `at`. */
export function withdrawalRecord(cid: string, uploaderPub: string, at: number, keys: KeyPair, now = Date.now()): FileRecord & Record<string, unknown> {
  const { timestamp, upTo } = withdrawalTimes(at, now);
  return { cid, uploaderPub, sizeBytes: 0, timestamp, ...(upTo !== undefined && { upTo }), removed: true, signature: signStorageMsg(fileRemovePayload(cid, uploaderPub, timestamp, upTo), keys) };
}

/** A record as published: `public` stays on this device (D32 (a)), and where it heard the form. */
function announced(rec: FileIndexRecord): Omit<FileIndexRecord, 'public' | 'formAdopted'> {
  const { public: _local, formAdopted: _from, ...wire } = rec;
  return wire;
}

const formOf = (r: FileIndexRecord): Pick<FileIndexRecord, 'slices' | 'formAt'> => (r.slices === undefined ? {} : { slices: r.slices, formAt: r.formAt });

export class OwnFiles {
  readonly index: Map<string, FileIndexRecord> = new Map();
  /**
   * Own CID → the times of its withdrawal (the owner's own clock — T3). Persisted
   * as a `removed` record in place of the file's; oldest out past the cap, and
   * replaced when the owner publishes the CID again.
   */
  private readonly withdrawn = new Map<string, Times>();
  /** Those of them whose record the disk has not taken yet: tried again each round, until it is written or the file is published again. */
  private readonly unwritten = new Map<string, FileIndexRecord>();
  /** Asks the archives whether they hold a file record yet — injected by node.ts, which owns the relay bases. */
  private archiveProbe?: ArchiveProbe;

  constructor(private readonly deps: {
    net: Pick<Libp2pNetwork, 'loadFileIndex' | 'saveFileIndexRecord' | 'deleteFileIndexRecord'
      | 'publishFileAnnouncement' | 'isRunning'>;
    localKeys: Map<string, KeyPair>;
    emit: (event: string, ...args: unknown[]) => void;
    broadcastStorageStats: (pub: string, keys: KeyPair) => Promise<void>;
    /** Outlives a restart: the last file each round in turn asked about, or a device opened for minutes at a time asks about the same few for ever. */
    memory: { get(key: string): string | null; set(key: string, value: string): void };
  }, private readonly maxWithdrawals = MAX_OWN_WITHDRAWALS) {}

  setArchiveProbe(probe: ArchiveProbe): void {
    this.archiveProbe = probe;
  }

  async load(): Promise<void> {
    const persistedIndex = await this.deps.net.loadFileIndex();
    const removed = persistedIndex.filter(r => r.removed).sort((a, b) => ranksAt(a) - ranksAt(b));
    for (const rec of persistedIndex) if (!rec.removed) this.index.set(rec.cid, rec);
    for (const rec of removed) this.noteWithdrawn(rec.cid, rec.uploaderPub, rec, false);
  }

  /** Remember (and persist) an own withdrawal; past the cap the oldest goes, record and all. */
  private noteWithdrawn(cid: string, uploaderPub: string, { timestamp, upTo }: Times, persist = true, untold = false): Promise<void> {
    const times: Times = { timestamp, ...(upTo !== undefined && { upTo }) };
    this.withdrawn.delete(cid);
    this.withdrawn.set(cid, times);
    const saved = persist
      ? this.write({ cid, uploaderPub, sizeBytes: 0, ...times, removed: true, ...(untold && { untold: true as const }) })
      : Promise.resolve();
    for (const old of this.withdrawn.keys()) {
      if (this.withdrawn.size <= this.maxWithdrawals) break;
      this.withdrawn.delete(old);
      this.unwritten.delete(old);
      if (!this.index.has(old)) void this.deps.net.deleteFileIndexRecord(old);
    }
    return saved;
  }

  private async write(rec: FileIndexRecord): Promise<void> {
    this.unwritten.set(rec.cid, rec);
    await this.deps.net.saveFileIndexRecord(rec);
    if (this.unwritten.get(rec.cid) === rec) this.unwritten.delete(rec.cid);
  }

  /** The record of a file that is there. One the disk does not take stops nothing: it counts here, and after a restart the archives show it (`syncFromArchives`). */
  private async keep(rec: FileIndexRecord): Promise<void> {
    try { await this.deps.net.saveFileIndexRecord(rec); } catch (e) { console.warn(`[StorageManager] The record of ${rec.cid.slice(0, 16)}… is not written down:`, e); }
  }

  /** The withdrawal of this file is on the disk once this resolves; rejects if the disk still does not take it. */
  async writeDown(cid: string): Promise<void> {
    const rec = this.unwritten.get(cid);
    if (rec) await this.write(rec);
  }

  /** Whose file it was, if its withdrawal is not written down. */
  unwrittenOf(cid: string): string | undefined { return this.unwritten.get(cid)?.uploaderPub; }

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
    const known = this.index.get(a.cid), newest = Math.max(known?.timestamp ?? -Infinity, this.withdrawnTo(a.cid)), at = ranksAt(a);
    const sameFile = at === newest;
    if (sameFile && !(known?.timestamp === newest && !a.removed && isNewer(a, known))) return false;     // the record this index already took — every sync sees it
    if (at < newest) {
      console.log(`[StorageManager] Ignored a file ${a.removed ? 'withdrawal' : 'announcement'} for ${a.cid.slice(0, 16)}… `
        + `signed at ${at}, not after this account's record at ${newest} — a replay, or superseded`);
      return false;
    }
    if (a.removed) {
      this.index.delete(a.cid);
      void this.noteWithdrawn(a.cid, a.uploaderPub, a).catch(triedAgain);
    } else {
      const record: FileIndexRecord = { cid: a.cid, sizeBytes: a.sizeBytes, mimeType: a.mimeType, timestamp: a.timestamp, uploaderPub: a.uploaderPub, ...formOf(a), ...(a.slices === undefined ? {} : { formAdopted: true as const }) };
      // The same CID is the same bytes, so what this device knows of its visibility still holds.
      if (known?.public) record.public = true;
      this.withdrawn.delete(record.cid);
      this.unwritten.delete(record.cid);
      this.index.set(record.cid, record);
      void this.keep(record);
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
   *
   * A page shows the newest withdrawals alone. Once one is full, older ones may be missing from it, so this account's files are asked
   * about by name too, a few a round (`fetchNamed`).
   */
  async syncFromArchives(
    fetchOwn: (owner: string) => Promise<readonly Record<string, unknown>[]>,
    fetchNamed?: (owner: string, cid: string) => Promise<readonly Record<string, unknown>[]>,
  ): Promise<number> {
    let changed = 0;
    const full = new Set<string>();
    for (const owner of [...this.deps.localKeys.keys()]) {
      const records = await fetchOwn(owner).catch(() => []);
      if (records.filter(r => r?.removed).length >= FILE_QUERY_LIMIT_MAX) full.add(owner);
      changed += this.adoptAll(owner, records);
    }
    return fetchNamed && full.size > 0 ? changed + await this.askByName(full, fetchNamed) : changed;
  }

  private adoptAll(owner: string, records: readonly Record<string, unknown>[]): number {
    const rank = (r: Record<string, unknown>) => Number(r.upTo ?? r.timestamp);
    return records.filter(r => r?.uploaderPub === owner).sort((a, b) => rank(a) - rank(b)).filter(r => this.adopt(r)).length;
  }

  /** The two turns as this run knows them, for where nothing can be kept. */
  private readonly ends = new Map<string, string>();
  private lastOf(key: string): string {
    let kept: string | null = null;
    try { kept = this.deps.memory.get(key); } catch { /* as at a first start */ }
    return this.ends.get(key) ?? kept ?? '';
  }
  private endAt(key: string, cid: string): void {
    this.ends.set(key, cid);
    try { this.deps.memory.set(key, cid); } catch { /* the next start begins where this one did */ }
  }

  /** Also about a file the page of live ones shows: a relay that missed its withdrawal shows it there for good. */
  private async askByName(owners: ReadonlySet<string>, fetchNamed: (owner: string, cid: string) => Promise<readonly Record<string, unknown>[]>): Promise<number> {
    const turn = inTurn([...this.index.values()].filter(r => owners.has(r.uploaderPub)), this.lastOf(LAST_NAMED_KEY)).slice(0, ASK_BY_NAME_A_ROUND);
    const answers = await Promise.all(turn.map(r => fetchNamed(r.uploaderPub, r.cid).catch(() => [])));
    this.endAt(LAST_NAMED_KEY, turn.at(-1)?.cid ?? '');
    return turn.reduce((n, r, i) => n + this.adoptAll(r.uploaderPub, answers[i]!.filter(a => a?.cid === r.cid)), 0);
  }

  /**
   * Drop one own record from memory and IDB — a withdrawal by `owner` of all dated before
   * `withdrawnAt`, remembered so a replay of an older announcement cannot restore it. Nothing if the file
   * was announced after it, or a withdrawal as new is known. `untold`: say it again until an archive shows it.
   * Counts at once. Rejects if the disk does not take the record: it is tried again (`writeDown`, `reannounce`).
   */
  async forget(cid: string, owner: string, withdrawnAt: number, untold = false): Promise<void> {
    if ((this.index.get(cid)?.timestamp ?? -Infinity) > withdrawnAt) return;
    if (this.withdrawnTo(cid) >= withdrawnAt) return this.writeDown(cid);
    this.index.delete(cid);
    await this.noteWithdrawn(cid, owner, withdrawalTimes(withdrawnAt, Date.now()), true, untold);
  }

  private withdrawnTo(cid: string): number { const w = this.withdrawn.get(cid); return w ? ranksAt(w) : -Infinity; }

  /** Up to when this file of these accounts is withdrawn, if it is not published again. May be ahead. */
  withdrawnAt(cid: string): number | undefined { return this.index.has(cid) || !this.withdrawn.has(cid) ? undefined : this.withdrawnTo(cid); }

  /** Forget everything, withdrawals included (testnet reset). */
  clear(): void {
    this.index.clear();
    this.withdrawn.clear();
    this.unwritten.clear();
  }

  /** When a file of these accounts was last withdrawn, as far as this device knows. */
  lastWithdrawal(): number { const now = Date.now(); return Math.max(0, ...[...this.withdrawn.values()].map(w => datedAt(w, now))); }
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
    await this.keep(record);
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
    this.unwritten.delete(cid);
    this.index.set(cid, record);
    await this.keep(record);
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
   * `withdrawnAt`: it is the withdrawal up to then that an archive must show, or a later one.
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
    for (const cid of [...this.unwritten.keys()]) await this.writeDown(cid).catch(triedAgain);
    const records = await this.deps.net.loadFileIndex();
    for (const rec of records) {
      if (rec.removed) { await this.datedRight(rec); continue; }   // a remembered withdrawal, not a file
      const keys = this.deps.localKeys.get(rec.uploaderPub);
      if (!keys || this.unwritten.has(rec.cid)) continue;          // deleted, though the disk still says otherwise
      const signature = signStorageMsg(fileAnnouncePayload(rec), keys);
      this.deps.net.publishFileAnnouncement({ ...announced(rec), signature });
    }
    await this.tellAgain(records.filter(r => r.removed && r.untold && this.deps.localKeys.has(r.uploaderPub)));
  }

  /** A deletion made while the clock was ahead counts from when this is found out, or `lastWithdrawal` would lie ahead for as long. What it takes back stays. */
  private async datedRight(rec: FileIndexRecord): Promise<void> {
    const now = Date.now();
    if (rec.timestamp <= now || this.withdrawn.get(rec.cid)?.timestamp !== rec.timestamp) return;
    Object.assign(rec, withdrawalTimes(ranksAt(rec), now));
    await this.noteWithdrawn(rec.cid, rec.uploaderPub, rec, true, !!rec.untold).catch(triedAgain);
  }

  /** Holders that missed a deletion, and the person's other devices, learn it from the archives alone: one that reached none is told again. */
  private async tellAgain(untold: FileIndexRecord[]): Promise<void> {
    if (!this.archiveProbe) return;
    for (const rec of inTurn(untold, this.lastOf(LAST_TOLD_KEY)).slice(0, TELL_AGAIN_A_ROUND)) {
      const { cid, uploaderPub } = rec, at = ranksAt(rec);
      this.endAt(LAST_TOLD_KEY, cid);
      // Past that no archive keeps it, so none can show it.
      const over = Date.now() - datedAt(rec, Date.now()) > tombstoneRetainMs();
      if (over || shows(await this.archiveProbe(cid, uploaderPub).catch(() => null), at)) { await this.told(cid, uploaderPub, at); continue; }
      const keys = this.deps.localKeys.get(uploaderPub);
      if (!keys || !this.deps.net.isRunning() || this.withdrawnTo(cid) !== at) continue;   // published again meanwhile
      this.deps.net.publishFileAnnouncement(withdrawalRecord(cid, uploaderPub, at, keys));
    }
  }

  /** An archive shows the withdrawal of `at`. Not if it is no longer this device's last word on the file. */
  private async told(cid: string, uploaderPub: string, at: number): Promise<void> {
    if (this.withdrawnTo(cid) === at) await this.write({ cid, uploaderPub, sizeBytes: 0, ...this.withdrawn.get(cid)!, removed: true }).catch(triedAgain);
  }
}

/** An older withdrawal is not enough: holders asked again after it refuse it. */
const shows = (seen: Awaited<ReturnType<ArchiveProbe>> | null, at: number): boolean => !!seen?.present && seen.removed && (seen.at ?? -Infinity) >= at;
