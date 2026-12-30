import { beforeAll, describe, expect, it } from 'vitest';
import { engineAccountId } from '../ledger/key-bridge.js';
import { generateAccountKeys } from './account.js';
import type { KeyPair } from './crypto.js';
import {
  type EncryptedKeyBlob, generateRecoveryShare, openBlobPin, openStoredFace, parseKeyBlob, recoverKeysWithFace, sealKeyBlob, verifyKeyBlobHash, xorKey,
} from './face-store.js';
import { deriveFaceRawBits } from './face/face-crypto.js';
import { MATCH_THRESHOLD, compareFaces, measuredFace, quantizeDescriptor, readCanonical, writeCanonical } from './face/matching.js';
import { decryptWithPinKey, encryptWithPinKey, type PinFactor, pinFactor } from './pin-crypto.js';

/** Unit vectors, far apart for different seeds. */
const unit = (v: number[]) => { const n = Math.hypot(...v); return v.map(x => x / n); };
const descriptor = (seed: number) => unit(Array.from({ length: 128 }, (_, i) => Math.sin(seed * 97 + i * (seed + 3))));
/** The same face on another day: `d` away. */
const rescan = (face: number[], seed: number, d: number) => {
  const noise = descriptor(seed), along = noise.reduce((s, x, i) => s + x * face[i]!, 0), side = unit(noise.map((x, i) => x - along * face[i]!));
  const angle = 2 * Math.asin(d / 2);
  return face.map((x, i) => x * Math.cos(angle) + side[i]! * Math.sin(angle));
};

const face = descriptor(4), stranger = descriptor(5);
const from64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
let keys: KeyPair, pub: string, pin: PinFactor, wrongPin: PinFactor, share: Uint8Array, blob: EncryptedKeyBlob;
const seal = (over: Partial<Parameters<typeof sealKeyBlob>[0]> = {}) => sealKeyBlob({ keys, username: 'dana', pub, face: measuredFace(face), faceMapHash: 'fmh', pin, share, ...over });

beforeAll(async () => {
  keys = await generateAccountKeys();
  pub = engineAccountId(keys.priv);
  pin = await pinFactor('4821');
  wrongPin = await pinFactor('4822', pin.salt);
  share = generateRecoveryShare();
  blob = await seal();
});

describe('what opens a sealed account', () => {
  it('face, PIN and share do, across a change of light', async () => {
    const live = rescan(face, 13, 0.8);
    expect(compareFaces(face, live).distance).toBeLessThan(MATCH_THRESHOLD);
    for (const scan of [face, live]) expect((await recoverKeysWithFace(blob, scan, pin, share))?.keys).toEqual(keys);
  });

  it('two of the three do not', async () => {
    expect(await recoverKeysWithFace(blob, stranger, pin, share)).toBeNull();                       // once a PIN leaks, the face is what is left
    expect(await recoverKeysWithFace(blob, face, wrongPin, share)).toBeNull();                       // a rogue relay
    expect(await recoverKeysWithFace(blob, face, pin, generateRecoveryShare())).toBeNull();
  });

  it('a face sealed by another model is refused, not compared, even with the same numbers', async () => {
    const other = await seal({ face: { model: 'another-1', descriptor: face } });
    expect(await recoverKeysWithFace(other, face, pin, share)).toBeNull();
  });

  it('once the relays matched the face, this device\'s own measurement cannot lock the owner out; PIN and share must still be right', async () => {
    const r = await recoverKeysWithFace(blob, stranger, pin, share, true);
    expect(r?.keys.priv).toBe(keys.priv);
    expect(r?.deviceMatched).toBe(false);
    expect(await recoverKeysWithFace(blob, stranger, wrongPin, share, true)).toBeNull();
    expect(await recoverKeysWithFace(blob, stranger, pin, generateRecoveryShare(), true)).toBeNull();
  });

  it('the account id is part of the seal: under another one nothing opens', async () => {
    expect(await recoverKeysWithFace({ ...blob, pub: keys.pub }, face, pin, share)).toBeNull();
  });
});

describe('the custody split', () => {
  /**
   * The literal attack: with the canonical sealed under the PIN alone, the public blob and a guessed PIN walk the whole
   * chain — canonical → face bytes → key — and a 4-digit PIN is the account's only protection.
   */
  async function pinOnlyAttack(b: EncryptedKeyBlob, guess: string): Promise<KeyPair | null> {
    const p = await pinFactor(guess, b.pinSalt);
    const canonical = await decryptWithPinKey(b.encryptedCanonical, p.key);
    if (!canonical) return null;                       // the split stops it here
    const faceBytes = await deriveFaceRawBits(quantizeDescriptor(readCanonical(canonical)!.descriptor), b.pub);
    const plain = await decryptWithPinKey(b.encryptedKeys, await xorKey(faceBytes, p.rawBits));
    return plain ? JSON.parse(plain) as KeyPair : null;
  }

  it('control: sealed without the share, as it once was, blob and PIN give the keys', async () => {
    const faceBytes = await deriveFaceRawBits(quantizeDescriptor(face), pub);
    const old = {
      ...blob,
      encryptedKeys: await encryptWithPinKey(JSON.stringify(keys), await xorKey(faceBytes, pin.rawBits)),
      encryptedCanonical: await encryptWithPinKey(writeCanonical(measuredFace(face)), pin.key),
    };
    expect((await pinOnlyAttack(old, '4821'))?.priv).toBe(keys.priv);
  });

  it('the same attack with the right PIN gets nothing now', async () => {
    expect(await pinOnlyAttack(blob, '4821')).toBeNull();
    expect(await openStoredFace(blob, pin, new Uint8Array(32))).toBeNull();
  });

  it('a factor that is not 32 bytes is refused, or it would shrink the key space unseen', async () => {
    for (const bad of [new Uint8Array(0), new Uint8Array(31), new Uint8Array(33)]) {
      await expect(xorKey(pin.rawBits, bad)).rejects.toThrow();
      await expect(seal({ share: bad })).rejects.toThrow();
    }
  });
});

describe('a new PIN or face', () => {
  it('the new PIN opens it and the old one no longer does', async () => {
    const next = await pinFactor('2222'), sealed = await seal({ pin: next, face: (await openStoredFace(blob, pin, share))! });
    expect(from64(sealed.pinSalt)).toHaveLength(32);
    expect(sealed.pinSalt).not.toBe(blob.pinSalt);
    expect((await recoverKeysWithFace(sealed, face, next, share))?.keys.priv).toBe(keys.priv);
    expect(await recoverKeysWithFace(sealed, face, pin, share)).toBeNull();
    expect(await openBlobPin(sealed, '4821')).toBeNull();
  });
});

describe('the blob', () => {
  it('tells a wrong PIN before any camera session', async () => {
    expect((await openBlobPin(blob, '4821'))?.rawBits).toEqual(pin.rawBits);
    expect(await openBlobPin(blob, '4822')).toBeNull();
  });

  it('its anchor covers the keys, the face hash and the account', async () => {
    expect(await verifyKeyBlobHash(blob, blob.linkedAnchor)).toBe(true);
    for (const f of ['encryptedKeys', 'faceMapHash', 'pub'] as const) expect(await verifyKeyBlobHash({ ...blob, [f]: `${blob[f]}x` }, blob.linkedAnchor), f).toBe(false);
  });

  it('is read only when whole, and without what does not belong to it', () => {
    expect(parseKeyBlob({ ...blob, sig: 'x', extra: 1 })).toEqual(blob);
    for (const k of Object.keys(blob).filter(k => !['createdAt', 'updatedAt'].includes(k))) expect(parseKeyBlob({ ...blob, [k]: undefined }), k).toBeNull();
    for (const v of [1, 2, 4, '3']) expect(parseKeyBlob({ ...blob, pinVersion: v })).toBeNull();
    expect(parseKeyBlob(null)).toBeNull();
  });
});
