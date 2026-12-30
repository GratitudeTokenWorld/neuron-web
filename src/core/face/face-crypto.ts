/**
 * The face's share of the key and the descriptor hash. Inputs are QUANTIZED descriptors
 * (the stored canonical's bins, so they reproduce exactly) — never a live scan,
 * which cannot reproduce a 128-D bin vector (ARCHITECTURE.md §10.6).
 * WebCrypto only; no detector, no DOM.
 */
import { bytesToHex } from '../../engine/core/hash';

/** 32 raw bytes from a quantized descriptor; the per-account salt stops cross-account precomputation. */
export async function deriveFaceRawBits(quantized: number[], accountPub: string): Promise<Uint8Array> {
  const descriptorStr = quantized.map((v) => v.toFixed(4)).join(',');
  const encoded = new TextEncoder().encode(descriptorStr);
  const salt = new TextEncoder().encode(`neuronchain-face-v2:${accountPub}`);

  const keyMaterial = await crypto.subtle.importKey(
    'raw', encoded, 'PBKDF2', false, ['deriveBits'],
  );

  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMaterial,
    256,
  );
  return new Uint8Array(bits);
}

export async function hashDescriptor(descriptor: number[]): Promise<string> {
  const str = descriptor.map((v) => v.toFixed(4)).join(',');
  const encoded = new TextEncoder().encode(str);
  const hashBuffer = await crypto.subtle.digest('SHA-256', encoded);
  return bytesToHex(new Uint8Array(hashBuffer));
}
