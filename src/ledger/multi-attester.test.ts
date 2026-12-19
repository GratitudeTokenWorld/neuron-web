import { describe, it, expect } from 'vitest';

import { generateKeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { TEST_ATTESTERS, attestAt } from '../engine/core/test-identity.js';
import { testLedger } from './test-ledger.js';

/**
 * Multi-attester quorum at the ledger open path: openAccount enforces k = 2
 * distinct trusted attesters end to end (the same rule addBlock applies, D0).
 */

const [relayA] = TEST_ATTESTERS;

describe('multi-attester quorum (attester #2)', () => {
  it('accepts an open carrying 2 independent personhood attestations', async () => {
    const ledger = testLedger();
    const alice = generateKeyPair();
    const commitment = deriveCommitment('human-alice', alice.pub);

    const open = await ledger.openAccount(alice.pub, alice, {
      nullifier: 'human-alice',
      attestations: attestAt(alice.pub, commitment),
    });
    expect(open.type).toBe('open');
    expect(ledger.getAccountBalance(alice.pub)).toBeGreaterThan(0);
  });

  it('rejects an open with only ONE attestation when 2 are required', async () => {
    const ledger = testLedger();
    const bob = generateKeyPair();
    const commitment = deriveCommitment('human-bob', bob.pub);

    await expect(
      ledger.openAccount(bob.pub, bob, {
        nullifier: 'human-bob',
        attestations: attestAt(bob.pub, commitment, Date.now(), { attesters: [relayA!] }),
      }),
    ).rejects.toThrow(/quorum/i);
  });

  it('does not count the same attester twice toward the quorum', async () => {
    const ledger = testLedger();
    const carol = generateKeyPair();
    const commitment = deriveCommitment('human-carol', carol.pub);

    // Two attestations, but both from relayA — only one distinct attester.
    await expect(
      ledger.openAccount(carol.pub, carol, {
        nullifier: 'human-carol',
        attestations: attestAt(carol.pub, commitment, Date.now(), { attesters: [relayA!, relayA!] }),
      }),
    ).rejects.toThrow(/quorum/i);
  });
});
