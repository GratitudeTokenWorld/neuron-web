/**
 * Cache/spot-check receipts (the gossip kind, not read receipts): signing,
 * the rolling per-provider window and the displayed score it yields, and the
 * clamp on the attacker-written replica target a cache request carries.
 */

import type { KeyPair } from '../../core/crypto';
import { signStorageMsg, receiptSigningPayload, type ReceiptSigningFields } from '../storage-signing';
import { REDUNDANCY_TARGET, MAX_REPLICA_TARGET } from '../../engine/content/custody';
import type { StorageReceipt, CacheRequest } from './types';

/**
 * Sign `unsigned` as its `requesterPub` and attach the unsigned extras after
 * the signature. The provider's address is a SIGNED field, not an extra.
 */
export function signReceipt(
  unsigned: ReceiptSigningFields,
  keys: KeyPair,
  extra: Partial<Omit<StorageReceipt, keyof ReceiptSigningFields | 'signature'>> = {},
): StorageReceipt {
  return {
    ...unsigned,
    signature: signStorageMsg(receiptSigningPayload(unsigned), keys),
    ...extra,
  };
}

/** One window of receipts: drop those at or before `cutoff`, then append. */
export function appendWindowed(
  list: readonly StorageReceipt[] | undefined,
  receipt: StorageReceipt,
  cutoff: number,
): StorageReceipt[] {
  const kept = (list || []).filter(r => r.timestamp > cutoff);
  kept.push(receipt);
  return kept;
}

/**
 * Pass rate and rank-adjusted latency over a provider's receipt window. Rank
 * inflates a later responder's effective latency, rewarding first-to-respond.
 * `avgLatencyMs` is undefined when nothing succeeded (the caller keeps its value).
 */
export function receiptScore(list: readonly StorageReceipt[]): { passRate: number; avgLatencyMs?: number } {
  const successful = list.filter(r => r.success);
  const passRate = list.length > 0 ? successful.length / list.length : 1.0;
  if (successful.length === 0) return { passRate };
  const adjustedLatencies = successful.map(r => {
    const rankMultiplier = (r.responseRank && r.totalProviders && r.totalProviders > 1)
      ? 1 + (r.responseRank - 1) / r.totalProviders
      : 1.0;
    return r.latencyMs * rankMultiplier;
  });
  return { passRate, avgLatencyMs: adjustedLatencies.reduce((s, v) => s + v, 0) / adjustedLatencies.length };
}

/**
 * The holder target a cache request asks for, clamped — ⚠ it is
 * attacker-written, so unclamped it could conscript capacity.
 */
export function askedRedundancyTarget(req: Pick<CacheRequest, 'redundancyTarget'>): number {
  return typeof req.redundancyTarget === 'number' && Number.isFinite(req.redundancyTarget)
    ? Math.min(Math.max(1, Math.floor(req.redundancyTarget)), MAX_REPLICA_TARGET)
    : REDUNDANCY_TARGET;
}
