/**
 * PIN factor: PBKDF2-SHA-512 derivation, AES-256-GCM with the derived key,
 * per-account backoff in IndexedDB, the signed LockoutNotice, and the device
 * cache of the recovery share. No network-layer imports.
 */

import { openDB } from 'idb';

// ── Constants ──────────────────────────────────────────────────────────────────

const DB_NAME = 'neuronchain-security';
const STORE_NAME = 'pinAttempts';
const SHARE_STORE = 'recoveryShares';
const KDF_ITERATIONS = 600_000;

// Backoff after FREE_ATTEMPTS failures: 30 s · 4^(n-4) for failure n, capped at 24 h.
const MAX_DELAY_MS = 86_400_000; // 24 hours
const FREE_ATTEMPTS = 3;

// ── Types ──────────────────────────────────────────────────────────────────────

export interface PinAttemptState {
  accountPub: string;
  failedAttempts: number;
  lockedUntil: number; // unix ms, 0 = not locked
  lastAttemptAt: number;
}

export interface LockoutNotice {
  accountPub: string;
  failedAttempts: number;
  lockedUntil: number;
  timestamp: number;
  /** ECDSA signature by accountPub over `lockout:{accountPub}:{failedAttempts}:{lockedUntil}:{timestamp}` */
  signature?: string;
}

/** Canonical payload signed inside a LockoutNotice. */
export function lockoutPayload(n: LockoutNotice): string {
  return `lockout:${n.accountPub}:${n.failedAttempts}:${n.lockedUntil}:${n.timestamp}`;
}

// ── Database ───────────────────────────────────────────────────────────────────

async function getDB() {
  return openDB(DB_NAME, 2, {
    upgrade(db) {
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'accountPub' });
      }
      // v2: device-local cache of the account's recovery share (pinVersion=3).
      if (!db.objectStoreNames.contains(SHARE_STORE)) {
        db.createObjectStore(SHARE_STORE, { keyPath: 'accountPub' });
      }
    },
  });
}

// ── Recovery-share device cache ───────────────────────────────────────────────
//
// Lets a device that already proved itself (created the account or completed a
// recovery) do PIN/face changes offline, so relays are required for
// fresh-device recovery only, never daily use.
// Accepted risk: plaintext IDB, so a stolen device is down to the PIN factor
// (the pre-v3 bar, but physical access only). Sealing it under the PIN buys
// nothing against an offline brute force and breaks PIN change (which needs
// the share to re-seal under the new PIN).

export async function cacheRecoveryShare(accountPub: string, shareHex: string): Promise<void> {
  const db = await getDB();
  await db.put(SHARE_STORE, { accountPub, shareHex, cachedAt: Date.now() });
}

export async function getCachedRecoveryShare(accountPub: string): Promise<Uint8Array | null> {
  try {
    const db = await getDB();
    const row = await db.get(SHARE_STORE, accountPub) as { shareHex?: string } | undefined;
    if (!row?.shareHex || !/^[0-9a-f]{64}$/i.test(row.shareHex)) return null;
    return Uint8Array.from(row.shareHex.match(/.{2}/g)!.map(b => parseInt(b, 16)));
  } catch { return null; }
}

export async function deleteCachedRecoveryShare(accountPub: string): Promise<void> {
  try {
    const db = await getDB();
    await db.delete(SHARE_STORE, accountPub);
  } catch { /* cache only */ }
}

// ── Backoff schedule ──────────────────────────────────────────────────────────

export function getBackoffMs(failedAttempts: number): number {
  if (failedAttempts <= FREE_ATTEMPTS) return 0;
  const delaySec = 30 * Math.pow(4, failedAttempts - FREE_ATTEMPTS - 1);
  return Math.min(MAX_DELAY_MS, Math.round(delaySec * 1000));
}

// ── Attempt tracking ──────────────────────────────────────────────────────────

export async function getPinAttemptState(accountPub: string): Promise<PinAttemptState> {
  const db = await getDB();
  const existing = await db.get(STORE_NAME, accountPub);
  return existing ?? { accountPub, failedAttempts: 0, lockedUntil: 0, lastAttemptAt: 0 };
}

export async function checkPinLockout(
  accountPub: string,
): Promise<{ locked: boolean; remainingMs: number }> {
  const state = await getPinAttemptState(accountPub);
  const now = Date.now();
  if (state.lockedUntil > now) {
    return { locked: true, remainingMs: state.lockedUntil - now };
  }
  return { locked: false, remainingMs: 0 };
}

export async function recordPinFailure(accountPub: string): Promise<PinAttemptState> {
  const db = await getDB();
  const state = await getPinAttemptState(accountPub);
  const next: PinAttemptState = {
    accountPub,
    failedAttempts: state.failedAttempts + 1,
    lockedUntil: Date.now() + getBackoffMs(state.failedAttempts + 1),
    lastAttemptAt: Date.now(),
  };
  await db.put(STORE_NAME, next);
  return next;
}

export async function recordPinSuccess(accountPub: string): Promise<void> {
  const db = await getDB();
  const reset: PinAttemptState = {
    accountPub,
    failedAttempts: 0,
    lockedUntil: 0,
    lastAttemptAt: Date.now(),
  };
  await db.put(STORE_NAME, reset);
}

// ── PIN key derivation ─────────────────────────────────────────────────────────

export function generatePinSalt(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** 32 raw PIN bytes for the XOR-combined keys; same KDF parameters as derivePinKey. */
export async function derivePinRawBits(pin: string, salt: Uint8Array): Promise<Uint8Array> {
  const encoded = new TextEncoder().encode(pin);
  const keyMaterial = await crypto.subtle.importKey('raw', encoded, 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as unknown as BufferSource, iterations: KDF_ITERATIONS, hash: 'SHA-512' },
    keyMaterial,
    256,
  );
  return new Uint8Array(bits);
}

/**
 * AES-256-GCM key from a PIN. 600k PBKDF2-SHA-512 iterations (OWASP 2024):
 * ~300 ms per guess in a browser, so all 10,000 PINs is only ~50 min offline —
 * hence the PIN is never the only factor sealing a public blob (v3).
 */
export async function derivePinKey(pin: string, salt: Uint8Array): Promise<CryptoKey> {
  const encoded = new TextEncoder().encode(pin);
  const keyMaterial = await crypto.subtle.importKey('raw', encoded, 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as unknown as BufferSource, iterations: KDF_ITERATIONS, hash: 'SHA-512' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

// ── PIN AES-256-GCM encrypt / decrypt ─────────────────────────────────────────

/** Encrypt a UTF-8 string with the PIN key; returns base64(IV || ciphertext). */
export async function encryptWithPinKey(data: string, key: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(data);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  const combined = new Uint8Array(12 + ct.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(ct), 12);
  let binary = '';
  for (let i = 0; i < combined.length; i++) binary += String.fromCharCode(combined[i]);
  return btoa(binary);
}

/** Decrypt an encryptWithPinKey string; null on wrong PIN / corrupted data. */
export async function decryptWithPinKey(encrypted: string, key: CryptoKey): Promise<string | null> {
  try {
    const combined = Uint8Array.from(atob(encrypted), c => c.charCodeAt(0));
    const iv = combined.slice(0, 12);
    const ct = combined.slice(12);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}
