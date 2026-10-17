/**
 * Recovery shares (pinVersion=3 custody split).
 * `${network}:${accountId}` → { accountId, nid, network, shareHex, ts, x?,
 *                               fails, lockedUntil }
 *
 * The third key factor (src/core/face-store.ts). Released ONLY to a live face
 * whose nid matches the store-time binding, under a backoff no client can reset
 * (the browser lockout is cleared with site data). Backoff state persists in the
 * record. Owns the share store and its dirty bit.
 */

import { promises as fs } from 'fs';
import { bytesToHex, hexToBytes } from '../src/engine/core/hash.js';
import { RECOVERY_SHARES_FILE } from './config.js';
import { atomicWrite } from './persist.js';
import { pendingFaceUses } from './face-slots.js';
import { usernameRegistry } from './usernames.js';

export interface RecoveryShareRecord {
  accountId: string; nid: string; network: string; shareHex: string; ts: number;
  /** This relay's Shamir x-coordinate (1..255); absent = legacy full-secret record. */
  x?: number;
  fails: number; lockedUntil: number;
}

export const recoveryShareStore = new Map<string, RecoveryShareRecord>();
let recoverySharesDirty = false;

export function markRecoverySharesDirty() { recoverySharesDirty = true; }

export async function loadRecoveryShares() {
  try {
    for (const r of JSON.parse(await fs.readFile(RECOVERY_SHARES_FILE, 'utf8'))) {
      recoveryShareStore.set(`${r.network}:${r.accountId}`, r);
    }
    console.log(`[Recovery] Loaded ${recoveryShareStore.size} recovery share(s)`);
  } catch { /* none yet */ }
}

export async function saveRecoveryShares() {
  if (!recoverySharesDirty) return;
  recoverySharesDirty = false;
  // 0o600 like the identity keys: this file turns a leaked PIN into an account.
  await atomicWrite(RECOVERY_SHARES_FILE, JSON.stringify([...recoveryShareStore.values()]), 0o600);
}

/** Wipe: shares go with the accounts they unlock — an orphaned third factor is pure attack surface. */
export function clearRecoveryShares() { recoveryShareStore.clear(); recoverySharesDirty = true; }

/**
 * The client's pin-crypto schedule (3 free, then 30 s·4^(n-4) for failure n,
 * capped at 24 h), enforced HERE where clearing IndexedDB cannot undo it.
 */
export function releaseBackoffMs(fails: number) {
  if (fails <= 3) return 0;
  return Math.min(86_400_000, Math.round(30_000 * Math.pow(4, fails - 4)));
}

/**
 * The signed payload of a share store. `x` is signed: renumbering it would
 * corrupt reconstruction silently.
 */
export function recoverySharePayload(accountId: string, network: string, x: number | undefined, share: string, ts: number) {
  return x !== undefined
    ? `recovery-share:${accountId}:${network}:${x}:${share}:${ts}`
    : `recovery-share:${accountId}:${network}:${share}:${ts}`;
}

/** The nid this relay bound to `accountId` at attestation time, if any. */
export function nidForAccount(accountId: string) {
  const pending = pendingFaceUses.get(accountId);
  if (pending?.nid) return pending.nid;
  // Attestation consumed (open block landed) → the persistent username registry
  // still maps the human: entries are { accountId, nid }.
  for (const claim of usernameRegistry.values()) {
    if (claim && claim.accountId === accountId && claim.nid) return claim.nid;
  }
  return null;
}

/**
 * ECDH-wrap the share to the client's ephemeral P-256 key: the relays speak
 * plain HTTP, and a share sniffed once is lost forever. Fresh relay ephemeral
 * per response; AES key = SHA-256(ECDH x-coordinate).
 */
export async function wrapShareForClient(shareHex: string, clientEphPubHex: string) {
  const subtle = globalThis.crypto.subtle;
  const clientPub = await subtle.importKey(
    'raw', hexToBytes(clientEphPubHex), { name: 'ECDH', namedCurve: 'P-256' }, false, [],
  );
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: clientPub }, eph.privateKey, 256);
  const aesRaw = await subtle.digest('SHA-256', bits);
  const aes = await subtle.importKey('raw', aesRaw, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, aes, hexToBytes(shareHex));
  const ephRaw = new Uint8Array(await subtle.exportKey('raw', eph.publicKey));
  return { ephPub: bytesToHex(ephRaw), iv: bytesToHex(iv), ct: bytesToHex(new Uint8Array(ct)) };
}
