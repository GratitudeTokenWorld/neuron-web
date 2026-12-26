/**
 * Face+PIN(+relay share) encrypted key storage. Current scheme, pinVersion=3:
 *   faceBytes  = PBKDF2-SHA256(quantizedDescriptor, per-account salt, 100k)   32 bytes
 *   pinBytes   = PBKDF2-SHA512(pin, pinSalt, 600k)                            32 bytes
 *   shareBytes = 32 random bytes held ONLY by the relays, released to a live
 *                nid-matched face under server-side backoff (/recovery-share/release)
 *   encryptedKeys      = AES-GCM(XOR(faceBytes, pinBytes, shareBytes), KeyPairJSON)
 *   encryptedCanonical = AES-GCM(XOR(pinBytes, shareBytes), canonical descriptor)
 *
 * Factors sealed inside one public blob are worth only the weakest: v2 sealed
 * the canonical under the PIN alone, so the PIN (~50 min offline) opened keys
 * AND biometric — proven by attack. With v3, blob + PIN gets nothing, and a
 * rogue relay (blob + share) still needs the PIN. ARCHITECTURE.md §10.3.
 *
 * The pinVerifier and the in-blob attempt counter are UX only; the enforced
 * limit is the relay-side release backoff.
 * pinVersion: 0 = face-only, 1 = PIN-outer/face-inner layers, 2 = XOR(face,pin)
 * with PIN-sealed canonical (the flaw), 3 = current.
 */

import { KeyPair } from './crypto';
// The pure face modules directly — not ./face-verify, which loads the model libs.
import { deriveFaceKey, deriveFaceRawBits, encryptWithFaceKey, decryptWithFaceKey } from './face/face-crypto';
import { quantizeDescriptor, compareFaces, MATCH_THRESHOLD, readCanonical, writeCanonical } from './face/matching';
import { FACE_MODEL } from './face/sface';
import { debugMetrics } from './face/debug';
import { bytesToHex } from '../engine/core/hash';
import {
  derivePinKey,
  derivePinRawBits,
  encryptWithPinKey,
  decryptWithPinKey,
  generatePinSalt,
  PinAttemptState,
} from './pin-crypto';

export interface EncryptedKeyBlob {
  /** v3: AES-GCM(XOR(face,pin,share), KeyPairJSON); v2: XOR(face,pin); v0/1: legacy layers */
  encryptedKeys: string;
  /** SHA-256 hash of quantized face descriptor (public reference) */
  faceMapHash: string;
  username: string;
  /** On-chain account identity (engine compressed-hex pubkey). Also the face-key salt. */
  pub: string;
  createdAt: number;
  /** SHA-256(encryptedKeys:faceMapHash:pub) - ties blob to account on-chain */
  linkedAnchor?: string;
  /** base64 32-byte PBKDF2 salt for PIN key derivation */
  pinSalt?: string;
  /** 0..3, see the module header; 3 = custody-split (third factor on the relays). */
  pinVersion?: number;
  /**
   * JSON {failedAttempts, lockedUntil} under the ENROLLMENT face key
   * (`deriveFaceKey(quantize(canonical), pub)`), never a live-scan key, which
   * cannot reproduce the bins. Readable only after recovery: carries state, enforces nothing.
   */
  pinAttemptState?: string;
  /** AES-GCM(pinKey, "PINOK") - allows verifying PIN without decrypting full key blob */
  pinVerifier?: string;
  /**
   * The averaged pre-quantization descriptor the face key derives from (a live
   * scan cannot reproduce the bins). v3: under XOR(pin, share), so neither a
   * PIN-cracker nor a rogue relay reads it; v1/v2: under the PIN alone.
   */
  encryptedCanonical?: string;
  /** Unix ms of the last modification; the newest copy wins (relay /keyblob and local IDB). */
  updatedAt?: number;
}

// ── Combined key derivation ───────────────────────────────────────────────────

/**
 * XOR 32-byte factors into one AES-256-GCM key. Information-theoretic: missing
 * any one uniformly random input leaves the full 2^256 keyspace (unlike layered
 * encryption, attackable shell by shell).
 */
async function xorKey(...parts: Uint8Array[]): Promise<CryptoKey> {
  const xored = new Uint8Array(32);
  for (const p of parts) {
    for (let i = 0; i < 32; i++) xored[i] ^= p[i];
  }
  return crypto.subtle.importKey('raw', xored as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** v2 pair key — XOR(faceBytes, pinBytes); kept for reading/updating v2 blobs. */
export async function deriveCombinedKey(faceBytes: Uint8Array, pinBytes: Uint8Array): Promise<CryptoKey> {
  return xorKey(faceBytes, pinBytes);
}

/** v3 outer key — XOR(faceBytes, pinBytes, shareBytes). All three or nothing. */
export async function deriveTripleKey(faceBytes: Uint8Array, pinBytes: Uint8Array, shareBytes: Uint8Array): Promise<CryptoKey> {
  return xorKey(faceBytes, pinBytes, shareBytes);
}

/**
 * The recovery share (32 random bytes). Its value is WHERE it lives — on the
 * relays, nid-bound, behind the release gate — so never put it in the blob, a log or gossip.
 */
export function generateRecoveryShare(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

// ── linkedAnchor computation ──────────────────────────────────────────────────

async function computeLinkedAnchor(encryptedKeys: string, faceMapHash: string, pub: string): Promise<string> {
  const input = `${encryptedKeys}:${faceMapHash}:${pub}`;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(buf));
}

// ── Attempt state (stored inside blob, face-key-encrypted) ────────────────────

async function encryptAttemptState(state: Pick<PinAttemptState, 'failedAttempts' | 'lockedUntil'>, faceKey: CryptoKey): Promise<string> {
  return encryptWithFaceKey(JSON.stringify(state), faceKey);
}

async function decryptAttemptState(encrypted: string, faceKey: CryptoKey): Promise<Pick<PinAttemptState, 'failedAttempts' | 'lockedUntil'> | null> {
  const raw = await decryptWithFaceKey(encrypted, faceKey);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Pick<PinAttemptState, 'failedAttempts' | 'lockedUntil'>;
  } catch {
    return null;
  }
}

const NO_ATTEMPTS: Pick<PinAttemptState, 'failedAttempts' | 'lockedUntil'> = { failedAttempts: 0, lockedUntil: 0 };

/**
 * Read the attempt counter with the key it was WRITTEN under — the enrollment
 * canonical's, never the live scan's (a fresh frame cannot reproduce 0.1 bins;
 * a live-scan key never once decrypted it). Best-effort: a missing or corrupt
 * counter must not block a legitimate recovery.
 */
async function readAttemptState(
  blob: EncryptedKeyBlob,
  faceKey: CryptoKey,
): Promise<Pick<PinAttemptState, 'failedAttempts' | 'lockedUntil'>> {
  if (!blob.pinAttemptState) return NO_ATTEMPTS;
  return (await decryptAttemptState(blob.pinAttemptState, faceKey)) ?? NO_ATTEMPTS;
}

// ── Blob creation ─────────────────────────────────────────────────────────────

/**
 * Create an encrypted key blob. `pin` + `recoveryShare` → pinVersion=3, the only
 * mode new accounts use (the share goes to the relays, never into the blob).
 * `pin` alone → v2, kept for legacy readers/tests only: never create one in app
 * code, it is PIN-strength only. Neither → v0 face-only.
 */
export async function createEncryptedKeyBlob(
  keys: KeyPair,
  username: string,
  canonicalDescriptor: number[],
  faceMapHash: string,
  pin?: string,
  /**
   * On-chain account identity, stored as `blob.pub` and used as the face-key and
   * linkedAnchor salt. Must equal the registered id, or loadAccount, the anchor
   * check and PIN/face changes disagree. Defaults to keys.pub for legacy/test callers.
   */
  accountId: string = keys.pub,
  /** 32 random bytes from generateRecoveryShare(); presence selects pinVersion=3. */
  recoveryShare?: Uint8Array,
): Promise<EncryptedKeyBlob> {
  if (recoveryShare && (!pin || recoveryShare.length !== 32)) {
    // A share without a PIN would make the relay the sole gate on the keys;
    // a short share would silently shrink the keyspace. Both are caller bugs.
    throw new Error('recoveryShare requires a PIN and must be 32 bytes');
  }
  const quantized = quantizeDescriptor(canonicalDescriptor);
  // Enrollment-canonical face key: seals pinAttemptState (and v0's keys);
  // recoverKeysWithFace re-derives exactly this key from the stored canonical.
  const faceKey = await deriveFaceKey(quantized, accountId);
  const keysJson = JSON.stringify(keys);

  let encryptedKeys: string;
  let pinSalt: string | undefined;
  let pinVersion = 0;
  let pinVerifier: string | undefined;
  let encryptedCanonical: string | undefined;

  if (pin !== undefined) {
    const saltBytes = generatePinSalt();
    let binary = '';
    for (let i = 0; i < saltBytes.length; i++) binary += String.fromCharCode(saltBytes[i]);
    pinSalt = btoa(binary);

    // One PBKDF2 call for the PIN - reuse pinBytes for both pinKey and combined key
    const pinBytes = await derivePinRawBits(pin, saltBytes);
    const pinKey = await crypto.subtle.importKey('raw', pinBytes as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const faceBytes = await deriveFaceRawBits(quantized, accountId);

    if (recoveryShare) {
      // v3: keys under all three factors; canonical under PIN+share, out of reach
      // of a PIN-cracker AND a rogue relay — each holds one factor, not two.
      const outerKey = await deriveTripleKey(faceBytes, pinBytes, recoveryShare);
      encryptedKeys = await encryptWithPinKey(keysJson, outerKey);
      encryptedCanonical = await encryptWithPinKey(
        writeCanonical(canonicalDescriptor),
        await xorKey(pinBytes, recoveryShare),
      );
      pinVersion = 3;
    } else {
      // v2 (legacy readers/tests only): XOR(face,pin), canonical under PIN alone.
      const sharedKey = await deriveCombinedKey(faceBytes, pinBytes);
      encryptedKeys = await encryptWithPinKey(keysJson, sharedKey);
      encryptedCanonical = await encryptWithPinKey(writeCanonical(canonicalDescriptor), pinKey);
      pinVersion = 2;
    }

    pinVerifier = await encryptWithPinKey('PINOK', pinKey);
  } else {
    encryptedKeys = await encryptWithFaceKey(keysJson, faceKey);
  }

  const linkedAnchor = await computeLinkedAnchor(encryptedKeys, faceMapHash, accountId);

  const blob: EncryptedKeyBlob = {
    encryptedKeys,
    faceMapHash,
    username,
    pub: accountId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    linkedAnchor,
    pinVersion,
    pinSalt,
    pinVerifier,
    encryptedCanonical,
    pinAttemptState: await encryptAttemptState({ failedAttempts: 0, lockedUntil: 0 }, faceKey),
  };

  return blob;
}

// ── Blob verification ─────────────────────────────────────────────────────────

export async function verifyKeyBlobHash(blob: EncryptedKeyBlob, expectedAnchor: string): Promise<boolean> {
  const computed = await computeLinkedAnchor(blob.encryptedKeys, blob.faceMapHash, blob.pub);
  return computed === expectedAnchor;
}

// ── Attempt state update ──────────────────────────────────────────────────────

/**
 * Re-encrypt the in-blob attempt state. `faceKey` MUST be the enrollment-canonical
 * key (the one `recoverKeysWithFace` returns, or the new canonical's on a face
 * change); a live-scan key writes a counter nothing can read. Only reachable
 * after a successful recovery — failures count in IndexedDB (`recordPinFailure`).
 */
export async function updateAttemptStateInBlob(
  blob: EncryptedKeyBlob,
  faceKey: CryptoKey,
  state: Pick<PinAttemptState, 'failedAttempts' | 'lockedUntil'>,
): Promise<EncryptedKeyBlob> {
  return {
    ...blob,
    updatedAt: Date.now(),
    pinAttemptState: await encryptAttemptState(state, faceKey),
  };
}

// ── Key recovery ──────────────────────────────────────────────────────────────

/**
 * The biometric gate, logging its distance to the `[face]` trace on PASS as well
 * as FAIL: a stranger and an owner missing by a hair are otherwise
 * indistinguishable, and a threshold can only be judged against the distribution
 * of real successes. ARCHITECTURE.md §10.6.
 */
function matchOrLog(stored: { model: string; descriptor: number[] }, liveDescriptor: number[]): boolean {
  if (stored.model !== FACE_MODEL) { // numbers of two models have no distance: refuse, never compare
    debugMetrics(`recovery refused: stored face is from model ${stored.model}, this app runs ${FACE_MODEL}`);
    return false;
  }
  const { distance, match } = compareFaces(stored.descriptor, liveDescriptor);
  debugMetrics(
    `recovery match distance=${distance.toFixed(3)} threshold=${MATCH_THRESHOLD} ` +
    `margin=${(MATCH_THRESHOLD - distance).toFixed(3)} ${match ? 'PASS' : 'FAIL'}`,
  );
  return match;
}

export interface RecoveryResult {
  keys: KeyPair;
  faceKey: CryptoKey;
  attemptState: Pick<PinAttemptState, 'failedAttempts' | 'lockedUntil'>;
  /** v3: whether this device's own face comparison agreed (false only with `relayMatched`). */
  deviceMatched?: boolean;
}

/** Is this the blob's PIN? The verifier is in the public blob, so asking BEFORE the camera session gives nothing away. No verifier: true. */
export async function isBlobPin(blob: Pick<EncryptedKeyBlob, 'pinSalt' | 'pinVerifier'>, pin: string): Promise<boolean> {
  if (!blob.pinSalt || !blob.pinVerifier) return true;
  const bits = await derivePinRawBits(pin, Uint8Array.from(atob(blob.pinSalt), c => c.charCodeAt(0)));
  const key = await crypto.subtle.importKey('raw', bits as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return (await decryptWithPinKey(blob.pinVerifier, key)) === 'PINOK';
}

/**
 * Recover keys from a blob with a face scan, PIN and (v3, REQUIRED) the recovery
 * share — from the relay release gate or this device's cache. Reads pinVersion
 * 0–3. Null on wrong face, PIN or share.
 *
 * `relayMatched`: both relays just matched this very session's face and released the share for it. The v3 keys derive
 * from the STORED face, so this device's own comparison then guards nothing — whoever holds PIN and share runs their own
 * code — and can only lock an owner out on a device whose measurement differs (2026-12-26). Never set it for a cached share.
 */
export async function recoverKeysWithFace(
  blob: EncryptedKeyBlob,
  newDescriptor: number[],
  pin?: string,
  recoveryShare?: Uint8Array,
  relayMatched = false,
): Promise<RecoveryResult | null> {
  // Live-scan face key: ONLY the legacy v0 path (and a v1 blob lacking a
  // canonical) may use it. The counter is read per-branch under its write key.
  const quantized = quantizeDescriptor(newDescriptor);
  const faceKey = await deriveFaceKey(quantized, blob.pub);

  // ── Custody-split blob (pinVersion === 3) ──────────────────────────────────
  if (blob.pinVersion === 3) {
    if (!pin || !recoveryShare || recoveryShare.length !== 32 || !blob.pinSalt || !blob.encryptedCanonical) return null;

    const saltBytes = Uint8Array.from(atob(blob.pinSalt), c => c.charCodeAt(0));
    const pinBytes = await derivePinRawBits(pin, saltBytes);
    const pinKey = await crypto.subtle.importKey('raw', pinBytes as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

    // Fast PIN check. Safe to keep: offline it confirms a PIN that opens nothing in v3.
    if (blob.pinVerifier) {
      const pv = await decryptWithPinKey(blob.pinVerifier, pinKey);
      if (pv !== 'PINOK') return null;
    }

    // The point of v3: the canonical needs PIN AND the relay-released share.
    const canonicalJson = await decryptWithPinKey(
      blob.encryptedCanonical,
      await xorKey(pinBytes, recoveryShare),
    );
    if (!canonicalJson) return null;

    const storedCanonical = readCanonical(canonicalJson);
    if (!storedCanonical) return null;

    // RAW-descriptor gate (never quantized — ARCHITECTURE.md §10.6). Client-side
    // policy; the enforced face check ran at the relay before it released the share.
    const deviceMatched = matchOrLog(storedCanonical, newDescriptor);
    if (!deviceMatched && !relayMatched) return null;

    const storedQuantized = quantizeDescriptor(storedCanonical.descriptor);
    const faceBytes = await deriveFaceRawBits(storedQuantized, blob.pub);
    const outerKey = await deriveTripleKey(faceBytes, pinBytes, recoveryShare);
    const decrypted = await decryptWithPinKey(blob.encryptedKeys, outerKey);
    if (!decrypted) return null;

    let keys: KeyPair;
    try {
      keys = JSON.parse(decrypted) as KeyPair;
      if (!keys.pub || !keys.priv || !keys.epub || !keys.epriv) return null;
    } catch { return null; }

    const resolvedFaceKey = await deriveFaceKey(storedQuantized, blob.pub);
    return { keys, faceKey: resolvedFaceKey, attemptState: await readAttemptState(blob, resolvedFaceKey), deviceMatched };
  }

  // ── Combined-key blob (pinVersion === 2) ───────────────────────────────────
  if (blob.pinVersion === 2) {
    if (!pin || !blob.pinSalt || !blob.encryptedCanonical) return null;

    const saltBytes = Uint8Array.from(atob(blob.pinSalt), c => c.charCodeAt(0));
    // One PBKDF2: the bits serve both the verifier and the combined key.
    const pinBytes = await derivePinRawBits(pin, saltBytes);
    const pinKey = await crypto.subtle.importKey('raw', pinBytes as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

    if (blob.pinVerifier) {
      const pv = await decryptWithPinKey(blob.pinVerifier, pinKey);
      if (pv !== 'PINOK') return null;
    }

    const canonicalJson = await decryptWithPinKey(blob.encryptedCanonical, pinKey);
    if (!canonicalJson) return null;

    const storedCanonical = readCanonical(canonicalJson);
    if (!storedCanonical) return null;

    const storedQuantized = quantizeDescriptor(storedCanonical.descriptor);

    // RAW descriptors on both sides, at the relay's own gate; quantization is for key derivation only. ARCHITECTURE.md §10.6.
    if (!matchOrLog(storedCanonical, newDescriptor)) return null;

    const faceBytes = await deriveFaceRawBits(storedQuantized, blob.pub);
    const sharedKey = await deriveCombinedKey(faceBytes, pinBytes);
    const decrypted = await decryptWithPinKey(blob.encryptedKeys, sharedKey);
    if (!decrypted) return null;

    let keys: KeyPair;
    try {
      keys = JSON.parse(decrypted) as KeyPair;
      if (!keys.pub || !keys.priv || !keys.epub || !keys.epriv) return null;
    } catch { return null; }

    // Enrollment-canonical key: sealed the counter, and re-seals it via the returned faceKey.
    const resolvedFaceKey = await deriveFaceKey(storedQuantized, blob.pub);
    return { keys, faceKey: resolvedFaceKey, attemptState: await readAttemptState(blob, resolvedFaceKey) };
  }

  // ── Two-layer blob (pinVersion === 1) ─────────────────────────────────────
  if (blob.pinVersion === 1) {
    if (!pin || !blob.pinSalt) return null;

    const saltBytes = Uint8Array.from(atob(blob.pinSalt), c => c.charCodeAt(0));
    const pinKey = await derivePinKey(pin, saltBytes);

    // Outer PIN layer → face-encrypted intermediate.
    const intermediate = await decryptWithPinKey(blob.encryptedKeys, pinKey);
    if (!intermediate) return null;

    let resolvedFaceKey = faceKey;
    if (blob.encryptedCanonical) {
      const canonicalJson = await decryptWithPinKey(blob.encryptedCanonical, pinKey);
      if (canonicalJson) {
        try {
          const storedCanonical = readCanonical(canonicalJson);
          if (!storedCanonical) return null;
          const storedQuantized = quantizeDescriptor(storedCanonical.descriptor);
          resolvedFaceKey = await deriveFaceKey(storedQuantized, blob.pub);
          // Raw on both sides, as in the v2 path.
          if (!matchOrLog(storedCanonical, newDescriptor)) return null;
        } catch { /* fall back to live-scan key */ }
      }
    }

    const decrypted = await decryptWithFaceKey(intermediate, resolvedFaceKey);
    if (!decrypted) return null;

    let keys: KeyPair;
    try {
      keys = JSON.parse(decrypted) as KeyPair;
      if (!keys.pub || !keys.priv || !keys.epub || !keys.epriv) return null;
    } catch { return null; }

    // Enrollment-canonical key when the blob has one; otherwise the live-scan key,
    // which is also what such a blob's counter was written under.
    return { keys, faceKey: resolvedFaceKey, attemptState: await readAttemptState(blob, resolvedFaceKey) };
  }

  // ── Legacy face-only blob (pinVersion === 0) ───────────────────────────────
  const decrypted = await decryptWithFaceKey(blob.encryptedKeys, faceKey);
  if (!decrypted) return null;

  try {
    const keys = JSON.parse(decrypted) as KeyPair;
    if (!keys.pub || !keys.priv || !keys.epub || !keys.epriv) return null;
    // v0 sealed everything under the live-scan key, so here it IS the write key.
    return { keys, faceKey, attemptState: await readAttemptState(blob, faceKey) };
  } catch {
    return null;
  }
}
