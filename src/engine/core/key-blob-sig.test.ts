import { describe, it, expect } from 'vitest';
import { generateKeyPair } from './keys.js';
import {
  KEY_BLOB_SIGNED_FIELDS, keyBlobPayload, keyBlobTs, signKeyBlob, signedKeyBlobFields, verifyKeyBlobSig,
} from './key-blob-sig.js';

const kp = generateKeyPair();
const base = () => ({
  pub: kp.pub, username: 'alice', encryptedKeys: 'ct', faceMapHash: 'fmh', createdAt: 1_000, updatedAt: 2_000,
  linkedAnchor: 'anchor', pinSalt: 'salt', pinVersion: 3, pinAttemptState: 'state', pinVerifier: 'pv', encryptedCanonical: 'canon',
});

describe('key-blob signature payload — one builder for signer and verifier', () => {
  it('is deterministic, independent of key order, and survives a JSON round trip', () => {
    const blob = base();
    const reordered = Object.fromEntries(Object.entries(blob).reverse());
    const expected = keyBlobPayload(blob, 'testnet');
    expect(expected).toMatch(/^keyblob:testnet:0[23][0-9a-f]{64}:alice:2000:[0-9a-f]{64}$/);
    expect(keyBlobPayload(reordered, 'testnet')).toBe(expected);
    expect(keyBlobPayload(JSON.parse(JSON.stringify(blob)), 'testnet')).toBe(expected);
    // undefined (dropped by JSON) and absent are the same blob.
    const sparse = { ...blob, pinAttemptState: undefined, linkedAnchor: undefined };
    expect(keyBlobPayload(JSON.parse(JSON.stringify(sparse)), 'testnet')).toBe(keyBlobPayload(sparse, 'testnet'));
  });

  it('changes when ANY covered field, the pub, the username or the network changes', () => {
    const blob = base();
    const p0 = keyBlobPayload(blob, 'testnet');
    for (const f of KEY_BLOB_SIGNED_FIELDS) {
      const changed = { ...blob, [f]: typeof blob[f] === 'number' ? (blob[f] as number) + 1 : `${blob[f]}x` };
      expect(keyBlobPayload(changed, 'testnet'), f).not.toBe(p0);
    }
    expect(keyBlobPayload({ ...blob, username: 'bob' }, 'testnet')).not.toBe(p0);
    expect(keyBlobPayload({ ...blob, pub: generateKeyPair().pub }, 'testnet')).not.toBe(p0);
    expect(keyBlobPayload(blob, 'mainnet')).not.toBe(p0);
  });

  it('covers every field of the blob shape — a new field must be added to the list', () => {
    // Independent of the list: the blob shape as face-store.ts writes it.
    const shape = Object.keys(base()).filter(k => k !== 'pub' && k !== 'username').sort();
    expect([...KEY_BLOB_SIGNED_FIELDS].sort()).toEqual(shape);
  });

  it('fields cannot bleed into each other (no delimiter ambiguity)', () => {
    const a = { ...base(), pinSalt: 'a","b', pinVerifier: 'c' };
    const b = { ...base(), pinSalt: 'a', pinVerifier: 'b","c' };
    expect(keyBlobPayload(a, 'testnet')).not.toBe(keyBlobPayload(b, 'testnet'));
  });

  it('refuses what it cannot canonicalise: a non-scalar field, no ts, no pub/username/encryptedKeys', () => {
    expect(keyBlobPayload({ ...base(), pinSalt: { nested: 1 } }, 'testnet')).toBeNull();
    expect(keyBlobPayload({ ...base(), createdAt: undefined, updatedAt: undefined }, 'testnet')).toBeNull();
    expect(keyBlobPayload({ ...base(), encryptedKeys: '' }, 'testnet')).toBeNull();
    expect(keyBlobPayload({ ...base(), username: 7 }, 'testnet')).toBeNull();
    expect(() => signKeyBlob({ ...base(), pinSalt: [1] }, 'testnet', kp.priv)).toThrow();
  });

  it('ts is updatedAt, falling back to createdAt', () => {
    expect(keyBlobTs(base())).toBe(2_000);
    expect(keyBlobTs({ createdAt: 1_000 })).toBe(1_000);
    expect(keyBlobTs(null)).toBe(0);
  });
});

describe('key-blob signature — sign / verify', () => {
  it('verifies the owner\'s signature and nothing else', () => {
    const blob = base();
    const sig = signKeyBlob(blob, 'testnet', kp.priv);
    expect(verifyKeyBlobSig({ ...blob, sig }, 'testnet')).toBe(true);
    expect(verifyKeyBlobSig({ ...blob, sig }, 'mainnet')).toBe(false);
    expect(verifyKeyBlobSig(blob, 'testnet')).toBe(false);                                   // unsigned
    expect(verifyKeyBlobSig({ ...blob, sig: 'zz' }, 'testnet')).toBe(false);                 // malformed
    expect(verifyKeyBlobSig({ ...blob, encryptedKeys: 'other', sig }, 'testnet')).toBe(false);
    expect(verifyKeyBlobSig({ ...blob, sig: signKeyBlob(blob, 'testnet', generateKeyPair().priv) }, 'testnet')).toBe(false);
    expect(verifyKeyBlobSig(null, 'testnet')).toBe(false);
  });

  it('signedKeyBlobFields keeps the signature valid and drops everything unsigned', () => {
    const blob = { ...base(), pinAttemptState: undefined };
    const signedBlob = { ...blob, sig: signKeyBlob(blob, 'testnet', kp.priv), network: 'x', extra: 'y' };
    const kept = signedKeyBlobFields(signedBlob);
    expect(verifyKeyBlobSig(kept, 'testnet')).toBe(true);
    expect(Object.keys(kept).sort()).toEqual(['pub', 'username', 'sig', ...KEY_BLOB_SIGNED_FIELDS.filter(f => f !== 'pinAttemptState')].sort());
  });
});
