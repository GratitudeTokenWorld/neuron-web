import { describe, it, expect } from 'vitest';
import { createEncryptedKeyBlob, generateRecoveryShare } from './face-store.js';
import { generateAccountKeys } from './account.js';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge.js';
import { KEY_BLOB_SIGNED_FIELDS, signKeyBlob, verifyKeyBlobSig } from '../engine/core/key-blob-sig.js';

/**
 * The signature is only as good as its coverage of the REAL blob. This reads
 * the shape from createEncryptedKeyBlob itself, so a field added there without
 * being added to KEY_BLOB_SIGNED_FIELDS fails here instead of shipping unsigned.
 */
describe('key-blob owner signature over a real v3 blob', () => {
  it('covers every field createEncryptedKeyBlob writes, and verifies against the engine accountId', async () => {
    const keys = await generateAccountKeys();
    const engine = engineKeysFromAppPrivate(keys.priv);
    const descriptor = Array.from({ length: 128 }, (_, i) => Math.sin(i) * 0.1);
    const blob = await createEncryptedKeyBlob(keys, 'alice', descriptor, 'fmh', '4821', engine.pub, generateRecoveryShare());

    const covered = new Set<string>(['pub', 'username', ...KEY_BLOB_SIGNED_FIELDS]);
    expect(Object.keys(blob).filter(k => !covered.has(k))).toEqual([]);

    const raw = blob as unknown as Record<string, unknown>;
    const wire = JSON.parse(JSON.stringify({ ...raw, sig: signKeyBlob(raw, 'testnet', engine.priv) }));
    expect(verifyKeyBlobSig(wire, 'testnet')).toBe(true);
    for (const f of Object.keys(blob)) {
      const v = wire[f];
      expect(verifyKeyBlobSig({ ...wire, [f]: typeof v === 'number' ? v + 1 : `${v}x` }, 'testnet'), f).toBe(false);
    }
  });
});
