import { describe, it, expect, vi, afterEach } from 'vitest';

// node.ts drags in libp2p; StorageManager needs only these two from it.
vi.mock('../node', () => ({ getDeviceId: () => 'this-device', getRegionHint: () => undefined }));

import { StorageManager } from '../storage-manager';
import type { StorageReceipt } from './types';

/**
 * Wiring of the outsider-keyed gossip state into StorageManager.handleReceipt
 * (the bounds themselves are pinned in gossip-observations.test.ts).
 */

afterEach(() => vi.restoreAllMocks());

function manager(known: Record<string, { smokeAddr?: string }>) {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const providers = new Map(Object.entries(known).map(([pub, p]) => [pub, { pub, capacityGB: 1, ...p }]));
  const ledger = {
    storageProviders: providers,
    providerLedger: {
      get: (pub: string) => providers.get(pub),
      liveness: { record: () => {}, sweep: () => 0 },
      settledFor: () => new Map(),
    },
    isProviderLive: () => true,
    getStorageProviders: () => [...providers.values()],
  };
  const addPeerFallback = vi.fn();
  const store = { addPeerFallback };
  const net = { saveTrackedCid: () => {} };
  const sm = new StorageManager(ledger as never, net as never, store as never, new Map());
  return { sm, addPeerFallback, providers };
}

const R = (o: Partial<StorageReceipt>): StorageReceipt => ({
  providerPub: 'p1', requesterPub: 'third-party', cid: 'some-cid', latencyMs: 10, success: true,
  timestamp: Date.now(), signature: 's', ...o,
});

describe('StorageManager.handleReceipt — outsider-keyed state', () => {
  it('keeps no score window for a provider that does not exist', async () => {
    const { sm } = manager({ p1: { smokeAddr: 'addr-p1' } });
    for (let i = 0; i < 20; i++) await sm.handleReceipt(R({ providerPub: `ghost-${i}` }));
    for (let i = 0; i < 20; i++) expect(sm.getReceipts(`ghost-${i}`)).toEqual([]);
    await sm.handleReceipt(R({ providerPub: 'p1' }));
    expect(sm.getReceipts('p1')).toHaveLength(1);
  });

  it('an attacker-chosen address becomes neither a fallback peer nor a per-CID route', async () => {
    const { sm, addPeerFallback } = manager({ p1: { smokeAddr: 'addr-p1' } });
    await sm.handleReceipt(R({ providerPub: 'p1', providerSmokeAddr: 'attacker-addr' }));
    await sm.handleReceipt(R({ providerPub: 'ghost', providerSmokeAddr: 'attacker-addr', cid: 'any-cid' }));
    expect(addPeerFallback).not.toHaveBeenCalledWith('attacker-addr');
    expect(sm.getCidSmokeAddrs('some-cid')).toEqual([]);
    expect(sm.getCidSmokeAddrs('any-cid')).toEqual([]);
  });

  it('a known provider\'s own address is still learned as a fallback; per CID only for tracked CIDs', async () => {
    const { sm, addPeerFallback } = manager({ p1: { smokeAddr: 'addr-p1' } });
    await sm.handleReceipt(R({ providerPub: 'p1', providerSmokeAddr: 'addr-p1' }));
    expect(addPeerFallback).toHaveBeenCalledWith('addr-p1');
    expect(sm.getCidSmokeAddrs('some-cid')).toEqual([]);   // not one of our CIDs
  });

  it('the periodic observation sweep also sweeps co-failure history', async () => {
    const { sm, providers } = manager({ p1: { smokeAddr: 'addr-p1' } });
    const internals = sm as unknown as {
      domains: { record(pub: string, ok: boolean): void; trackedHolders(): number };
      sweepObservations(now: number): void;
    };
    internals.domains.record('p1', false);
    expect(internals.domains.trackedHolders()).toBe(1);
    providers.delete('p1');                                // the provider departed
    internals.sweepObservations(Date.now());
    expect(internals.domains.trackedHolders()).toBe(0);
  });
});
