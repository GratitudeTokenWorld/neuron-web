/**
 * An account's private keys, sealed under face + PIN + relay-held share (pinVersion 3, the only kind there is):
 *   faceBytes  = PBKDF2-SHA256(quantizedDescriptor, per-account salt, 100k)   32 bytes
 *   pinBytes   = PBKDF2-SHA512(pin, pinSalt, 600k)                            32 bytes
 *   shareBytes = 32 random bytes held ONLY by the relays, each custodian releasing its part on its own
 *                judgement of a live session (relay/recovery.ts)
 *   encryptedKeys      = AES-GCM(XOR(faceBytes, pinBytes, shareBytes), KeyPairJSON)
 *   encryptedCanonical = AES-GCM(XOR(pinBytes, shareBytes), canonical descriptor)
 *
 * Factors sealed inside one public blob are worth only the weakest: a former version sealed the canonical under the
 * PIN alone, so the PIN (~50 min offline) opened keys AND biometric — proven by attack (face-match.test.ts). Now blob +
 * PIN gets nothing, and a rogue relay (blob + share) still needs the PIN. ARCHITECTURE.md §10.3.
 *
 * The pinVerifier is for the dialog only; the enforced limit is the relay-side release backoff.
 */

import type { KeyPair } from './crypto';
// The pure face modules directly — not ./face-verify, which loads the model libs.
import { deriveFaceRawBits } from './face/face-crypto';
import { quantizeDescriptor, compareFaces, MATCH_THRESHOLD, readCanonical, writeCanonical, type StoredFace } from './face/matching';
import { FACE_MODEL } from './face/sface';
import { debugMetrics } from './face/debug';
import { bytesToHex } from '../engine/core/hash';
import { decryptWithPinKey, encryptWithPinKey, type PinFactor, pinFactor } from './pin-crypto';

export interface EncryptedKeyBlob {
  encryptedKeys: string;
  /** SHA-256 hash of the quantized face descriptor (public reference). */
  faceMapHash: string;
  username: string;
  /** On-chain account identity (engine compressed-hex pubkey). Also the face-key salt. */
  pub: string;
  createdAt: number;
  /** SHA-256(encryptedKeys:faceMapHash:pub): ties the blob to the account's record. */
  linkedAnchor: string;
  /** base64 32-byte PBKDF2 salt of the PIN. */
  pinSalt: string;
  pinVersion: 3;
  /** AES-GCM(pinKey, "PINOK"): tells a wrong PIN without opening anything. */
  pinVerifier: string;
  /**
   * The averaged pre-quantization descriptor the face key derives from (a live scan cannot reproduce the bins), under
   * XOR(pin, share), so neither a PIN-cracker nor a rogue relay reads it.
   */
  encryptedCanonical: string;
  /** Unix ms of the last modification; the newest copy wins (relay /keyblob and local IDB). */
  updatedAt: number;
}

/**
 * XOR 32-byte factors into one AES-256-GCM key. Information-theoretic: missing any one uniformly random input leaves the
 * full 2^256 keyspace (unlike layered encryption, attackable shell by shell).
 */
export async function xorKey(...parts: Uint8Array[]): Promise<CryptoKey> {
  const xored = new Uint8Array(32);
  for (const p of parts) {
    if (p.length !== 32) throw new Error('every factor is 32 bytes');   // a short one would silently shrink the keyspace
    for (let i = 0; i < 32; i++) xored[i]! ^= p[i]!;
  }
  return crypto.subtle.importKey('raw', xored as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/**
 * The recovery share (32 random bytes). Its value is WHERE it lives — on the relays, nid-bound, behind the release gate —
 * so never put it in the blob, a log or gossip.
 */
export function generateRecoveryShare(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

async function computeLinkedAnchor(encryptedKeys: string, faceMapHash: string, pub: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${encryptedKeys}:${faceMapHash}:${pub}`));
  return bytesToHex(new Uint8Array(buf));
}

/**
 * Seal an account's keys: at sign-up, and anew under a changed PIN or face. `pub` must be the registered account id: it is
 * the face-key salt and in the anchor. `face` carries its model's name, which a PIN change must keep as it was.
 */
export async function sealKeyBlob(p: {
  keys: KeyPair; username: string; pub: string; face: StoredFace; faceMapHash: string;
  pin: PinFactor; share: Uint8Array; createdAt?: number;
}): Promise<EncryptedKeyBlob> {
  const faceBytes = await deriveFaceRawBits(quantizeDescriptor(p.face.descriptor), p.pub);
  const encryptedKeys = await encryptWithPinKey(JSON.stringify(p.keys), await xorKey(faceBytes, p.pin.rawBits, p.share));
  const now = Date.now();
  return {
    encryptedKeys, faceMapHash: p.faceMapHash, username: p.username, pub: p.pub, createdAt: p.createdAt ?? now, updatedAt: now,
    linkedAnchor: await computeLinkedAnchor(encryptedKeys, p.faceMapHash, p.pub),
    pinVersion: 3, pinSalt: p.pin.salt, pinVerifier: await encryptWithPinKey('PINOK', p.pin.key),
    encryptedCanonical: await encryptWithPinKey(writeCanonical(p.face), await xorKey(p.pin.rawBits, p.share)),
  };
}

/** A blob as a relay or this device's store gives it; null unless it is one of ours in full. */
export function parseKeyBlob(raw: Record<string, unknown> | null | undefined): EncryptedKeyBlob | null {
  if (!raw || raw.pinVersion !== 3) return null;
  const text = (['encryptedKeys', 'faceMapHash', 'username', 'pub', 'linkedAnchor', 'pinSalt', 'pinVerifier', 'encryptedCanonical'] as const);
  if (!text.every(k => typeof raw[k] === 'string' && raw[k])) return null;
  const b = raw as unknown as EncryptedKeyBlob;
  return { ...Object.fromEntries(text.map(k => [k, raw[k]])), pinVersion: 3, createdAt: Number(b.createdAt), updatedAt: Number(b.updatedAt ?? b.createdAt) } as EncryptedKeyBlob;
}

export async function verifyKeyBlobHash(blob: EncryptedKeyBlob, expectedAnchor: string): Promise<boolean> {
  return await computeLinkedAnchor(blob.encryptedKeys, blob.faceMapHash, blob.pub) === expectedAnchor;
}

/** What the PIN opens, or null if it is not this blob's. The verifier is public, so asking BEFORE the camera session gives nothing away. */
export async function openBlobPin(blob: Pick<EncryptedKeyBlob, 'pinSalt' | 'pinVerifier'>, pin: string): Promise<PinFactor | null> {
  const f = await pinFactor(pin, blob.pinSalt);
  return await decryptWithPinKey(blob.pinVerifier, f.key) === 'PINOK' ? f : null;
}

/** The face the keys are sealed under. Needs PIN AND share: that is the point of the split. */
export async function openStoredFace(blob: EncryptedKeyBlob, pin: PinFactor, share: Uint8Array): Promise<StoredFace | null> {
  const json = await decryptWithPinKey(blob.encryptedCanonical, await xorKey(pin.rawBits, share));
  return json ? readCanonical(json) : null;
}

/**
 * The biometric gate, logging its distance to the `[face]` trace on PASS as well as FAIL: a stranger and an owner missing
 * by a hair are otherwise indistinguishable, and a threshold can only be judged against the distribution of real
 * successes. ARCHITECTURE.md §10.6.
 */
function matchOrLog(stored: StoredFace, liveDescriptor: number[]): boolean {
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
  /** Whether this device's own face comparison agreed (false only with `relayMatched`). */
  deviceMatched: boolean;
}

/**
 * The keys, from a face scan, the PIN and the recovery share — from the relay release gate or this device's cache. Null on
 * a wrong face, PIN or share.
 *
 * `relayMatched`: both relays just matched this very session's face and released the share for it. The keys derive from
 * the STORED face, so this device's own comparison then guards nothing — whoever holds PIN and share runs their own code —
 * and can only lock an owner out on a device whose measurement differs (2026-12-26). Never set it for a cached share.
 */
export async function recoverKeysWithFace(
  blob: EncryptedKeyBlob, live: number[], pin: PinFactor, share: Uint8Array, relayMatched = false,
): Promise<RecoveryResult | null> {
  const face = await openStoredFace(blob, pin, share);
  if (!face) return null;
  // RAW descriptors (never quantized — ARCHITECTURE.md §10.6). This device's policy; the enforced check ran at the relays.
  const deviceMatched = matchOrLog(face, live);
  if (!deviceMatched && !relayMatched) return null;
  const faceBytes = await deriveFaceRawBits(quantizeDescriptor(face.descriptor), blob.pub);
  const json = await decryptWithPinKey(blob.encryptedKeys, await xorKey(faceBytes, pin.rawBits, share));
  if (!json) return null;
  try {
    const keys = JSON.parse(json) as KeyPair;
    return keys.pub && keys.priv && keys.epub && keys.epriv ? { keys, deviceMatched } : null;
  } catch { return null; }
}
