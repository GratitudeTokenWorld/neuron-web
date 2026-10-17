/**
 * Compact backup key encoding (Base58) — the secondary recovery method.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import type { KeyPair } from '../core/crypto';

// Both P-256 private JWKs' d, x, y (6 × 32 = 192 bytes) → Base58, ~263 chars.
// pub/epub are re-derived on import; PQ keys come from the face+PIN blob.
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58Encode(bytes: Uint8Array): string {
  let num = BigInt(0);
  for (const b of bytes) num = (num << 8n) | BigInt(b);
  let result = '';
  while (num > 0n) { result = BASE58_ALPHABET[Number(num % 58n)] + result; num /= 58n; }
  for (const b of bytes) { if (b !== 0) break; result = '1' + result; }
  return result;
}

export function base58Decode(str: string): Uint8Array {
  let num = BigInt(0);
  for (const ch of str) {
    const idx = BASE58_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('Invalid Base58 character');
    num = num * 58n + BigInt(idx);
  }
  const bytes: number[] = [];
  while (num > 0n) { bytes.unshift(Number(num & 0xffn)); num >>= 8n; }
  for (const ch of str) { if (ch !== '1') break; bytes.unshift(0); }
  return new Uint8Array(bytes);
}

// base64url ↔ standard base64 helpers
const b64urlToB64 = (s: string) => s.replace(/-/g, '+').replace(/_/g, '/').padEnd(s.length + (4 - s.length % 4) % 4, '=');
const b64ToB64url = (s: string) => s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

export function encodeBackupKey(keys: KeyPair): string {
  const pJwk = JSON.parse(atob(keys.priv))  as { d: string; x: string; y: string };
  const eJwk = JSON.parse(atob(keys.epriv)) as { d: string; x: string; y: string };
  const dec = (s: string) => Uint8Array.from(atob(b64urlToB64(s)), c => c.charCodeAt(0));
  const combined = new Uint8Array(192);
  let off = 0;
  for (const chunk of [pJwk.d, pJwk.x, pJwk.y, eJwk.d, eJwk.x, eJwk.y]) {
    combined.set(dec(chunk), off); off += 32;
  }
  return base58Encode(combined);
}

export async function decodeBackupKey(code: string): Promise<Pick<KeyPair, 'pub' | 'priv' | 'epub' | 'epriv'> | null> {
  try {
    const bytes = base58Decode(code.trim());
    if (bytes.length !== 192) return null;
    const enc = (b: Uint8Array) => b64ToB64url(btoa(String.fromCharCode(...b)));
    const [d1, x1, y1, d2, x2, y2] = [0, 32, 64, 96, 128, 160].map((o) => enc(bytes.slice(o, o + 32)));

    const privJwk  = { crv: 'P-256', d: d1, ext: true, key_ops: ['sign'],   kty: 'EC', x: x1, y: y1 };
    const eprivJwk = { crv: 'P-256', d: d2, ext: true, key_ops: ['deriveKey'], kty: 'EC', x: x2, y: y2 };

    // Re-derive canonical public keys via Web Crypto (ensures pub matches on-chain format)
    const sigKey  = await crypto.subtle.importKey('jwk', privJwk,  { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
    const encKey  = await crypto.subtle.importKey('jwk', eprivJwk, { name: 'ECDH',  namedCurve: 'P-256' }, true, ['deriveKey']);
    // exportKey for private key returns JWK with x,y,d - strip d to get public JWK
    const sigJwk  = await crypto.subtle.exportKey('jwk', sigKey)  as Record<string, unknown>;
    const encJwk  = await crypto.subtle.exportKey('jwk', encKey)  as Record<string, unknown>;
    const toPub   = (jwk: Record<string, unknown>, ops: string[]) => { const { d: _, ...pub } = jwk; return btoa(JSON.stringify({ ...pub, key_ops: ops })); };

    return {
      priv:  btoa(JSON.stringify({ ...sigJwk,  key_ops: ['sign'] })),
      epub:  toPub(encJwk, []),
      epriv: btoa(JSON.stringify({ ...encJwk,  key_ops: ['deriveKey'] })),
      pub:   toPub(sigJwk, ['verify']),
    };
  } catch { return null; }
}
