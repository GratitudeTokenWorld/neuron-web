/**
 * TEST FIXTURE — never imported by shipping code. Two attesters, the policy
 * that trusts them, and attestations made the way a relay makes them
 * (attestation v2, D0). Shipping code trusts only the baked set
 * (trusted-attesters.ts), so these keys validate nothing outside a test.
 */
import { generateKeyPair, type KeyPair } from './keys.js';
import {
  createAttestation, MAX_ATTESTATION_TTL_MS, PERSONHOOD_JUDGED, PERSONHOOD_SPOTCHECK,
  type QuorumPolicy, type TypedAttestation,
} from './attestation.js';
import { identityPolicy, IDENTITY_QUORUM } from './trusted-attesters.js';
import { deriveCommitment } from './identity.js';
import { hashHex, utf8ToBytes, type Hex } from './hash.js';

export const TEST_ATTESTERS: readonly KeyPair[] = [generateKeyPair(), generateKeyPair()];

export function testIdentityPolicy(network = 'testnet', attesters: readonly KeyPair[] = TEST_ATTESTERS): QuorumPolicy {
  return identityPolicy(network, attesters.map(a => a.pub), IDENTITY_QUORUM);
}

/**
 * Each attester signs (network, accountId, claimHash) for a window opening at
 * `issuedAt` — the first as the judge, the rest as spot-checkers (D14), unless
 * `type` forces one type on all of them.
 */
export function attestAt(
  accountId: Hex,
  claimHash: Hex,
  issuedAt = Date.now(),
  opts: { network?: string; attesters?: readonly KeyPair[]; ttlMs?: number; type?: string } = {},
): TypedAttestation[] {
  return (opts.attesters ?? TEST_ATTESTERS).map((a, i) => createAttestation(
    { network: opts.network ?? 'testnet', accountId },
    {
      type: opts.type ?? (i === 0 ? PERSONHOOD_JUDGED : PERSONHOOD_SPOTCHECK), typeVersion: 1, claimHash,
      issuedAt, expiresAt: issuedAt + (opts.ttlMs ?? MAX_ATTESTATION_TTL_MS),
    },
    a,
  ));
}

/** What an honest client hands `EngineLedger.openAccount`, attested now. */
export function testIdentity(
  accountId: Hex,
  nullifier: string,
  opts: { network?: string; attesters?: readonly KeyPair[] } = {},
): { nullifier: string; attestations: TypedAttestation[] } {
  return { nullifier, attestations: attestAt(accountId, deriveCommitment(nullifier, accountId), Date.now(), opts) };
}

/**
 * A stand-in account key for a label ('bob', 'x' …): 33 bytes of hex, the
 * width the block codec carries a key in. A label that already is one is kept.
 */
export function keyOf(label: string): Hex {
  return /^0[23][0-9a-f]{64}$/.test(label) ? label : '02' + hashHex(utf8ToBytes(`test-key ${label}`));
}
