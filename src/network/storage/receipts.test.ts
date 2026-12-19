import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { signStorageMsg, verifyReceipt } from '../storage-signing';
import { REDUNDANCY_TARGET, MAX_REPLICA_TARGET } from '../../engine/content/custody';
import { receiptPayload, type ReadReceipt, type SignedReceipt } from '../../engine/content/read-receipts';
import { signReceipt, askedRedundancyTarget, receiptScore, appendWindowed } from './receipts';
import { ReadEconomy, type EconomyDeps } from './economy';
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

describe('ReadEconomy.acceptReadReceipt — receipts others hand us', () => {
  const read = (o: Partial<ReadReceipt> = {}): ReadReceipt => ({
    reader: readerPub, provider: providerPub, counter: 1, bytesTotal: 1_000, readsTotal: 1, lastLatencyMs: 10, ts: 1, ...o,
  });
  const signed = (r: ReadReceipt, by: KeyPair): SignedReceipt => ({ receipt: r, signature: signStorageMsg(receiptPayload(r), by) });

  function economy(settled = new Map<string, number>()): ReadEconomy {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = {
      localKeys: new Map([[providerPub, provider]]),
      ledger: {
        storageProviders: new Map(),
        providerLedger: { settledFor: () => settled },
        getAccountChain: () => [],
      },
      store: {},
      providerBySmokeAddr: () => undefined,
      ownFileRecords: () => [],
    } as unknown as EconomyDeps;
    return new ReadEconomy(deps);
  }

  it('keeps a receipt signed by its reader', () => {
    const e = economy();
    const env = signed(read(), reader);
    e.acceptReadReceipt(env);
    expect(e.settlementReceipts(providerPub)).toEqual([env]);
  });

  it('refuses one signed by anyone else, and holds nothing for it', () => {
    const e = economy();
    e.acceptReadReceipt(signed(read(), other));
    expect(e.settlementReceipts(providerPub)).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('read receipt refused: signature does not verify'));
  });

  it('refuses a provider vouching for itself', () => {
    const e = economy();
    e.acceptReadReceipt(signed(read({ reader: providerPub }), provider));
    expect(e.settlementReceipts(providerPub)).toEqual([]);
  });

  it('ignores malformed envelopes without throwing', () => {
    const e = economy();
    for (const bad of [undefined, null, {}, { receipt: read() }, { receipt: read(), signature: 7 }]) {
      expect(e.acceptReadReceipt(bad)).toBeUndefined();
    }
    expect(e.settlementReceipts(providerPub)).toEqual([]);
  });

  it('a replayed counter does not displace the receipt held', () => {
    const e = economy();
    const first = signed(read({ counter: 2, bytesTotal: 2_000 }), reader);
    e.acceptReadReceipt(first);
    e.acceptReadReceipt(signed(read({ counter: 2, bytesTotal: 9_000 }), reader));
    expect(e.settlementReceipts(providerPub)).toEqual([first]);
  });

  it('a regressed receipt gets the reader\'s OWN higher receipt back to resume from', () => {
    const e = economy();
    const high = signed(read({ counter: 5, bytesTotal: 5_000, readsTotal: 5 }), reader);
    e.acceptReadReceipt(high);
    const reply = e.acceptReadReceipt(signed(read({ counter: 1, bytesTotal: 100 }), reader));
    expect(reply?.resume).toContainEqual(high);
  });
});
