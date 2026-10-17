import { bytesToHex } from '../engine/core/hash.js';
import { publicKeyFromPrivate } from '../engine/core/keys.js';
import type { SignerKeys } from './engine-ledger.js';

/**
 * Key bridge: app (WebCrypto ECDSA P-256, exportable JWK) → engine (@noble
 * P-256, hex), by extracting the private scalar `d`. Same curve and hash, so
 * signatures interoperate both ways (key-bridge.test.ts) and face+PIN recovery
 * keeps sealing the JWK. The engine `accountId` is the compressed-hex pubkey.
 */

function base64UrlToBytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64url.length / 4) * 4, '=');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The app's private JWK is base64(JSON(jwk)); pull out `d` and derive the engine keypair. */
export function engineKeysFromAppPrivate(appPrivB64: string): SignerKeys {
  const jwk = JSON.parse(atob(appPrivB64)) as { d?: string };
  if (!jwk.d) throw new Error('private JWK missing scalar `d` (key not exportable)');
  const priv = bytesToHex(base64UrlToBytes(jwk.d));
  return { pub: publicKeyFromPrivate(priv), priv };
}

/** Derive just the engine pubkey (compressed hex) from a private JWK — the on-chain accountId. */
export function engineAccountId(appPrivB64: string): string {
  return engineKeysFromAppPrivate(appPrivB64).pub;
}
