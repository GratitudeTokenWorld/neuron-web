/**
 * File-record archive: fileKey() → record. Only uploader-SIGNED records (engine
 * key, payload rebuilt from the record's own fields, so an inflated size cannot
 * ride a valid signature) — else forgeries could evict real ones. Owns the
 * store and its dirty bit.
 */

import { verify as engineVerify } from '../src/engine/core/keys.js';
import { MAX_FUTURE_SKEW_MS } from '../src/engine/core/timestamps.js';
import { isWellFormedFileRecord, payloadFor, tombstoneExpired } from '../src/engine/content/file-index.js';
import type { FileRecord } from '../src/engine/content/file-index.js';
import { trimOldest } from '../src/engine/net/bounded-store.js';
import { ARCHIVE_ENABLED, FILES_FILE, dlog } from './config.js';
import { atomicWrite, readStoredList } from './persist.js';

/** An archived row: the uploader's record plus the network it was archived under. */
export type StoredFileRecord = FileRecord & { network: string };

export const fileStore = new Map<string, StoredFileRecord>();
let filesDirty = false;
// Big but bounded, and never silent: past this the oldest are dropped AND logged.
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
export function clearFiles() { fileStore.clear(); filesDirty = true; }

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

/** Is this account's open archived here (engine-blocks.ts → engineBlockStore.hasOpen); set there. */
let opened: (network: string, pub: string) => boolean = () => false;
export function setFileOpenGate(fn: typeof opened) { opened = fn; }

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
  if (Number(rec.timestamp) > now + MAX_FUTURE_SKEW_MS) return false;
  const key = fileKey(network, rec);
  const existing = fileStore.get(key);
  // Newest wins within ONE uploader, and a stale re-announcement can never
  // revive that uploader's withdrawal.
  if (existing && Number(existing.timestamp) >= Number(rec.timestamp)) return false;
  if (!verifyFileSignature(rec.signature, rec.uploaderPub, payloadFor(rec))) return false;
  // A tombstone is stored, not deleted: an absent row cannot tell a holder it was withdrawn.
  fileStore.set(key, { ...rec, network });
  filesDirty = true;
  // O(1) per write: expired tombstones go on TOMBSTONE_SWEEP_MS, and the cap
  // sorts only when a write pushes the store past it (amortized by headroom).
  // Keys without an archived open go first: they are free, and a flood of them
  // pushed out people's records, and with a record its holder list.
  const dropped = trimOldest(fileStore, MAX_FILE_RECORDS, FILE_TRIM_HEADROOM,
    (r) => Number(r.timestamp) - (opened(r.network, r.uploaderPub) ? 0 : Number.MAX_SAFE_INTEGER));
  if (dropped > 0) console.log(`[Archive] File store at cap — dropped ${dropped} record(s), accounts without an open first`);
  dlog(`[Archive] Stored file record cid=${String(rec.cid).slice(0, 16)}…${rec.removed ? ' (withdrawn)' : ''}`);
  return true;
}
