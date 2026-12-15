import { VERIFICATION_MINT_AMOUNT } from '../../core/dag-block.js';
import type { Block } from '../../engine/core/block.js';
import type { AccountAccumulator } from '../../engine/core/accumulator.js';
import type { TypedAttestation } from '../../engine/core/attestation.js';
import type { Nullifier } from '../../engine/core/identity.js';

/**
 * Signer shape the engine block builders need (compressed P-256 pub + 32-byte
 * priv, both hex). App accounts hold WebCrypto JWKs; key-bridge.ts converts.
 */
export interface SignerKeys {
  pub: string;
  priv: string;
}

export interface LedgerAccount {
  username: string;
  pub: string;
  // Directory-record fields the app's Account carries through registerAccount.
  // Not engine state: `balance` here is a stale record value, never chain state.
  balance?: number;
  nonce?: number;
  createdAt?: number;
  faceMapHash?: string;
  linkedAnchor?: string;
  pqPub?: string;
  pqKemPub?: string;
  pinSalt?: string;
  pinVerifier?: string;
}

/** A legacy contract record. Nothing creates one: there is no VM (ARCHITECTURE.md §4.2). */
export interface LegacyContract {
  name: string;
  owner: string;
  code: string;
  deployedAt: number;
  state: Record<string, unknown>;
}

export interface OpenIdentity {
  nullifier: Nullifier;
  attestations: TypedAttestation[];
}

/** A chain this node holds, with the accumulator its next block must extend. */
export interface Held {
  chain: Block[];
  acc: AccountAccumulator;
}

export const MINT = BigInt(VERIFICATION_MINT_AMOUNT);

/**
 * Recipient-witnessed finality: a foreign block is `pending` this long after we
 * apply it, then `confirmed`, unless a double-spend proof freezes its account
 * first (→ `rejected`). Latency only, no bandwidth cost.
 */
export const CHALLENGE_WINDOW_MS = 5_000;

/**
 * Per-shard committee size for VRF self-sortition; a block is `final` at
 * ⌈2/3 × this⌉ seats. Larger = stronger finality, more votes — O(committee), not O(network).
 */
export const DEFAULT_COMMITTEE_SIZE = 64;

/** How many past epochs of validator-weight snapshots to retain (bounds late-vote verification). */
export const EPOCH_WEIGHT_RETAIN = 4;

/**
 * Independent personhood attesters required to OPEN an account (k-of-N Sybil
 * resistance; ARCHITECTURE.md §10.2). Gates new accounts only — replayed chains
 * go through addBlock. Build-injected (`__REQUIRED_ATTESTERS__`): 1 for a
 * LOCAL_ONLY dev stack, else 2; 2 outside the bundler.
 */
declare const __REQUIRED_ATTESTERS__: number | undefined;
export const REQUIRED_ATTESTERS = typeof __REQUIRED_ATTESTERS__ !== 'undefined' ? __REQUIRED_ATTESTERS__ : 2;

export type BlockStatus = 'final' | 'confirmed' | 'rejected' | 'pending' | 'unknown';
