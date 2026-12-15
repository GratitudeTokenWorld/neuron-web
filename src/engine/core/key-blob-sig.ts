import { hashHex, utf8ToBytes } from './hash.js';
import { sign, verify } from './keys.js';

/**
 * Owner signature over an encrypted-key blob — the ONE builder the client signs
 * with and the relay (and a recovering client) verifies with (SCREENING.md §3).
 *
 * Why it exists: `/keyblob` kept the newest `ts` from anyone, so a stranger
 * could overwrite a victim's blob (no fresh-device recovery) or publish their
 * own under the victim's username. A valid signature proves the ACCOUNT KEY
 * wrote this blob; it does not prove the account owns the username — that
 * binding is the relay's registry and the client's /resolve cross-check.
 *
 * Payload: `keyblob:<network>:<pub>:<username>:<ts>:<sha256 of the covered fields>`
 * with `ts = updatedAt ?? createdAt`. `network` is inside because relays key
 * blobs per network: without it a testnet blob replays onto mainnet.
 */

/**
 * Every content field of `EncryptedKeyBlob` (core/face-store.ts), in signing
 * order. `pub`/`username` ride in the payload head. A field added to the blob
 * must be added HERE, or relays will neither sign-check nor store it
 * (`signedKeyBlobFields` is also the relay's allow-list).
 */
export const KEY_BLOB_SIGNED_FIELDS = [
  'encryptedKeys', 'faceMapHash', 'createdAt', 'updatedAt', 'linkedAnchor',
  'pinSalt', 'pinVersion', 'pinAttemptState', 'pinVerifier', 'encryptedCanonical',
] as const;

export type KeyBlobLike = Record<string, unknown>;

/** The ordering clock of one signer's blobs — never compared across signers. */
export function keyBlobTs(blob: KeyBlobLike | null | undefined): number {
  return Number(blob?.updatedAt ?? blob?.createdAt ?? 0);
}

const isScalar = (v: unknown): v is string | number =>
  typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

/**
 * The canonical signed string, or null when the blob cannot be canonicalised
 * (a non-scalar covered field, no pub/username/encryptedKeys, no usable ts) —
 * such a blob can be neither signed nor verified. Absent and null are the same
 * value, so a JSON round trip (which drops `undefined`) cannot change the payload.
 */
export function keyBlobPayload(blob: KeyBlobLike, network: string): string | null {
  if (!blob || typeof blob.pub !== 'string' || !blob.pub
    || typeof blob.username !== 'string' || !blob.username
    || typeof blob.encryptedKeys !== 'string' || !blob.encryptedKeys) return null;
  const ts = keyBlobTs(blob);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const fields: (string | number | null)[] = [];
  for (const f of KEY_BLOB_SIGNED_FIELDS) {
    const v = blob[f];
    if (v === undefined || v === null) fields.push(null);
    else if (isScalar(v)) fields.push(v);
    else return null;
  }
  // JSON of a flat scalar array: unambiguous (strings are quoted and escaped),
  // so no field can bleed into its neighbour.
  const digest = hashHex(utf8ToBytes(JSON.stringify(fields)));
  return `keyblob:${network}:${blob.pub}:${blob.username}:${ts}:${digest}`;
}

/** Sign with the account's ENGINE private key (hex). Throws on an unsignable blob. */
export function signKeyBlob(blob: KeyBlobLike, network: string, enginePriv: string): string {
  const payload = keyBlobPayload(blob, network);
  if (payload === null) throw new Error('key blob cannot be signed: missing or non-scalar field');
  return sign(payload, enginePriv);
}

/** True iff `blob.sig` is the signature of `blob.pub` over this blob in `network`. */
export function verifyKeyBlobSig(blob: KeyBlobLike | null | undefined, network: string): boolean {
  if (!blob || typeof blob.sig !== 'string' || !blob.sig) return false;
  const payload = keyBlobPayload(blob, network);
  if (payload === null) return false;
  try { return verify(blob.sig, payload, String(blob.pub)); } catch { return false; }
}

/** Exactly what the signature covers plus the signature — nothing unsigned survives. */
export function signedKeyBlobFields(blob: KeyBlobLike): KeyBlobLike {
  const out: KeyBlobLike = { pub: blob.pub, username: blob.username };
  for (const f of KEY_BLOB_SIGNED_FIELDS) {
    if (blob[f] !== undefined && blob[f] !== null) out[f] = blob[f];
  }
  out.sig = blob.sig;
  return out;
}
