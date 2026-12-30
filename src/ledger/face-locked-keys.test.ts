import { describe, it, expect } from 'vitest';

import { generateAccountKeys } from '../core/account.js';
import { generateRecoveryShare, recoverKeysWithFace, sealKeyBlob } from '../core/face-store.js';
import { measuredFace } from '../core/face/matching.js';
import { pinFactor } from '../core/pin-crypto.js';
import { engineKeysFromAppPrivate, engineAccountId } from './key-bridge.js';
import { EngineLedger } from './engine-ledger.js';
import { generateKeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { verifyBlock } from '../engine/core/block.js';
import { testLedger } from './test-ledger.js';
import { attestAt } from '../engine/core/test-identity.js';

/**
 * The user's priority: confirm the face+PIN-locked keys actually work with the new
 * engine. This exercises the REAL face-store (sealKeyBlob /
 * recoverKeysWithFace) end-to-end: lock keys behind face+PIN, recover them, bridge
 * to the engine, and open + sign an account on the engine. No browser needed.
 */

// Deterministic, clearly-distinct 128-D "face descriptors" for the test (different
// seeds are far apart in Euclidean distance, same seed is identical).
function descriptor(seed: number): number[] {
  return Array.from({ length: 128 }, (_, i) => (((i * 13 + seed * 131) % 100) / 100) - 0.5);
}


describe('face-locked keys ↔ engine', () => {
  it('locks keys behind face+PIN, recovers them, and opens + signs on the engine', async () => {
    const keys = await generateAccountKeys();
    const face = descriptor(1);
    const pin = await pinFactor('1234'), share = generateRecoveryShare();

    // Lock the account keys behind face + PIN (the real blob the app stores).
    const blob = await sealKeyBlob({ keys, username: 'alice', pub: engineAccountId(keys.priv), face: measuredFace(face), faceMapHash: 'fmh', pin, share });

    // Recover with the same face + PIN → exact same keys back.
    const recovered = await recoverKeysWithFace(blob, face, pin, share);
    expect(recovered).not.toBeNull();
    expect(recovered!.keys.priv).toBe(keys.priv);

    // The engine identity derived from the keys is stable across create/recover.
    expect(engineAccountId(recovered!.keys.priv)).toBe(engineAccountId(keys.priv));

    // The recovered, face-unlocked keys open an account and sign a valid engine block.
    const engineKeys = engineKeysFromAppPrivate(recovered!.keys.priv);
    const ledger = testLedger();
    const commitment = deriveCommitment('human-alice', engineKeys.pub);
    const open = await ledger.openAccount(engineKeys.pub, engineKeys, {
      nullifier: 'human-alice',
      attestations: attestAt(engineKeys.pub, commitment),
    });
    expect(verifyBlock(open)).toBe(true);
    expect(open.accountId).toBe(engineKeys.pub);

    // And can authorize a payment with the same recovered keys.
    const bob = engineKeysFromAppPrivate((await generateAccountKeys()).priv);
    ledger.registerAccount({ username: 'bob', pub: bob.pub });
    const send = await ledger.createSend(engineKeys.pub, bob.pub, 1000, engineKeys);
    expect(send.error).toBeUndefined();
  });
});
