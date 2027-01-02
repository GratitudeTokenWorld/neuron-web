/**
 * Something secret for one reader, over a line that may be recorded today and broken later: ML-KEM-768 and P-256
 * together, so that whoever reads it has broken both. Pure but for WebCrypto's AES; the same code in browser and relay.
 *
 *   public key  33 bytes P-256, compressed | 1184 bytes ML-KEM-768
 *   sealed      0x01 | 33 bytes one-time P-256 | 1088 bytes ML-KEM ciphertext | AES-256-GCM
 *   AES key     SHA-256(domain | KEM secret | ECDH secret | public key | everything sent before the AES part | context)
 *
 * It hides, it does not say who sent: that takes a signature. `context` (what, whose, which) must be the same on both
 * sides, or it does not open.
 */
import { p256 } from '@noble/curves/p256';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { bytesToHex, hash, hexToBytes, utf8ToBytes, type Hex } from '../engine/core/hash';

const DOMAIN = utf8ToBytes('neuron-sealed-box-v1');
const VERSION = 1, EC_PUB = 33, KEM_PUB = 1184, KEM_CT = 1088, HEAD = 1 + EC_PUB + KEM_CT;
/** Characters of a public key in hex. */
export const SEAL_PUB_CHARS = 2 * (EC_PUB + KEM_PUB);
/** The longest message `open` looks at: a stranger chooses its length. */
const MAX_SEALED_CHARS = 2 * (HEAD + 4096);

export interface SealKeys { pub: Hex; ec: Uint8Array; kem: Uint8Array }

export function newSealKeys(): SealKeys {
  const ec = p256.utils.randomPrivateKey(), kem = ml_kem768.keygen();
  return { pub: bytesToHex(p256.getPublicKey(ec, true)) + bytesToHex(kem.publicKey), ec, kem: kem.secretKey };
}

/** A key something can be sealed to: both halves are read, so a bad one is refused before anybody waits for it. */
export function isSealPub(x: unknown): x is Hex {
  if (typeof x !== 'string' || x.length !== SEAL_PUB_CHARS || !/^0[23][0-9a-f]+$/.test(x)) return false;
  try {
    p256.ProjectivePoint.fromHex(x.slice(0, 2 * EC_PUB));
    ml_kem768.encapsulate(hexToBytes(x.slice(2 * EC_PUB)));
    return true;
  } catch { return false; }
}

async function aesKey(kem: Uint8Array, ec: Uint8Array, pub: Uint8Array, head: Uint8Array, context: string, use: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  const parts = [DOMAIN, kem, ec, pub, head, utf8ToBytes(context)];   // all of fixed length but the last
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return crypto.subtle.importKey('raw', hash(all) as BufferSource, 'AES-GCM', false, [use]);
}
/** Fixed: every message has its own key. */
const IV = new Uint8Array(12);

export async function seal(pub: Hex, context: string, plain: Uint8Array): Promise<Hex> {
  const to = hexToBytes(pub), once = p256.utils.randomPrivateKey();
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(to.subarray(EC_PUB));
  const head = new Uint8Array(HEAD);
  head[0] = VERSION;
  head.set(p256.getPublicKey(once, true), 1);
  head.set(cipherText, 1 + EC_PUB);
  const key = await aesKey(sharedSecret, p256.getSharedSecret(once, to.subarray(0, EC_PUB)), to, head, context, 'encrypt');
  return bytesToHex(head) + bytesToHex(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: IV }, key, plain as BufferSource)));
}

/** What was sealed to these keys under this context; null for anything else. Never throws. */
export async function open(keys: SealKeys, context: string, sealed: unknown): Promise<Uint8Array | null> {
  try {
    if (typeof sealed !== 'string' || sealed.length <= 2 * HEAD || sealed.length > MAX_SEALED_CHARS) return null;
    const bytes = hexToBytes(sealed), head = bytes.subarray(0, HEAD);
    if (head[0] !== VERSION) return null;
    const ec = p256.getSharedSecret(keys.ec, head.subarray(1, 1 + EC_PUB)), kem = ml_kem768.decapsulate(head.subarray(1 + EC_PUB), keys.kem);
    const key = await aesKey(kem, ec, hexToBytes(keys.pub), head, context, 'decrypt');
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: IV }, key, bytes.subarray(HEAD) as BufferSource));
  } catch { return null; }
}
