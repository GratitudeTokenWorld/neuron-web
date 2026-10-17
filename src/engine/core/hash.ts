import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, hexToBytes, utf8ToBytes, concatBytes } from '@noble/hashes/utils';

/** SHA-256 everywhere; hex helpers because the wire format is hex while the math wants bytes. */

export type Hex = string;

export function hash(...parts: Uint8Array[]): Uint8Array {
  return sha256(parts.length === 1 ? parts[0]! : concatBytes(...parts));
}

export function hashHex(...parts: Uint8Array[]): Hex {
  return bytesToHex(hash(...parts));
}

export function hashJson(value: unknown): Hex {
  return hashHex(utf8ToBytes(canonicalJson(value)));
}

/** Keys sorted recursively so every node hashes identical bytes; bigint as a decimal string so balances stay exact. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export { bytesToHex, hexToBytes, utf8ToBytes, concatBytes };
