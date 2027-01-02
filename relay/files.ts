/**
 * File-record archive: fileKey() → record. Only uploader-SIGNED records (engine
 * key, payload rebuilt from the record's own fields, so an inflated size cannot
 * ride a valid signature) — else forgeries could evict real ones. Owns the
 * store and its dirty bit.
 */

import { verify as engineVerify } from '../src/engine/core/keys.js';
import { MAX_FUTURE_SKEW_MS } from '../src/engine/core/timestamps.js';
import { FILE_QUERY_LIMIT_MAX, isNewer, isWellFormedFileRecord, payloadFor, selectFileRecords, tombstoneExpired } from '../src/engine/content/file-index.js';
import type { FileRecord } from '../src/engine/content/file-index.js';
import { trimFairest } from '../src/engine/net/bounded-store.js';
import { ARCHIVE_ENABLED, FILES_FILE, dlog } from './config.js';
import { atomicWrite, readStoredList } from './persist.js';
import { forgetNetwork } from './network-keys.js';

/** An archived row: the uploader's record plus the network it was archived under. */
export type StoredFileRecord = FileRecord & { network: string };

interface OfCid { rows: Map<string, StoredFileRecord>; live: number }

/**
 * The rows, also by CID and by owner: each `/files` question would else read all 200,000 (SCREENING.md §1c). A CID or an owner costs
 * what it has; only the page of the newest reads them all, so one is kept a while, longer the more rows there are.
 */
class FileStore extends Map<string, StoredFileRecord> {
  private byCid = new Map<string, OfCid>();
  private byOwner = new Map<string, Map<string, StoredFileRecord>>();
  private liveCids = new Map<string, number>();
  private pages = new Map<string, { at: number; page: FileRecord[] }>();

  override set(key: string, r: StoredFileRecord): this {
    this.delete(key);   // insertion order = last update
    super.set(key, r);
    const c = `${r.network}:${r.cid}`, o = `${r.network}:${r.uploaderPub}`;
    let of = this.byCid.get(c), own = this.byOwner.get(o);
    if (!of) this.byCid.set(c, of = { rows: new Map(), live: 0 });
    if (!own) this.byOwner.set(o, own = new Map());
    of.rows.set(key, r);
    own.set(key, r);
    if (!r.removed && of.live++ === 0) this.liveCids.set(r.network, (this.liveCids.get(r.network) ?? 0) + 1);
    return this;
  }

  override delete(key: string): boolean {
    const r = this.get(key);
    if (!r) return false;
    super.delete(key);
    const c = `${r.network}:${r.cid}`, o = `${r.network}:${r.uploaderPub}`, of = this.byCid.get(c)!, own = this.byOwner.get(o)!;
    of.rows.delete(key);
    own.delete(key);
    if (!r.removed && --of.live === 0) this.liveCids.set(r.network, this.liveCids.get(r.network)! - 1);
    if (of.rows.size === 0) this.byCid.delete(c);
    if (own.size === 0) this.byOwner.delete(o);
    return true;
  }

  override clear(): void {
    super.clear();
    for (const m of [this.byCid, this.byOwner, this.liveCids, this.pages]) m.clear();
  }

  ofCid(network: string, cid: string): StoredFileRecord[] { return [...this.byCid.get(`${network}:${cid}`)?.rows.values() ?? []]; }
  ofOwner(network: string, owner: string): StoredFileRecord[] { return [...this.byOwner.get(`${network}:${owner}`)?.values() ?? []]; }
  /** Files with a record that is not withdrawn; however many published one, it is one file. */
  live(network: string): number { return this.liveCids.get(network) ?? 0; }

  newest(network: string, withdrawn: boolean, limit: number | undefined, now = Date.now()): FileRecord[] {
    const key = `${network}:${withdrawn}`, known = this.pages.get(key);
    let page = known?.page;
    if (!known || !page || now < known.at || now - known.at >= Math.floor(this.size / 40)) {
      page = selectFileRecords([...this.values()].filter(r => r.network === network), { withdrawn: withdrawn || undefined, limit: FILE_QUERY_LIMIT_MAX });
      this.pages.set(key, { at: now, page });
    }
    return selectFileRecords(page, { withdrawn: withdrawn || undefined, limit });
  }
}

export const fileStore = new FileStore();
let filesDirty = false;
// Big but bounded, and never silent: past this the humans with most records lose their oldest, AND it is logged.
export const MAX_FILE_RECORDS = 200_000;
// Overflow trims to MAX - headroom, so the full-store sort runs once per 2,000
// writes rather than on every gossiped record (bounded-store.ts).
const FILE_TRIM_HEADROOM = 2_000;
// Tombstone retirement is a full scan, so it runs on a timer, never per write.
export const TOMBSTONE_SWEEP_MS = 60_000;

/**
 * One row per (network, CID, uploader): a timestamp may only order its own
 * signer's records (keyed on CID alone, a future-dated tombstone from anyone
 * replaced the owner's record — SCREENING.md §15).
 */
export function fileKey(network: string, rec: Pick<FileRecord, 'cid' | 'uploaderPub'>) { return `${network}:${rec.cid}:${rec.uploaderPub}`; }

export async function loadFiles() {
  for (const r of await readStoredList<StoredFileRecord>(FILES_FILE)) {
    if (r && r.cid && r.network) fileStore.set(fileKey(r.network, r), r);
  }
  console.log(`[Archive] Loaded ${fileStore.size} file record(s)`);
}
export async function saveFiles() {
  if (!filesDirty) return;
  filesDirty = false;
  await atomicWrite(FILES_FILE, JSON.stringify([...fileStore.values()]));
}

/** Wipe the file index. */
export function clearFiles(network?: string) { forgetNetwork(network, fileStore); filesDirty = true; }

/**
 * Retire expired tombstones, or the archive grows one row per deletion forever.
 * ⚠ The retention assumed a node absent past its lease discards foreign bytes
 * on rejoin; planRejoin KEEPS them since 2026-09-21, so a node away longer than
 * the retention may never learn of a withdrawal. A tombstone outlives its cut
 * by at most one sweep interval, which only ever errs toward telling a holder.
 */
export function retireExpiredTombstones(now = Date.now()) {
  let expired = 0;
  for (const [k, v] of fileStore) {
    if (tombstoneExpired(v, now)) { fileStore.delete(k); expired++; }
  }
  if (expired > 0) {
    filesDirty = true;
    console.log(`[Archive] Retired ${expired} expired tombstone(s)`);
  }
}

/** The human behind this account, or undefined when its open is not archived here; set by engine-blocks.ts. */
let humanOf: (network: string, pub: string) => string | undefined = () => undefined;
export function setFileHumans(fn: typeof humanOf) { humanOf = fn; }

/** Verify a file record's signature against the uploader's ENGINE id (compressed hex, not a JWK). */
function verifyFileSignature(signature: unknown, pub: unknown, payload: string) {
  try { return engineVerify(String(signature), payload, String(pub)); } catch { return false; }
}

/**
 * Admission bound on a record's claimed time (T2, engine/core/timestamps.ts),
 * checked on first sight only, never on reload. A far-future row would outrank
 * every honest one and never reach its retention cut.
 */
export { MAX_FUTURE_SKEW_MS };

/** Archive a file record (verified, newest per uploader wins); true iff it was stored. */
export async function archiveFileRecord(rec: unknown, network: string, now = Date.now()): Promise<boolean> {
  if (!ARCHIVE_ENABLED || !isWellFormedFileRecord(rec)) return false;
  if (Math.max(Number(rec.timestamp), rec.formAt ?? 0) > now + MAX_FUTURE_SKEW_MS) return false;
  const key = fileKey(network, rec);
  const existing = fileStore.get(key);
  // Newest wins within ONE uploader, and a stale re-announcement can never
  // revive that uploader's withdrawal.
  if (existing && !isNewer(rec, existing)) return false;
  if (!verifyFileSignature(rec.signature, rec.uploaderPub, payloadFor(rec))) return false;
  // A tombstone is stored, not deleted: an absent row cannot tell a holder it was withdrawn.
  fileStore.set(key, { ...rec, network });
  filesDirty = true;
  // O(1) per write: expired tombstones go on TOMBSTONE_SWEEP_MS, and the cap
  // scans only when a write pushes the store past it (amortized by headroom).
  // Shares are per human, and keys without an archived open, which are free, have one human's share together. By the
  // signers' own times, one person's flood pushed out everybody's older records: those of owners long away, and the
  // tombstones that keep a deleted file deleted.
  const dropped = trimFairest(fileStore, MAX_FILE_RECORDS, FILE_TRIM_HEADROOM,
    (r) => `${r.network}:${humanOf(r.network, r.uploaderPub) ?? ''}`);
  if (dropped > 0) console.log(`[Archive] File store at cap — dropped ${dropped} record(s), from the humans with most`);
  dlog(`[Archive] Stored file record cid=${String(rec.cid).slice(0, 16)}…${rec.removed ? ' (withdrawn)' : ''}`);
  return true;
}
