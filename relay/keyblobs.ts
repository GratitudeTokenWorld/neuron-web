/**
 * Key-blob archival: pub → { ...blob, network }; a wiped device fetches its
 * blob from here. HTTP only, per-IP limited (G3: the keyblobs gossip topic is
 * gone). Safe to serve: a v3 blob needs face+PIN+share, and the share is never
 * in it. Owns the store and its dirty bit.
 */

import { promises as fs } from 'fs';
import { ARCHIVE_ENABLED, KEYBLOBS_FILE, dlog } from './config.js';
import { atomicWrite } from './persist.js';

export type KeyBlob = Record<string, unknown>;

export const keyBlobStore = new Map<unknown, KeyBlob>();
let keyBlobDirty = false;
export const blobTs = (b: { updatedAt?: unknown; createdAt?: unknown } | null | undefined) => Number(b?.updatedAt ?? b?.createdAt ?? 0);

export async function loadKeyBlobs() {
  try {
    for (const b of JSON.parse(await fs.readFile(KEYBLOBS_FILE, 'utf8'))) keyBlobStore.set(b.pub, b);
    console.log(`[Archive] Loaded ${keyBlobStore.size} key-blob(s)`);
  } catch { /* none yet */ }
}

export async function saveKeyBlobs() {
  if (!keyBlobDirty) return;
  keyBlobDirty = false;
  await atomicWrite(KEYBLOBS_FILE, JSON.stringify([...keyBlobStore.values()]));
}

/** Archive a key-blob from POST /keyblob (keep the newest per account). */
export function archiveKeyBlob(blob: Record<string, unknown> | null | undefined, network: string) {
  if (!ARCHIVE_ENABLED || !blob || !blob.pub || !blob.username || !blob.encryptedKeys) return;
  const existing = keyBlobStore.get(blob.pub);
  if (existing && blobTs(existing) >= blobTs(blob)) return;
  keyBlobStore.set(blob.pub, { ...blob, network });
  keyBlobDirty = true;
  dlog(`[Archive] Stored key-blob user=${blob.username} acct=${String(blob.pub).slice(0, 12)}…`);
}

/** GET /keyblob: the newest blob for `pub`, or (no pub) for `username`, in `network`. */
export function findKeyBlob(network: string, pub: string, username: string) {
  let best: KeyBlob | null = null;
  for (const b of keyBlobStore.values()) {
    if (b.network !== network) continue;
    if (pub ? b.pub !== pub : b.username !== username) continue;
    if (!best || blobTs(b) > blobTs(best)) best = b;
  }
  return best;
}

/** Wipe. */
export function clearKeyBlobs() { keyBlobStore.clear(); keyBlobDirty = true; }
