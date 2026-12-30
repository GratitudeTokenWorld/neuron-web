/**
 * Key-blob archival: `${network}:${pub}` → { ...blob, network }; a wiped device
 * fetches its blob from here. HTTP only, per-IP limited (G3: the keyblobs gossip topic is
 * gone). Safe to serve: a v3 blob needs face+PIN+share, and the share is never
 * in it. Owns the store, its username index and its dirty bit.
 *
 * Write rules (an unsigned newest-ts-wins store let anyone overwrite a victim's
 * blob, or answer for the victim's username):
 *  - OWNER-SIGNED: `blob.sig` by `blob.pub` over keyBlobPayload — one builder for
 *    client and relay (SCREENING.md §3). Only the signed fields are stored.
 *  - A USERNAME HAS ONE HOLDER per network: the attested registry's claimant when
 *    this relay has a claim, else the first verified holder. A signature proves
 *    who signed, not that they own the name.
 *  - `ts` orders one signer's blobs only, and may not be > MAX_FUTURE_SKEW_MS ahead.
 *  - Bounded: MAX_KEY_BLOBS, unattested rows evicted before attested ones.
 */

import { keyBlobTs, signedKeyBlobFields, verifyKeyBlobSig } from '../src/engine/core/key-blob-sig.js';
import { trimOldest } from '../src/engine/net/bounded-store.js';
import { ARCHIVE_ENABLED, KEYBLOBS_FILE, dlog } from './config.js';
import { MAX_FUTURE_SKEW_MS } from './files.js';
import { atomicWrite, readStoredList } from './persist.js';
import { nameKey, usernameRegistry, type UsernameClaim } from './usernames.js';
import { forgetNetwork } from './network-keys.js';

export type KeyBlob = Record<string, unknown>;

/**
 * Cap on stored blobs. ASSUMED, not measured: a blob is bounded by the 64 KiB
 * body cap and is typically a few KiB, so this is sized well under the file
 * archive's 200k small rows. Outsider-sized state must have a bound (SCREENING.md).
 */
export const MAX_KEY_BLOBS = 100_000;
/** Trim this far below the cap so the sort is paid once per this many writes (bounded-store.ts). */
export const KEY_BLOB_TRIM_HEADROOM = 1_000;
/** Ranks every unattested row older than every attested one; > any ms timestamp. */
const UNATTESTED_AGE_PENALTY = 1e14;

/** Keyed by network AND pub: one pub's testnet and mainnet blobs are different records. */
export const keyBlobStore = new Map<string, KeyBlob>();
/** `${network}:${username}` → the pub holding that name. A hint: holderOf re-checks it against the store. */
const nameHolder = new Map<string, string>();
const blobKey = (network: string, pub: unknown) => `${network}:${String(pub)}`;
let keyBlobDirty = false;
export const blobTs = keyBlobTs;

const PUB_RE = /^0[23][0-9a-f]{64}$/;

/** The pub whose stored blob carries `username` in `network`, or null. Self-healing: a stale hint is dropped. */
function holderOf(network: string, username: string): string | null {
  const nk = nameKey(network, username);
  const pub = nameHolder.get(nk);
  if (pub === undefined) return null;
  if (keyBlobStore.get(blobKey(network, pub))?.username === username) return pub;
  nameHolder.delete(nk);
  return null;
}

function rebuildNameIndex() {
  nameHolder.clear();
  for (const b of keyBlobStore.values()) nameHolder.set(nameKey(String(b.network), String(b.username)), String(b.pub));
}

const isClaimant = (registry: ReadonlyMap<string, UsernameClaim>, network: unknown, username: unknown, pub: unknown) =>
  String(registry.get(nameKey(String(network), String(username)))?.accountId ?? '').toLowerCase() === String(pub);

export async function loadKeyBlobs() {
  for (const b of await readStoredList<KeyBlob>(KEYBLOBS_FILE)) {
    // Rows were verified on the way in; a row with no signature predates the
    // rule and is dropped (dev data is disposable — no migration).
    if (b && b.pub && b.network && b.username && b.sig) keyBlobStore.set(blobKey(String(b.network), String(b.pub)), b);
  }
  rebuildNameIndex();
  console.log(`[Archive] Loaded ${keyBlobStore.size} key-blob(s)`);
}

export async function saveKeyBlobs() {
  if (!keyBlobDirty) return;
  keyBlobDirty = false;
  await atomicWrite(KEYBLOBS_FILE, JSON.stringify([...keyBlobStore.values()]));
}

/**
 * What POST /keyblob did with a blob. `stale` is not an error: the owner's
 * newer blob is already here.
 */
export type ArchiveBlobResult = 'stored' | 'stale' | 'disabled' | 'malformed' | 'future' | 'bad-signature' | 'name-taken';

/** Archive an owner-signed key-blob from POST /keyblob (rules in the module header). */
export function archiveKeyBlob(
  blob: Record<string, unknown> | null | undefined,
  network: string,
  now = Date.now(),
  registry: ReadonlyMap<string, UsernameClaim> = usernameRegistry,
): ArchiveBlobResult {
  if (!ARCHIVE_ENABLED) return 'disabled';
  if (!blob || typeof blob.pub !== 'string' || !PUB_RE.test(blob.pub)
    || typeof blob.username !== 'string' || !blob.username
    // Names are looked up lower-cased (GET, registry): any other spelling would dodge the binding.
    || blob.username !== blob.username.trim().toLowerCase()
    || typeof blob.encryptedKeys !== 'string' || !blob.encryptedKeys) return 'malformed';
  const { pub, username } = blob;
  const ts = keyBlobTs(blob);
  if (!Number.isFinite(ts) || ts <= 0) return 'malformed';
  // A far-future ts would outrank every later honest update by the same owner.
  if (ts > now + MAX_FUTURE_SKEW_MS) return 'future';
  if (!verifyKeyBlobSig(blob, network)) return 'bad-signature';

  // Who may hold this NAME here. The attested registry is authoritative; with
  // no claim, the first verified holder keeps it (a later stranger cannot take
  // over GET ?username=).
  const claim = registry.get(nameKey(network, username));
  if (claim?.accountId && !isClaimant(registry, network, username, pub)) return 'name-taken';
  const holder = holderOf(network, username);
  if (holder && holder !== pub) {
    if (!claim?.accountId) return 'name-taken';
    // The attested owner displaces a squatter that got here before the claim.
    keyBlobStore.delete(blobKey(network, holder));
    console.log(`[Archive] key-blob name "${username}": attested owner ${pub.slice(0, 12)}… displaced holder ${holder.slice(0, 12)}…`);
  }

  const key = blobKey(network, pub);
  const existing = keyBlobStore.get(key);
  if (existing && keyBlobTs(existing) >= ts) return 'stale';
  if (existing && existing.username !== username && nameHolder.get(nameKey(network, String(existing.username))) === pub) {
    nameHolder.delete(nameKey(network, String(existing.username)));
  }
  keyBlobStore.set(key, { ...signedKeyBlobFields(blob), network });
  nameHolder.set(nameKey(network, username), pub);
  keyBlobDirty = true;
  // Free keypairs are unlimited, so plain oldest-first would let a flood evict
  // dormant honest accounts: rows whose pub the registry attests for their name
  // go last.
  const dropped = trimOldest(keyBlobStore, MAX_KEY_BLOBS, KEY_BLOB_TRIM_HEADROOM,
    (b) => keyBlobTs(b) - (isClaimant(registry, b.network, b.username, b.pub) ? 0 : UNATTESTED_AGE_PENALTY));
  if (dropped > 0) {
    rebuildNameIndex();
    console.log(`[Archive] Key-blob store at cap — dropped ${dropped} oldest blob(s), unattested first`);
  }
  dlog(`[Archive] Stored key-blob user=${username} acct=${pub.slice(0, 12)}…`);
  return 'stored';
}

/** GET /keyblob: the blob for `pub`, or (no pub) of the one holder of `username`, in `network`. */
export function findKeyBlob(
  network: string, pub: string, username: string,
  registry: ReadonlyMap<string, UsernameClaim> = usernameRegistry,
): KeyBlob | null {
  if (pub) return keyBlobStore.get(blobKey(network, pub)) ?? null;
  const holder = holderOf(network, username);
  if (!holder) return null;
  // A claim that arrived after the holder did: never answer the name with a non-claimant.
  const claim = registry.get(nameKey(network, username));
  if (claim?.accountId && !isClaimant(registry, network, username, holder)) return null;
  return keyBlobStore.get(blobKey(network, holder)) ?? null;
}

/** Wipe. */
export function clearKeyBlobs(network?: string) { forgetNetwork(network, keyBlobStore, nameHolder); keyBlobDirty = true; }
