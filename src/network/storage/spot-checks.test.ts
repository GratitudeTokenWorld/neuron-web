import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { verifyReceipt } from '../storage-signing';
import { CustodySignals } from '../../engine/content/custody';
import { FAILURES_BEFORE_EVICTION } from '../../engine/content/custody-sampling';
import { runSpotChecks, type SpotCheckDeps } from './spot-checks';
import type { StorageReceipt, TrackedCid } from './types';

afterEach(() => vi.restoreAllMocks());

let owner: KeyPair, ownerPub: string;
beforeAll(async () => {
  owner = await appKeyPair();
  ownerPub = engineAccountId(owner.priv);
});

const HOLDER = 'holder-pub';
const CID = 'bafy-own-cid';

function setup(store: Partial<SpotCheckDeps['store']>) {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const tracked: TrackedCid = { ownerPub, confirmedProviders: new Set([HOLDER]), additionalCids: [], lastDistributed: 5 };
  /** Receipts recorded here — the only place one goes since D8 (no topic, no recipient). */
  const recorded: StorageReceipt[] = [];
  const liveness = vi.fn();
  const coFailure = vi.fn();
  const handleReceipt = vi.fn(async (r: StorageReceipt) => { recorded.push(r); });
  const signals = new CustodySignals();
  const deps = {
    ledger: {
      getStorageProviders: () => [],
      providerLedger: { get: (pub: string) => (pub === HOLDER ? { pub: HOLDER, smokeAddr: 'holder-addr' } : undefined), liveness: { record: liveness } },
    },
    store: { isStarted: () => true, ...store },
    localKeys: new Map([[ownerPub, owner]]),
    trackedCids: new Map([[CID, tracked]]),
    cidStuckCount: new Map([[CID, 3]]),
    signals,
    recordCoFailure: coFailure,
    recordProbe: vi.fn(),
    liveHolderCount: () => 99,          // fully replicated: no unconfirmed probing
    handleReceipt,
    localDeviceId: () => 'this-device',
  } as unknown as SpotCheckDeps;
  return { deps, tracked, recorded, liveness, coFailure, handleReceipt, signals };
}

describe('runSpotChecks — a tampered holder', () => {
  it('is recorded as a failure, THEN evicted', async () => {
    const t = setup({
      fetchBlockFromProvider: async () => new Uint8Array([1, 2, 3]),
      verifyBlockIntegrity: async () => false,
    });
    await runSpotChecks(t.deps);

    // The receipt the comment promised: signed, failed, about this holder —
    // recorded here, with no network handle to tell anyone else (D8).
    expect(t.recorded).toHaveLength(1);
    const r = t.recorded[0]!;
    expect(r).toMatchObject({ providerPub: HOLDER, requesterPub: ownerPub, cid: CID, success: false, latencyMs: 9999 });
    expect(verifyReceipt(r)).toBe(true);
    expect('net' in t.deps).toBe(false);
    // Lease and co-failure evidence recorded.
    expect(t.liveness).toHaveBeenCalledWith(HOLDER, false);
    expect(t.coFailure).toHaveBeenCalledWith(HOLDER, false);
    // And evicted at once, with repair unblocked.
    expect(t.tracked.confirmedProviders.has(HOLDER)).toBe(false);
    expect(t.tracked.lastDistributed).toBe(0);
    expect(t.deps.cidStuckCount.has(CID)).toBe(false);
  });
});

describe('runSpotChecks — an unreachable holder', () => {
  it('records a failure receipt for the failure that evicts it, too', async () => {
    const t = setup({ fetchBlockFromProvider: async () => { throw new Error('dial failed'); } });
    for (let i = 0; i < FAILURES_BEFORE_EVICTION; i++) await runSpotChecks(t.deps);
    expect(t.tracked.confirmedProviders.has(HOLDER)).toBe(false);
    // One receipt per failed check — including the evicting one.
    expect(t.recorded.map(r => r.success)).toEqual(Array(FAILURES_BEFORE_EVICTION).fill(false));
  });

  it('an unconfirmed provider failing a probe still gets no receipt', async () => {
    const t = setup({ fetchBlockFromProvider: async () => { throw new Error('dial failed'); } });
    t.tracked.confirmedProviders.clear();
    (t.deps as unknown as { liveHolderCount: () => number }).liveHolderCount = () => 0;
    (t.deps.ledger as unknown as { getStorageProviders: () => unknown[] }).getStorageProviders =
      () => [{ pub: HOLDER, smokeAddr: 'holder-addr', deviceId: 'other-device' }];
    await runSpotChecks(t.deps);
    expect(t.recorded).toEqual([]);
  });
});
