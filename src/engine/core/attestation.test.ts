import { describe, it, expect } from 'vitest';
import { generateKeyPair, type KeyPair } from './keys.js';
import {
  createAttestation, verifyAttestation, checkQuorum, MAX_ATTESTATION_TTL_MS,
  type QuorumPolicy, type TypedAttestation,
} from './attestation.js';

const CLAIM = 'deadbeefdeadbeef';
const ACCOUNT = '02' + 'ab'.repeat(32);
const scope = { network: 'testnet', accountId: ACCOUNT };
const T = 1_000_000;

function att(a: KeyPair, f: Partial<TypedAttestation> = {}, s = scope): TypedAttestation {
  return createAttestation(s, {
    type: 'personhood', typeVersion: 1, claimHash: CLAIM, issuedAt: T, expiresAt: T + 60_000, ...f,
  }, a);
}

const policy = (trusted: KeyPair[], require: QuorumPolicy['require'] = { personhood: { version: 1, min: 2 } }): QuorumPolicy =>
  ({ network: 'testnet', trustedAttesters: new Set(trusted.map(k => k.pub)), require });

describe('attestation v2', () => {
  it('verifies a single attestation and rejects tampering with any signed field', () => {
    const a = generateKeyPair();
    const x = att(a);
    expect(verifyAttestation(x, scope, CLAIM)).toBe(true);
    expect(verifyAttestation(x, scope, 'other-claim')).toBe(false);
    for (const patch of [{ type: 'stake' }, { typeVersion: 2 }, { issuedAt: T - 1 }, { expiresAt: T + 1 }]) {
      expect(verifyAttestation({ ...x, ...patch }, scope, CLAIM)).toBe(false);
    }
  });

  it('binds the account key and the network: a copy onto either fails the signature', () => {
    const x = att(generateKeyPair());
    expect(verifyAttestation(x, { ...scope, accountId: '03' + 'cd'.repeat(32) }, CLAIM)).toBe(false);
    expect(verifyAttestation(x, { ...scope, network: 'mainnet' }, CLAIM)).toBe(false);
  });

  it('refuses ill-formed fields instead of throwing', () => {
    const x = att(generateKeyPair());
    for (const bad of [null, 7, { ...x, issuedAt: '1000' }, { ...x, typeVersion: 1.5 }, { ...x, sig: 3 }]) {
      expect(verifyAttestation(bad, scope, CLAIM)).toBe(false);
    }
  });

  it('length-prefixed: moving bytes between fields breaks the signature', () => {
    const a = generateKeyPair();
    const x = att(a, { type: 'personhood' }, { network: 'testnet', accountId: ACCOUNT });
    // Under a separator encoding, "testnetp" + "ersonhood" could collide with "testnet" + "personhood".
    expect(verifyAttestation({ ...x, type: 'ersonhood' }, { network: 'testnetp', accountId: ACCOUNT }, CLAIM)).toBe(false);
  });
});

describe('checkQuorum', () => {
  const a = generateKeyPair();
  const b = generateKeyPair();
  const subject = { accountId: ACCOUNT, claimHash: CLAIM, at: T + 1 };

  it('needs `min` distinct trusted attesters', () => {
    expect(checkQuorum([att(a), att(b)], subject, policy([a, b])).ok).toBe(true);
    expect(checkQuorum([att(a), att(b)], subject, policy([a, b], { personhood: { version: 1, min: 3 } })).ok).toBe(false);
    expect(checkQuorum([att(a), att(a)], subject, policy([a, b])).validCount).toBe(1);
  });

  it('counts only trusted keys', () => {
    expect(checkQuorum([att(a), att(b)], subject, policy([a])).validCount).toBe(1);
    expect(checkQuorum([att(a), att(b)], subject, policy([a])).ok).toBe(false);
  });

  it('per-type minimums: a listed type cannot stand in for another (d0-d14 §8 #10)', () => {
    const p = policy([a, b], { judged: { version: 1, min: 1 }, spot: { version: 1, min: 1 } });
    expect(checkQuorum([att(a, { type: 'judged' }), att(b, { type: 'spot' })], subject, p).ok).toBe(true);
    expect(checkQuorum([att(a, { type: 'judged' }), att(b, { type: 'judged' })], subject, p).ok).toBe(false);
    expect(checkQuorum([att(a, { type: 'judged' }), att(b, { type: 'personhood' })], subject, p).ok).toBe(false);
  });

  it('counts only the required type version', () => {
    expect(checkQuorum([att(a, { typeVersion: 2 }), att(b)], subject, policy([a, b])).ok).toBe(false);
  });

  it('T5: the window must hold the open\'s timestamp and be no wider than MAX_ATTESTATION_TTL_MS', () => {
    expect(checkQuorum([att(a), att(b)], { ...subject, at: T - 1 }, policy([a, b])).ok).toBe(false);
    expect(checkQuorum([att(a), att(b)], { ...subject, at: T + 60_001 }, policy([a, b])).ok).toBe(false);
    const wide = { expiresAt: T + MAX_ATTESTATION_TTL_MS + 1 };
    expect(checkQuorum([att(a, wide), att(b, wide)], subject, policy([a, b])).ok).toBe(false);
    const empty = { expiresAt: T };
    expect(checkQuorum([att(a, empty), att(b, empty)], { ...subject, at: T }, policy([a, b])).ok).toBe(false);
  });

  it('a policy that requires nothing accepts nothing', () => {
    expect(checkQuorum([att(a), att(b)], subject, policy([a, b], {})).ok).toBe(false);
    expect(checkQuorum([att(a), att(b)], subject, policy([a, b], { personhood: { version: 1, min: 0 } })).ok).toBe(false);
  });
});
