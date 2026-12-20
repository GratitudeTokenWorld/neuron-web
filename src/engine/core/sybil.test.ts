import { describe, it, expect } from 'vitest';
import { generateKeyPair } from './keys.js';
import { checkQuorum, PERSONHOOD_JUDGED, PERSONHOOD_SPOTCHECK } from './attestation.js';
import { attestAt } from './test-identity.js';
import { identityPolicy } from './trusted-attesters.js';
import { deriveCommitment, InMemoryIdentityRegistry } from './identity.js';

/**
 * Invariant #6 (adversarial): a single human cannot mint a second account even by
 * finding a fresh set of willing attesters. The nullifier (derived from the human,
 * not the attesters) is the global gate — so more attesters do not help an attacker.
 */
describe('Sybil resistance across attesters', () => {
  it('blocks a second account for the same human despite a different, fully-valid attester set', () => {
    const registry = new InMemoryIdentityRegistry();
    const nullifier = 'human-mallory';

    // Account 1, attested by A + B.
    const acct1 = generateKeyPair();
    const c1 = deriveCommitment(nullifier, acct1.pub);
    const A = generateKeyPair();
    const B = generateKeyPair();
    expect(checkQuorum(attestAt(acct1.pub, c1, 1000, { attesters: [A, B] }), { accountId: acct1.pub, claimHash: c1, at: 1000 }, identityPolicy('testnet', [A.pub, B.pub], 2)).ok).toBe(true);
    expect(registry.register(nullifier, c1, acct1.pub).ok).toBe(true);

    // Account 2, different key, DIFFERENT attesters C + D — the attestations all verify …
    const acct2 = generateKeyPair();
    const c2 = deriveCommitment(nullifier, acct2.pub);
    const C = generateKeyPair();
    const D = generateKeyPair();
    expect(checkQuorum(attestAt(acct2.pub, c2, 1000, { attesters: [C, D] }), { accountId: acct2.pub, claimHash: c2, at: 1000 }, identityPolicy('testnet', [C.pub, D.pub], 2)).ok).toBe(true);

    // … but the human's nullifier is already spent, so it is rejected globally.
    const r = registry.register(nullifier, c2, acct2.pub);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/already used/);
  });
});

/**
 * D14: the quorum is one JUDGED session plus k − 1 independent SPOT-CHECKS,
 * from distinct trusted attesters. Every other shape — two judgements, one
 * relay signing both roles, a retired legacy type — is one relay's word.
 */
describe('the D14 personhood quorum shape', () => {
  const acct = generateKeyPair();
  const claim = deriveCommitment('human-x', acct.pub);
  const A = generateKeyPair();
  const B = generateKeyPair();
  const policy = identityPolicy('testnet', [A.pub, B.pub], 2);
  const subject = { accountId: acct.pub, claimHash: claim, at: 1000 };
  const one = (who: typeof A, type: string) => attestAt(acct.pub, claim, 1000, { attesters: [who], type })[0]!;

  it('judged by one relay, spot-checked by the other: passes', () => {
    expect(checkQuorum([one(A, PERSONHOOD_JUDGED), one(B, PERSONHOOD_SPOTCHECK)], subject, policy).ok).toBe(true);
  });

  it('two judgements and no spot-check: refused', () => {
    expect(checkQuorum([one(A, PERSONHOOD_JUDGED), one(B, PERSONHOOD_JUDGED)], subject, policy).ok).toBe(false);
  });

  it('one relay signing both roles: refused', () => {
    expect(checkQuorum([one(A, PERSONHOOD_JUDGED), one(A, PERSONHOOD_SPOTCHECK)], subject, policy).ok).toBe(false);
  });

  it('a judgement plus the retired legacy type: refused', () => {
    expect(checkQuorum([one(A, PERSONHOOD_JUDGED), one(B, 'personhood')], subject, policy).ok).toBe(false);
  });

  it('two spot-checks and no judgement: refused', () => {
    expect(checkQuorum([one(A, PERSONHOOD_SPOTCHECK), one(B, PERSONHOOD_SPOTCHECK)], subject, policy).ok).toBe(false);
  });
});
