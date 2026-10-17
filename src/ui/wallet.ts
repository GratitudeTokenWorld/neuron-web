/**
 * Wallet persistence (localStorage, encrypted with a device session key).
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { AccountWithKeys, buildAccount } from '../core/account';
import { KeyPair } from '../core/crypto';
import { type Block as EngineBlock, decodeBlock, encodeBlock } from '../engine/core/block';
import { bytesToHex, hexToBytes } from '../engine/core/hash';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { appState, node } from './state';

/** Bridge an account's app (WebCrypto JWK) keys into engine signer keys for signing blocks. */
export function engineSigner(acc: { keys: KeyPair }) {
  return engineKeysFromAppPrivate(acc.keys.priv);
}

export const WALLET_KEY = 'neuronchain_wallet';

// ──── Wallet (localStorage - encrypted with session key) ────
const SESSION_KEY_NAME = 'neuronchain_session_key';

async function getOrCreateSessionKey(): Promise<CryptoKey> {
  // Use localStorage so the key survives page reloads (including location.reload()).
  // sessionStorage is cleared by mobile browsers (especially iOS Safari) on reload,
  // which broke wallet decryption and silently wiped all accounts after any reload.
  const fromLocal = localStorage.getItem(SESSION_KEY_NAME);
  if (fromLocal) {
    const raw = Uint8Array.from(atob(fromLocal), c => c.charCodeAt(0));
    return crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
  }
  // Migrate from sessionStorage if still available (same browser session, first upgrade)
  const fromSession = sessionStorage.getItem(SESSION_KEY_NAME);
  if (fromSession) {
    localStorage.setItem(SESSION_KEY_NAME, fromSession);
    sessionStorage.removeItem(SESSION_KEY_NAME);
    const raw = Uint8Array.from(atob(fromSession), c => c.charCodeAt(0));
    return crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
  }
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const exported = await crypto.subtle.exportKey('raw', key);
  localStorage.setItem(SESSION_KEY_NAME, btoa(String.fromCharCode(...new Uint8Array(exported))));
  return key;
}

export async function saveWallet() {
  const data = JSON.stringify(
    appState.localAccounts.map((a) => {
      const acc = a as AccountWithKeys & { pinSalt?: string; pinVerifier?: string; linkedAnchor?: string; pqPub?: string; pqKemPub?: string; encryptedFaceDescriptor?: string; openBlock?: EngineBlock };
      return {
        username: a.username, pub: a.pub, keys: a.keys, createdAt: a.createdAt, faceMapHash: a.faceMapHash,
        pinSalt: acc.pinSalt, pinVerifier: acc.pinVerifier, linkedAnchor: acc.linkedAnchor,
        pqPub: acc.pqPub, pqKemPub: acc.pqKemPub, encryptedFaceDescriptor: acc.encryptedFaceDescriptor,
        // Persist the signed engine open block so it can be replayed verbatim on
        // restart. Encoded bigint-safely (engine blocks have bigint balances that
        // plain JSON.stringify can't serialize).
        openBlock: acc.openBlock ? bytesToHex(encodeBlock(acc.openBlock)) : undefined,
      };
    })
  );
  try {
    const key = await getOrCreateSessionKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(data);
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
    const combined = new Uint8Array(iv.length + new Uint8Array(ciphertext).length);
    combined.set(iv);
    combined.set(new Uint8Array(ciphertext), iv.length);
    localStorage.setItem(WALLET_KEY, btoa(String.fromCharCode(...combined)));
  } catch {
    // Fallback: store as-is if Web Crypto unavailable (shouldn't happen)
    localStorage.setItem(WALLET_KEY, data);
  }
}

export async function loadWallet() {
  try {
    const raw = localStorage.getItem(WALLET_KEY);
    if (!raw) return;
    let parsed: string;
    try {
      // Try decrypting with session key
      const key = await getOrCreateSessionKey();
      const combined = Uint8Array.from(atob(raw), c => c.charCodeAt(0));
      const iv = combined.slice(0, 12);
      const ciphertext = combined.slice(12);
      const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
      parsed = new TextDecoder().decode(decrypted);
    } catch {
      // Fallback: try parsing as plain JSON (migration from unencrypted format)
      parsed = raw;
    }
    appState.localAccounts = (JSON.parse(parsed) as { username: string; pub: string; keys: KeyPair; createdAt: number; faceMapHash: string; pinSalt?: string; pinVerifier?: string; linkedAnchor?: string; pqPub?: string; pqKemPub?: string; encryptedFaceDescriptor?: string; openBlock?: string }[])
      .map((d) => Object.assign({ username: d.username, pub: d.pub, keys: d.keys, balance: 0, nonce: 0, createdAt: d.createdAt, faceMapHash: d.faceMapHash || '' }, {
        pinSalt: d.pinSalt, pinVerifier: d.pinVerifier, linkedAnchor: d.linkedAnchor,
        pqPub: d.pqPub, pqKemPub: d.pqKemPub, encryptedFaceDescriptor: d.encryptedFaceDescriptor,
        openBlock: d.openBlock ? decodeBlock(hexToBytes(d.openBlock)) : undefined,
      }));
  } catch { /* corrupt */ }
}

export function registerLocalKeys() {
  for (const acc of appState.localAccounts) {
    node.addLocalKey(acc.pub, acc.keys);
    const a = acc as AccountWithKeys & { pinSalt?: string; pinVerifier?: string; linkedAnchor?: string; pqPub?: string; pqKemPub?: string; encryptedFaceDescriptor?: string };
    node.ledger.registerAccount(buildAccount(acc.username, acc.pub, acc.faceMapHash, {
      pinSalt: a.pinSalt, pinVerifier: a.pinVerifier, linkedAnchor: a.linkedAnchor,
      pqPub: a.pqPub, pqKemPub: a.pqKemPub, encryptedFaceDescriptor: a.encryptedFaceDescriptor,
    }));
  }
}
