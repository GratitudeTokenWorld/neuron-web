import { describe, it, expect } from 'vitest';

import {
  compareFaces, quantizeDescriptor, descriptorSpread, readCanonical,
  MATCH_THRESHOLD, ENROLL_SPREAD_LIMIT, ENROLL_SPREAD_WARN,
} from './face/matching.js';
import {
  createEncryptedKeyBlob, isBlobPin, recoverKeysWithFace, updateAttemptStateInBlob,
  generateRecoveryShare, deriveCombinedKey,
} from './face-store.js';
import { generateAccountKeys } from './account.js';
import { derivePinRawBits, decryptWithPinKey, encryptWithPinKey } from './pin-crypto.js';
import { deriveFaceRawBits } from './face/face-crypto.js';

/**
 * The gap these tests close: every existing face test compares a descriptor
 * either to ITSELF (distance 0) or to an obviously different one (distance ~1).
 * Real recovery lives in neither case — it is the same person re-scanned hours
 * later in different light, which lands just under the threshold. Nothing covered
 * that band, so a comparison that was roughly twice as strict as intended
 * shipped and made dim-room accounts unrecoverable in daylight.
 */

/** Deterministic PRNG so a failure is reproducible rather than "sometimes". */
function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const gauss = (rnd: () => number) => {
  let u = 0, v = 0, s = 0;
  do { u = rnd() * 2 - 1; v = rnd() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
  return u * Math.sqrt(-2 * Math.log(s) / s);
};

/** The face model's output is scaled to length 1 (face/sface.ts); model that exactly. */
function descriptor(seed: number): number[] {
  const rnd = mulberry32(seed);
  const v = Array.from({ length: 128 }, () => gauss(rnd));
  const n = Math.hypot(...v);
  return v.map(x => x / n);
}

/** The same face re-scanned: `base` displaced by ~`target` and renormalised. */
function rescan(base: number[], seed: number, target: number): number[] {
  const rnd = mulberry32(seed);
  const n = Array.from({ length: 128 }, () => gauss(rnd));
  const nn = Math.hypot(...n);
  const v = base.map((x, i) => x + (n[i] / nn) * target);
  const vn = Math.hypot(...v);
  return v.map(x => x / vn);
}

describe('compareFaces — the band real recovery lives in', () => {
  it('accepts the same face re-scanned under different lighting', () => {
    const enrolled = descriptor(1);
    // Inside what the relay's Sybil check treats as "the same human". Recovery must agree with that, or the
    // network refuses a second account for a face it will not let its owner recover with.
    for (const target of [0.35, 0.6, 0.9]) {
      const live = rescan(enrolled, 7, target);
      const { distance, match } = compareFaces(enrolled, live);
      expect(distance).toBeLessThan(MATCH_THRESHOLD);
      expect(match).toBe(true);
    }
  });

  it('rejects a different person', () => {
    const { distance, match } = compareFaces(descriptor(1), descriptor(2));
    expect(distance).toBeGreaterThan(MATCH_THRESHOLD);
    expect(match).toBe(false);
  });

  it('REGRESSION: quantizing before comparing turns an owner near the threshold into a stranger', () => {
    // The shipped bug, pinned so it cannot come back. Rounding to 0.1 bins is a
    // large fraction of a unit-norm descriptor's per-component RMS (~0.088).
    // Every one of these pairs passes the raw test; quantized, none does.
    const enrolled = descriptor(3);
    for (const target of [1.2, 1.25, 1.3]) {
      const live = rescan(enrolled, 11, target);
      expect(compareFaces(enrolled, live).match).toBe(true);

      const quantized = compareFaces(quantizeDescriptor(enrolled), quantizeDescriptor(live));
      expect(quantized.distance).toBeGreaterThan(compareFaces(enrolled, live).distance);
      expect(quantized.match).toBe(false);
    }
  });
});

describe('recoverKeysWithFace — cross-session face, not a byte-identical one', () => {
  it('recovers the keys when the live scan differs as it does across lighting', async () => {
    const keys = await generateAccountKeys();
    const enrolled = descriptor(4);
    const blob = await createEncryptedKeyBlob(keys, 'dana', enrolled, 'facemap-hash', '1234');

    // This is the production failure verbatim: enrolled in one light, recovered
    // in another. It returned null before the raw-comparison fix.
    const live = rescan(enrolled, 13, 0.8);
    expect(compareFaces(enrolled, live).distance).toBeLessThan(MATCH_THRESHOLD);

    const recovered = await recoverKeysWithFace(blob, live, '1234');
    expect(recovered).not.toBeNull();
    expect(recovered!.keys.priv).toBe(keys.priv);
  });

  it('a face sealed by another model is refused, not compared: even its own owner, even the same numbers', async () => {
    const keys = await generateAccountKeys();
    const face = descriptor(4);
    const blob = await createEncryptedKeyBlob(keys, 'dana', face, 'facemap-hash', '1234');
    const pinKey = await crypto.subtle.importKey('raw', await derivePinRawBits('1234', Uint8Array.from(atob(blob.pinSalt!), c => c.charCodeAt(0))) as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const other = { ...blob, encryptedCanonical: await encryptWithPinKey(JSON.stringify({ model: 'dlib-1', descriptor: face }), pinKey) };
    expect(await recoverKeysWithFace(blob, face, '1234')).not.toBeNull();
    expect(await recoverKeysWithFace(other, face, '1234')).toBeNull();
  });

  it('still refuses a different person holding the right PIN', async () => {
    const keys = await generateAccountKeys();
    const blob = await createEncryptedKeyBlob(keys, 'erin', descriptor(5), 'facemap-hash', '1234');
    // The face is the only factor left once a PIN leaks, so this is the check
    // that must not be relaxed alongside the one above.
    expect(await recoverKeysWithFace(blob, descriptor(6), '1234')).toBeNull();
  });
});

describe('pinVersion=3 — the custody split', () => {
  /**
   * REGRESSION, run as the literal attack: v2 sealed encryptedCanonical under
   * the PIN key alone, so blob + guessed PIN walked the whole chain — canonical
   * → faceBytes → XOR → private key — making the 4-digit PIN the account's only
   * protection and leaking the biometric. (The first test proves the chain still
   * works on a v2 blob, so the second proving it dead on v3 is meaningful.)
   */
  async function pinOnlyAttack(blob: Awaited<ReturnType<typeof createEncryptedKeyBlob>>, pin: string): Promise<{ priv: string } | null> {
    // The attacker's inputs: the public blob and the PIN. No face, no share.
    const salt = Uint8Array.from(atob(blob.pinSalt!), c => c.charCodeAt(0));
    const pinBytes = await derivePinRawBits(pin, salt);
    const pinKey = await crypto.subtle.importKey('raw', pinBytes as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const canonicalJson = await decryptWithPinKey(blob.encryptedCanonical!, pinKey);
    if (!canonicalJson) return null;                       // v3 stops it HERE
    const face = readCanonical(canonicalJson)!.descriptor;
    const faceBytes = await deriveFaceRawBits(quantizeDescriptor(face), blob.pub);
    const shared = await deriveCombinedKey(faceBytes, pinBytes);
    const plain = await decryptWithPinKey(blob.encryptedKeys, shared);
    return plain ? JSON.parse(plain) as { priv: string } : null;
  }

  it('v2 control: blob + PIN alone recovers the private key (the flaw)', async () => {
    const keys = await generateAccountKeys();
    const blob = await createEncryptedKeyBlob(keys, 'v2victim', descriptor(20), 'hash', '4821');
    expect(blob.pinVersion).toBe(2);
    const stolen = await pinOnlyAttack(blob, '4821');
    expect(stolen?.priv).toBe(keys.priv);
  });

  it('v3: the same attack with the same correct PIN recovers nothing', async () => {
    const keys = await generateAccountKeys();
    const share = generateRecoveryShare();
    const blob = await createEncryptedKeyBlob(keys, 'v3victim', descriptor(21), 'hash', '4821', keys.pub, share);
    expect(blob.pinVersion).toBe(3);
    // The chain dies at encryptedCanonical: it needs PIN AND share, and the
    // share is not in the blob. Nothing downstream is reachable.
    expect(await pinOnlyAttack(blob, '4821')).toBeNull();
    // And the recovery API agrees: correct face + correct PIN, no share → null.
    expect(await recoverKeysWithFace(blob, descriptor(21), '4821')).toBeNull();
  });

  it('v3: a rogue relay (share, no PIN) recovers nothing', async () => {
    const keys = await generateAccountKeys();
    const share = generateRecoveryShare();
    const blob = await createEncryptedKeyBlob(keys, 'v3b', descriptor(22), 'hash', '4821', keys.pub, share);
    expect(await recoverKeysWithFace(blob, descriptor(22), undefined, share)).toBeNull();
    expect(await recoverKeysWithFace(blob, descriptor(22), '9999', share)).toBeNull();
  });

  it('v3: wrong share fails even with correct face and PIN', async () => {
    const keys = await generateAccountKeys();
    const blob = await createEncryptedKeyBlob(keys, 'v3c', descriptor(23), 'hash', '4821', keys.pub, generateRecoveryShare());
    expect(await recoverKeysWithFace(blob, descriptor(23), '4821', generateRecoveryShare())).toBeNull();
  });

  it('v3: all three factors recover, including across a lighting change', async () => {
    const keys = await generateAccountKeys();
    const enrolled = descriptor(24);
    const share = generateRecoveryShare();
    const blob = await createEncryptedKeyBlob(keys, 'v3d', enrolled, 'hash', '4821', keys.pub, share);
    // Same-session scan and a cross-lighting rescan (the T5.3 band) both work.
    for (const live of [enrolled, rescan(enrolled, 41, 0.36)]) {
      const r = await recoverKeysWithFace(blob, live, '4821', share);
      expect(r).not.toBeNull();
      expect(r!.keys.priv).toBe(keys.priv);
    }
    // Wrong person with the right PIN and the right share is still refused.
    expect(await recoverKeysWithFace(blob, descriptor(25), '4821', share)).toBeNull();
  });

  it('v3: once the relays matched the face, this device\'s own measurement cannot lock the owner out — PIN and share still must be right', async () => {
    const keys = await generateAccountKeys();
    const share = generateRecoveryShare();
    const blob = await createEncryptedKeyBlob(keys, 'v3e', descriptor(26), 'hash', '4821', keys.pub, share);
    const off = descriptor(27);   // what a device that measures differently makes of the same face
    expect(await recoverKeysWithFace(blob, off, '4821', share)).toBeNull();
    const r = await recoverKeysWithFace(blob, off, '4821', share, true);
    expect(r?.keys.priv).toBe(keys.priv);
    expect(r?.deviceMatched).toBe(false);
    expect(await recoverKeysWithFace(blob, off, '9999', share, true)).toBeNull();
    expect(await recoverKeysWithFace(blob, off, '4821', generateRecoveryShare(), true)).toBeNull();
  });

  it('isBlobPin tells a wrong PIN before any camera session', async () => {
    const keys = await generateAccountKeys();
    const blob = await createEncryptedKeyBlob(keys, 'v3f', descriptor(28), 'hash', '4821', keys.pub, generateRecoveryShare());
    expect(await isBlobPin(blob, '4821')).toBe(true);
    expect(await isBlobPin(blob, '4822')).toBe(false);
  });

  it('v3: attempt counter round-trips like v2 (same enrollment-key rule)', async () => {
    const keys = await generateAccountKeys();
    const enrolled = descriptor(26);
    const share = generateRecoveryShare();
    const blob = await createEncryptedKeyBlob(keys, 'v3e', enrolled, 'hash', '4821', keys.pub, share);
    const first = await recoverKeysWithFace(blob, enrolled, '4821', share);
    const carried = await updateAttemptStateInBlob(blob, first!.faceKey, { failedAttempts: 2, lockedUntil: 1_900_000_000_000 });
    const second = await recoverKeysWithFace(carried, rescan(enrolled, 43, 0.3), '4821', share);
    expect(second!.attemptState).toEqual({ failedAttempts: 2, lockedUntil: 1_900_000_000_000 });
  });
});

describe('blob attempt counter — sealed and read under the SAME key', () => {
  /**
   * The counter is encrypted with the enrollment-canonical face key. Recovery
   * used to re-derive its read key from the LIVE scan instead, which quantizes
   * into 0.1 bins that a fresh camera frame never reproduces across all 128
   * dimensions — so it never decrypted once, and every recovery silently
   * reported zero failed attempts. Nothing failed loudly because the fallback
   * is the same shape as a real answer.
   */
  it('round-trips a non-zero counter through a cross-session recovery', async () => {
    const keys = await generateAccountKeys();
    const enrolled = descriptor(10);
    const blob = await createEncryptedKeyBlob(keys, 'frank', enrolled, 'facemap-hash', '1234');

    // A prior recovery banked some failed attempts, sealed with the face key
    // recoverKeysWithFace hands back (the enrollment-canonical one).
    const first = await recoverKeysWithFace(blob, enrolled, '1234');
    expect(first).not.toBeNull();
    const carried = await updateAttemptStateInBlob(blob, first!.faceKey, {
      failedAttempts: 4, lockedUntil: 1_800_000_000_000,
    });

    // Next device, next session: a DIFFERENT scan of the same face — the case
    // that always failed, because the read key was derived from this scan.
    const live = rescan(enrolled, 17, 0.36);
    const second = await recoverKeysWithFace(carried, live, '1234');
    expect(second).not.toBeNull();
    expect(second!.attemptState).toEqual({ failedAttempts: 4, lockedUntil: 1_800_000_000_000 });
  });

  it('falls back to zero rather than blocking a blob with no counter', async () => {
    const keys = await generateAccountKeys();
    const enrolled = descriptor(11);
    const blob = await createEncryptedKeyBlob(keys, 'gina', enrolled, 'facemap-hash', '1234');
    // A pre-field blob, and a corrupt one: neither may cost a legitimate user
    // their account, so both degrade to "no attempts recorded".
    for (const variant of [
      { ...blob, pinAttemptState: undefined },
      { ...blob, pinAttemptState: 'bm90LWEtY2lwaGVydGV4dA==' },
    ]) {
      const r = await recoverKeysWithFace(variant, enrolled, '1234');
      expect(r).not.toBeNull();
      expect(r!.attemptState).toEqual({ failedAttempts: 0, lockedUntil: 0 });
    }
  });
});

describe('descriptorSpread — enrollment capture quality', () => {
  it('is ~0 for identical samples and grows with disagreement', () => {
    const base = descriptor(8);
    expect(descriptorSpread([base, base, base]).max).toBeCloseTo(0, 6);

    const clean = [base, rescan(base, 21, 0.08), rescan(base, 22, 0.09)];
    expect(descriptorSpread(clean).max).toBeLessThan(ENROLL_SPREAD_WARN);
  });

  it('flags a sitting whose own samples are as far apart as two people', () => {
    const base = descriptor(9);
    // A dark/blurry capture: three shots of ONE face, seconds apart, landing
    // further from each other than the match threshold. Whatever their mean
    // encodes, its owner cannot reproduce it later — so enrollFace refuses it
    // rather than minting an account that is unrecoverable by construction.
    const noisy = [base, rescan(base, 31, 1.2), rescan(base, 32, 1.4)];
    expect(descriptorSpread(noisy).max).toBeGreaterThanOrEqual(ENROLL_SPREAD_LIMIT);
  });
});
