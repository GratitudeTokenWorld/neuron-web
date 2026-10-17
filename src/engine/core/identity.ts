import { hashHex, utf8ToBytes, type Hex } from './hash.js';

/**
 * Identity dedup — "one human, one account". A NULLIFIER is a deterministic
 * per-human tag (same human → same nullifier, so a second account is refused);
 * a COMMITMENT binds it to one account key so an attestation cannot be replayed
 * for another key. ARCHITECTURE.md §10.1.
 *
 * The registry here is an in-memory reference with no production caller —
 * consensus does not consult it yet (ARCHITECTURE.md §13, S8 / R4).
 * SECURITY: consensus weight is personhood, so this layer is consensus-critical
 * (§5.5 defense-in-depth).
 */

/** Deterministic per-human tag. Same human → same nullifier (enables dedup). */
export type Nullifier = Hex;
/** Per-account commitment binding a human's nullifier to an account key. */
export type IdentityCommitment = Hex;

/** The commitment an open block carries: binds a nullifier to one account key. */
export function deriveCommitment(nullifier: Nullifier, accountPub: Hex): IdentityCommitment {
  return hashHex(utf8ToBytes(`identity ${nullifier} ${accountPub}`));
}

export interface RegisterResult {
  ok: boolean;
  reason?: string;
}

/** Append-only registry of consumed nullifiers + their commitments. */
export interface IdentityRegistry {
  /** True if this human (nullifier) has already opened an account. */
  has(nullifier: Nullifier): boolean;
  /** Look up the commitment a nullifier was registered with, if any. */
  commitmentOf(nullifier: Nullifier): IdentityCommitment | undefined;
  /** Fails if the nullifier was already used or the commitment does not bind it to `accountPub`. */
  register(nullifier: Nullifier, commitment: IdentityCommitment, accountPub: Hex): RegisterResult;
}

export class InMemoryIdentityRegistry implements IdentityRegistry {
  private readonly used = new Map<Nullifier, IdentityCommitment>();

  has(nullifier: Nullifier): boolean {
    return this.used.has(nullifier);
  }

  commitmentOf(nullifier: Nullifier): IdentityCommitment | undefined {
    return this.used.get(nullifier);
  }

  register(nullifier: Nullifier, commitment: IdentityCommitment, accountPub: Hex): RegisterResult {
    if (this.used.has(nullifier)) {
      return { ok: false, reason: 'nullifier already used (one human, one account)' };
    }
    if (deriveCommitment(nullifier, accountPub) !== commitment) {
      return { ok: false, reason: 'commitment does not bind nullifier to account key' };
    }
    this.used.set(nullifier, commitment);
    return { ok: true };
  }
}
