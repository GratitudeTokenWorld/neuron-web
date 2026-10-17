/**
 * File records for the files this node OWNS — never a network index (that was
 * `O(total files)`). Anything else is asked of the archives (`node.lookupFiles`;
 * ARCHITECTURE.md §8.5). Owns the index and the confirm-with-an-archive loop.
 */

import type { KeyPair } from '../../core/crypto';
import type { Libp2pNetwork, FileIndexRecord } from '../libp2p-network';
import { signStorageMsg } from '../storage-signing';
// One builder for signer and verifier (SCREENING.md §3).
import { fileAnnouncePayload } from '../../engine/content/file-index';

export type ArchiveProbe = (cid: string, uploaderPub: string) => Promise<{ present: boolean; removed: boolean }>;

export class OwnFiles {
  readonly index: Map<string, FileIndexRecord> = new Map();
  /** Asks the archives whether they hold a file record yet — injected by node.ts, which owns the relay bases. */
  private archiveProbe?: ArchiveProbe;

  constructor(private readonly deps: {
    net: Pick<Libp2pNetwork, 'loadFileIndex' | 'saveFileIndexRecord' | 'deleteFileIndexRecord'
      | 'publishFileAnnouncement' | 'isRunning'>;
    localKeys: Map<string, KeyPair>;
    emit: (event: string, ...args: unknown[]) => void;
    broadcastStorageStats: (pub: string, keys: KeyPair) => Promise<void>;
  }) {}

  setArchiveProbe(probe: ArchiveProbe): void {
    this.archiveProbe = probe;
  }

  async load(): Promise<void> {
    const persistedIndex = await this.deps.net.loadFileIndex();
    for (const rec of persistedIndex) this.index.set(rec.cid, rec);
  }

  /**
   * An announcement off the file topic: keep records for our OWN files only.
   * ⚠ Still subscribed to the global topic, so every announcement is received
   * and dropped (ARCHITECTURE.md §13 S5).
   */
  onAnnouncement(ann: Record<string, unknown>): void {
    const a = ann as unknown as FileIndexRecord & { removed?: boolean };
    if (!this.deps.localKeys.has(a.uploaderPub)) return;
    if (a.removed) {
      this.index.delete(a.cid);
      this.deps.net.deleteFileIndexRecord(a.cid);
    } else {
      const record: FileIndexRecord = { cid: a.cid, sizeBytes: a.sizeBytes, mimeType: a.mimeType, timestamp: a.timestamp, uploaderPub: a.uploaderPub };
      this.index.set(record.cid, record);
      this.deps.net.saveFileIndexRecord(record);
    }
    this.deps.emit('file:index-updated');
  }

  /** Drop one record from memory and IDB. */
  forget(cid: string): Promise<void> {
    this.index.delete(cid);
    return this.deps.net.deleteFileIndexRecord(cid);
  }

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

  async announce(cid: string, sizeBytes: number, mimeType: string | undefined, uploaderPub: string, keys: KeyPair): Promise<void> {
    const { net } = this.deps;
    const timestamp = Date.now();
    const signature = signStorageMsg(fileAnnouncePayload({ cid, sizeBytes, uploaderPub, timestamp }), keys);
    const record: FileIndexRecord = { cid, sizeBytes, mimeType, timestamp, uploaderPub };
    this.index.set(cid, record);
    await net.saveFileIndexRecord(record);
    net.publishFileAnnouncement({ ...record, signature });
    this.deps.emit('file:index-updated');
    void this.confirm(cid, uploaderPub, false, () =>
      net.publishFileAnnouncement({ ...record, signature }));
    this.deps.broadcastStorageStats(uploaderPub, keys).catch(() => {});
  }

  /**
   * Publish, then CHECK with an archive, then republish — a fire-and-forget
   * announcement into an empty mesh is silently dropped (SCREENING.md §7).
   * Four attempts over ~3 min, then the 5-minute re-announce is the backstop.
   */
  async confirm(cid: string, uploaderPub: string, expectRemoved: boolean, republish: () => void): Promise<void> {
    if (!this.archiveProbe) return;                 // no archives wired (tests)
    const what = expectRemoved ? 'withdrawal' : 'announcement';
    for (const delayMs of [5_000, 15_000, 45_000, 120_000]) {
      await new Promise((r) => setTimeout(r, delayMs));
      if (!this.deps.net.isRunning()) return;
      const seen = await this.archiveProbe(cid, uploaderPub).catch(() => null);
      if (seen?.present && seen.removed === expectRemoved) {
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
      const keys = this.deps.localKeys.get(rec.uploaderPub);
      if (!keys) continue;
      const signature = signStorageMsg(fileAnnouncePayload(rec), keys);
      this.deps.net.publishFileAnnouncement({ ...rec, signature });
    }
  }
}
