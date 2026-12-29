import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { verifyReceipt } from '../storage-signing';
import { REDUNDANCY_TARGET, MAX_REPLICA_TARGET } from '../../engine/content/custody';
import { signReceipt, askedRedundancyTarget, receiptScore, appendWindowed } from './receipts';
import type { StorageReceipt } from './types';

afterEach(() => vi.restoreAllMocks());

let reader: KeyPair, other: KeyPair, provider: KeyPair;
let readerPub: string, otherPub: string, providerPub: string;
beforeAll(async () => {
  [reader, other, provider] = await Promise.all([appKeyPair(), appKeyPair(), appKeyPair()]);
  readerPub = engineAccountId(reader.priv);
  otherPub = engineAccountId(other.priv);
  providerPub = engineAccountId(provider.priv);
});

describe('signReceipt', () => {
  it('produces a receipt verifyReceipt accepts — and only for the named requester', () => {
    const r = signReceipt(
      { providerPub, requesterPub: readerPub, cid: 'c', latencyMs: 5, success: true, timestamp: 1, providerSmokeAddr: 'smoke://p' },
      reader, { responseRank: 1, totalProviders: 2 },
    );
    expect(verifyReceipt(r)).toBe(true);
    expect(r.providerSmokeAddr).toBe('smoke://p');
    // Rank and total are unsigned display hints; the signed fields — the address included — are not.
    expect(verifyReceipt({ ...r, responseRank: 2 } as typeof r)).toBe(true);
    expect(verifyReceipt({ ...r, success: false })).toBe(false);
    expect(verifyReceipt({ ...r, requesterPub: otherPub })).toBe(false);
    expect(verifyReceipt({ ...r, providerSmokeAddr: 'smoke://attacker' })).toBe(false);
  });
});

describe('askedRedundancyTarget — the cache request\'s target is attacker-written', () => {
  it('clamps a huge request to MAX_REPLICA_TARGET', () => {
    expect(askedRedundancyTarget({ redundancyTarget: 1e9 })).toBe(MAX_REPLICA_TARGET);
    expect(askedRedundancyTarget({ redundancyTarget: Infinity })).toBe(REDUNDANCY_TARGET);
  });
  it('defaults a missing or non-numeric target, floors fractions, and never goes below 1', () => {
    expect(askedRedundancyTarget({})).toBe(REDUNDANCY_TARGET);
    expect(askedRedundancyTarget({ redundancyTarget: NaN })).toBe(REDUNDANCY_TARGET);
    expect(askedRedundancyTarget({ redundancyTarget: '30' as unknown as number })).toBe(REDUNDANCY_TARGET);
    expect(askedRedundancyTarget({ redundancyTarget: 12.9 })).toBe(12);
    expect(askedRedundancyTarget({ redundancyTarget: -5 })).toBe(1);
  });
});

describe('receipt window and score', () => {
  const R = (o: Partial<StorageReceipt>): StorageReceipt =>
    ({ providerPub: 'p', requesterPub: 'r', cid: 'c', latencyMs: 100, success: true, timestamp: 10, signature: '', ...o });

  it('drops receipts at or before the cutoff', () => {
    const list = appendWindowed([R({ timestamp: 5 }), R({ timestamp: 6 })], R({ timestamp: 9 }), 5);
    expect(list.map(r => r.timestamp)).toEqual([6, 9]);
  });

  it('pass rate counts failures; latency averages successes, inflated by response rank', () => {
    const s = receiptScore([
      R({ latencyMs: 100, responseRank: 1, totalProviders: 2 }),   // ×1
      R({ latencyMs: 100, responseRank: 2, totalProviders: 2 }),   // ×1.5
      R({ success: false, latencyMs: 9999 }),
    ]);
    expect(s.passRate).toBeCloseTo(2 / 3);
    expect(s.avgLatencyMs).toBeCloseTo(125);
  });

  it('leaves latency unset when nothing succeeded', () => {
    expect(receiptScore([R({ success: false })])).toEqual({ passRate: 0 });
  });
});
