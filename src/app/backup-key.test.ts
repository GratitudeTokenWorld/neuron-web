import { describe, it, expect } from 'vitest';
import { base58Encode, base58Decode, encodeBackupKey, decodeBackupKey } from './backup-key.js';
import type { KeyPair } from '../core/crypto';

const enc = new TextEncoder();

describe('base58 (Bitcoin alphabet)', () => {
  it('matches the published "Hello World!" vector', () => {
    expect(base58Encode(enc.encode('Hello World!'))).toBe('2NEpo7TZRRrLZSi2U');
    expect(base58Decode('2NEpo7TZRRrLZSi2U')).toEqual(enc.encode('Hello World!'));
  });

  it('keeps leading zero bytes as leading 1s, both ways', () => {
    expect(base58Encode(new Uint8Array([0, 0, 1]))).toBe('112');
    expect(base58Decode('112')).toEqual(new Uint8Array([0, 0, 1]));
    expect(base58Encode(new Uint8Array([0, 0]))).toBe('11');
    expect(base58Decode('11')).toEqual(new Uint8Array([0, 0]));
  });

  it('round-trips random 192-byte payloads (the backup key size)', () => {
    for (let i = 0; i < 20; i++) {
      const bytes = crypto.getRandomValues(new Uint8Array(192));
      expect(base58Decode(base58Encode(bytes))).toEqual(bytes);
    }
  });

  it('rejects characters outside the alphabet (0, O, I, l)', () => {
    for (const bad of ['0', 'O', 'I', 'l', '+']) {
      expect(() => base58Decode(`2N${bad}`)).toThrow('Invalid Base58 character');
    }
  });
});

async function appKeys(): Promise<KeyPair> {
  const sig = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const ecdh = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
  const priv = await crypto.subtle.exportKey('jwk', sig.privateKey);
  const epriv = await crypto.subtle.exportKey('jwk', ecdh.privateKey);
  return { priv: btoa(JSON.stringify(priv)), epriv: btoa(JSON.stringify(epriv)), pub: '', epub: '' } as KeyPair;
}

describe('backup key encode/decode', () => {
  it('round-trips both P-256 private keys and re-derives the public halves', async () => {
    const keys = await appKeys();
    const code = encodeBackupKey(keys);
    const decoded = await decodeBackupKey(code);
    expect(decoded).not.toBeNull();
    const want = JSON.parse(atob(keys.priv)) as { d: string; x: string; y: string };
    const got = JSON.parse(atob(decoded!.priv)) as { d: string; x: string; y: string };
    expect([got.d, got.x, got.y]).toEqual([want.d, want.x, want.y]);
    const wantE = JSON.parse(atob(keys.epriv)) as { d: string };
    expect((JSON.parse(atob(decoded!.epriv)) as { d: string }).d).toBe(wantE.d);
    // The public record carries no private scalar.
    const pub = JSON.parse(atob(decoded!.pub)) as Record<string, unknown>;
    expect(pub.d).toBeUndefined();
    expect([pub.x, pub.y]).toEqual([want.x, want.y]);
    expect(pub.key_ops).toEqual(['verify']);
  });

  it('tolerates surrounding whitespace', async () => {
    const code = encodeBackupKey(await appKeys());
    expect(await decodeBackupKey(`  ${code}\n`)).not.toBeNull();
  });

  it('returns null — never throws — for a wrong length or garbage', async () => {
    expect(await decodeBackupKey(base58Encode(new Uint8Array(191).fill(7)))).toBeNull();
    expect(await decodeBackupKey('not-base58!')).toBeNull();
    expect(await decodeBackupKey('')).toBeNull();
  });
});
