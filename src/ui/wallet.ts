/**
 * Wallet persistence (localStorage, sealed under the device key — device-seal.ts).
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { AccountWithKeys, buildAccount } from '../core/account';
import { KeyPair } from '../core/crypto';
import { type Block as EngineBlock, decodeBlock, encodeBlock } from '../engine/core/block';
import { bytesToHex, hexToBytes } from '../engine/core/hash';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { openForDevice, sealForDevice } from './device-seal';
import { appState, node } from './state';

/** Bridge an account's app (WebCrypto JWK) keys into engine signer keys for signing blocks. */
export function engineSigner(acc: { keys: KeyPair }) {
  return engineKeysFromAppPrivate(acc.keys.priv);
}

export const WALLET_KEY = 'neuronchain_wallet';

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
    localStorage.setItem(WALLET_KEY, await sealForDevice(data));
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
      parsed = await openForDevice(raw);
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
