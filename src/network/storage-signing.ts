import { sign as engineSign, verify as engineVerify } from '../engine/core/keys';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import type { KeyPair } from '../core/crypto';

/**
 * The ONE place storage gossip (cache/delete/replace requests, receipts, file
 * announcements) is signed and verified: with the account's ENGINE key, against
 * its engine id. Signing with the app's JWK-based `signData` made every storage
 * message fail verification silently — twice. Nothing in the storage path may
 * sign or verify by hand (SCREENING.md §3).
 */

/** Sign a storage-gossip payload with the engine key derived from an app keypair. */
export function signStorageMsg(payload: string, keys: KeyPair): string {
  return engineSign(payload, engineKeysFromAppPrivate(keys.priv).priv);
}

/**
 * Verify a storage-gossip payload against an account's engine id.
 * Never throws — a malformed signature is simply not a valid one.
 */
export function verifyStorageMsg(signature: unknown, payload: string, enginePub: string): boolean {
  if (typeof signature !== 'string' || !signature || !enginePub) return false;
  try {
    return engineVerify(signature, payload, enginePub);
  } catch {
    return false;
  }
}

/** The fields a cache or spot-check receipt signs over. */
export interface ReceiptSigningFields {
  cid: string;
  providerPub: string;
  requesterPub: string;
  latencyMs: number;
  success: boolean;
  timestamp: number;
  /**
   * The provider's smoke address. Signed: a self-receipt's address is taken as
   * the provider's own, so unsigned it let a replayed receipt redirect routing.
   */
  providerSmokeAddr?: string;
  /**
   * On a self-receipt: whom the provider holds the copy FOR. Signed: a holder
   * keeps one owner per CID (the first signed claim), and an owner who counted
   * a copy held for another key would count one that key can delete.
   */
  ownerPub?: string;
}

/**
 * The payload a cache/spot-check receipt is signed over, by `requesterPub`.
 * One definition for signer and verifier — they drifted once already (the
 * cache path signed one `Date.now()` and stamped another into `timestamp`).
 * The address goes last: it is the only field that may contain ':'.
 */
export function receiptSigningPayload(r: ReceiptSigningFields): string {
  return `receipt:${r.cid}:${r.providerPub}:${r.requesterPub}:${r.latencyMs}:${r.success}:${r.timestamp}`
    + `:${r.ownerPub ?? ''}:${r.providerSmokeAddr ?? ''}`;
}

/**
 * Is this receipt really signed by the key it names as requester? Unverified
 * gossip receipts let any peer complete a publish handoff (ARCHITECTURE.md §13
 * S1). Proves WHO is speaking, not that they are truthful: a self-receipt is the
 * provider's own claim, a third-party receipt is that reader's testimony.
 */
export function verifyReceipt(r: Partial<ReceiptSigningFields> & { signature?: unknown }): boolean {
  if (typeof r?.cid !== 'string' || typeof r.providerPub !== 'string' || typeof r.requesterPub !== 'string'
    || typeof r.latencyMs !== 'number' || typeof r.success !== 'boolean' || typeof r.timestamp !== 'number'
    || (r.providerSmokeAddr != null && typeof r.providerSmokeAddr !== 'string')
    || (r.ownerPub != null && (typeof r.ownerPub !== 'string' || r.ownerPub.includes(':')))) {
    return false;
  }
  return verifyStorageMsg(r.signature, receiptSigningPayload(r as ReceiptSigningFields), r.requesterPub);
}
