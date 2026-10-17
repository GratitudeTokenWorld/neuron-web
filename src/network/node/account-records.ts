/**
 * Directory account records as the node signs, verifies, publishes and
 * registers them. Pure apart from the signature primitives.
 *
 * Account records are keyed by the engine accountId, so they MUST be signed
 * and verified with ENGINE keys — the app JWK path silently rejected every
 * remote record. The payload IS account-resolver's accountRecordPayload — one
 * builder for signer and verifier (SCREENING.md §3).
 */
import type { KeyPair } from '../../core/crypto';
import type { LedgerAccount } from '../../ledger/engine-ledger';
import { engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { sign as engineSign, verify as engineVerify } from '../../engine/core/keys';
import { accountRecordPayload as recordPayload, type AccountRecord } from '../account-resolver';

/** The exact string an account record's `_sig` covers. */
export function accountRecordPayload(acc: Record<string, unknown>): string {
  return recordPayload(acc as AccountRecord);
}

export function signAccountData(acc: Record<string, unknown>, keys: KeyPair): Record<string, unknown> {
  const signer = engineKeysFromAppPrivate(keys.priv);
  return { ...acc, _sig: engineSign(accountRecordPayload(acc), signer.priv) };
}

export function verifyAccountData(acc: Record<string, unknown>): boolean {
  if (!acc._sig || !acc.pub) return false;
  return engineVerify(String(acc._sig), accountRecordPayload(acc), String(acc.pub));
}

/**
 * The optional directory fields every registerAccount call site copies across
 * the same way: present-and-truthy → String, otherwise undefined.
 */
export function optionalAccountFields(d: Record<string, unknown>): Pick<LedgerAccount,
  'linkedAnchor' | 'pqPub' | 'pqKemPub' | 'pinSalt' | 'pinVerifier'> {
  return {
    linkedAnchor: d.linkedAnchor ? String(d.linkedAnchor) : undefined,
    pqPub: d.pqPub ? String(d.pqPub) : undefined,
    pqKemPub: d.pqKemPub ? String(d.pqKemPub) : undefined,
    pinSalt: d.pinSalt ? String(d.pinSalt) : undefined,
    pinVerifier: d.pinVerifier ? String(d.pinVerifier) : undefined,
  };
}

/**
 * A stored/gossiped record → the account shape registerAccount takes.
 * `username` and `pub` differ per call site (some fall back, some do not),
 * so the caller supplies them.
 */
export function ledgerAccountFrom(d: Record<string, unknown>, username: string, pub: string): LedgerAccount {
  return {
    username, pub,
    balance: Number(d.balance || 0), nonce: Number(d.nonce || 0),
    createdAt: Number(d.createdAt || 0), faceMapHash: String(d.faceMapHash || ''),
    ...optionalAccountFields(d),
  };
}

/**
 * The record we publish for one of OUR accounts. NO balance/nonce: a
 * directory entry's `_sig` covers only pub/username/createdAt/faceMapHash, and
 * a tick before chain replay once made `balance: 0` authoritative by version.
 * Balance is chain state, never directory state.
 */
export function ownAccountRecord(acc: LedgerAccount): Record<string, unknown> {
  return {
    username: acc.username, pub: acc.pub,
    createdAt: acc.createdAt, faceMapHash: acc.faceMapHash,
    linkedAnchor: acc.linkedAnchor ?? undefined,
    pqPub: acc.pqPub ?? undefined,
    pqKemPub: acc.pqKemPub ?? undefined,
    pinSalt: acc.pinSalt ?? undefined,
    pinVerifier: acc.pinVerifier ?? undefined,
  };
}
