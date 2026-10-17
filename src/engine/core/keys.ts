import { p256 } from '@noble/curves/p256';
import { hash, bytesToHex, hexToBytes, utf8ToBytes, type Hex } from './hash.js';

/**
 * Engine account keys (ECDSA P-256 over SHA-256 of the message); the public key
 * IS the `accountId`. Classical only — the ML-DSA keys live in the app layer
 * (`src/core/crypto.ts`), not here.
 */

export interface KeyPair {
  /** Compressed P-256, 33 bytes hex; doubles as the accountId. */
  pub: Hex;
  priv: Hex;
}

export function generateKeyPair(): KeyPair {
  const priv = p256.utils.randomPrivateKey();
  const pub = p256.getPublicKey(priv, true);
  return { pub: bytesToHex(pub), priv: bytesToHex(priv) };
}

export function publicKeyFromPrivate(priv: Hex): Hex {
  return bytesToHex(p256.getPublicKey(hexToBytes(priv), true));
}

/** 64-byte compact signature, hex. */
export function sign(message: Uint8Array | string, priv: Hex): Hex {
  const msg = typeof message === 'string' ? utf8ToBytes(message) : message;
  const sig = p256.sign(hash(msg), hexToBytes(priv));
  return bytesToHex(sig.toCompactRawBytes());
}

/** Never throws — false on malformed input. */
export function verify(sig: Hex, message: Uint8Array | string, pub: Hex): boolean {
  try {
    const msg = typeof message === 'string' ? utf8ToBytes(message) : message;
    return p256.verify(hexToBytes(sig), hash(msg), hexToBytes(pub));
  } catch {
    return false;
  }
}
