import { describe, it, expect } from 'vitest';

import {
  ProviderLedger, MAX_OFFLINE_MS, STORAGE_TICK_MS, STORAGE_EPOCH_MS, GB_BYTES,
} from './provider-ledger.js';
import type { Block, StoragePayload } from '../core/block.js';

/**
 * The storage custody rules, tested at the layer that owns them.
 *
 * Every rule here is one the settlement arithmetic or the lease model depends on, and
 * each is stated in a comment somewhere in provider-ledger.ts — which is exactly
 * why it also needs a test. (The share-refresh ordering rule was described
 * correctly in a comment, shipped without a guard, and destroyed a live account's
 * redundancy within the hour.)
 */

const PUB = 'provider-1';

/**
 * A minimal block carrying only what ProviderLedger reads. The hash/signature
 * layer is EngineLedger's job — see storage-ledger.test.ts for the signed path.
 */
function blk(type: Block['type'], timestamp: number, storage?: StoragePayload, amount?: bigint): Block {
  return { accountId: PUB, type, timestamp, storage, amount } as unknown as Block;
}

/** Day 100 at 00:00 — epoch boundaries are `floor(ts / STORAGE_EPOCH_MS)`. */
const DAY = 100 * STORAGE_EPOCH_MS;

function registered(capacityGB = 10, at = DAY - STORAGE_EPOCH_MS): ProviderLedger {
  const pl = new ProviderLedger();
  pl.apply(blk('storage-register', at, { capacityGB, deviceId: 'dev-1' }));
  return pl;
}

describe('lease liveness', () => {
  it('treats registration as the start of the lease before any observation', () => {
    const pl = registered(10, DAY);
    expect(pl.isLive(PUB, DAY + MAX_OFFLINE_MS - 1)).toBe(true);
    expect(pl.isLive(PUB, DAY + MAX_OFFLINE_MS)).toBe(false);
  });

  it('renews the lease on OBSERVED SERVICE, not on an announcement', () => {
    // Changed 2026-09-22: the lease used to renew when the provider said it was
    // there. It now renews when the network watched it serve bytes that hashed
    // correctly — evidence it cannot produce without holding them.
    const pl = registered(10, DAY);
    const served = DAY + STORAGE_TICK_MS;
    pl.liveness.record(PUB, true, served);
    expect(pl.isLive(PUB, DAY + MAX_OFFLINE_MS + 1)).toBe(true);
    expect(pl.isLive(PUB, served + MAX_OFFLINE_MS + 1)).toBe(false);
  });

  it('does not renew on anything the provider announces about itself', () => {
    // The heartbeat block is gone entirely (2026-09-22); what remains is an
    // off-chain presence beacon that carries a routing address and renews
    // nothing. A provider that only announces, and is never observed serving,
    // stops counting when the joining grace expires.
    const pl = registered(10, DAY);
    expect(pl.isLive(PUB, DAY + MAX_OFFLINE_MS + 1)).toBe(false);
  });

  it('expires the lease when service stops — declared capacity does not keep content alive', () => {
    const pl = registered(10, DAY);
    const hb = DAY + STORAGE_TICK_MS;
    pl.liveness.record(PUB, true, hb);
    const gone = hb + MAX_OFFLINE_MS + 1;
    expect(pl.isLive(PUB, gone)).toBe(false);
    expect(pl.liveProviders(gone)).toHaveLength(0);
    // ...but the provider is still *registered*: the lease lapsed, the declaration
    // did not. Only custody decisions may use the lease.
    expect(pl.allProviders()).toHaveLength(1);
  });

  it('reports the same lease clock isLive decides on', () => {
    // `leaseExpiresAt` kept reading the deleted heartbeat field after the lease
    // moved to observed service, so it said "expires at registration + window"
    // for a provider isLive knew had served an hour ago. One clock, one answer.
    const pl = registered(10, DAY);
    const served = DAY + STORAGE_TICK_MS;
    pl.liveness.record(PUB, true, served);
    expect(pl.leaseClock(PUB)).toBe(served);
    expect(pl.leaseExpiresAt(PUB)).toBe(served + MAX_OFFLINE_MS);
    expect(pl.isLive(PUB, pl.leaseExpiresAt(PUB) - 1)).toBe(true);
    expect(pl.isLive(PUB, pl.leaseExpiresAt(PUB))).toBe(false);
  });

  it('falls back to registration as the lease clock before any observation', () => {
    const pl = registered(10, DAY);
    expect(pl.leaseClock(PUB)).toBe(DAY);
    expect(pl.leaseExpiresAt(PUB)).toBe(DAY + MAX_OFFLINE_MS);
  });

  it('does not refresh the joining grace on a deregister/re-register cycle', () => {
    // Leaving releases the lease; it does not launder the account's history.
    // Otherwise re-registering every few hours keeps a never-observed provider
    // "live" forever.
    const pl = registered(10, DAY);
    const later = DAY + MAX_OFFLINE_MS + 1_000;
    pl.apply(blk('storage-deregister', later, {}));
    pl.apply(blk('storage-register', later + 1, { capacityGB: 10, deviceId: 'dev-1' }));
    expect(pl.isLive(PUB, later + 2)).toBe(false);
  });

  it('forgets settlement baselines and liveness on clear', () => {
    // A reset that kept baselines would judge the next chain's settle blocks
    // against the previous chain's history.
    const pl = registered(10, DAY);
    pl.liveness.record(PUB, true, DAY + 1);
    (pl as unknown as { settledBytes: Map<string, Map<string, number>> }).settledBytes
      .set(PUB, new Map([['reader', 5]]));
    pl.clear();
    expect(pl.settledFor(PUB).size).toBe(0);
    expect(pl.liveness.size()).toBe(0);
    expect(pl.allProviders()).toHaveLength(0);
  });

  it('holds no lease at all once deregistered', () => {
    const pl = registered(10, DAY);
    pl.apply(blk('storage-deregister', DAY + 1_000, {}));
    expect(pl.isLive(PUB, DAY + 2_000)).toBe(false);
    expect(pl.leaseExpiresAt(PUB)).toBe(0);
    expect(pl.allProviders()).toHaveLength(0);
  });
});

describe('score and free space', () => {
  it('counts free space against bytes HELD, not capacity declared', () => {
    const pl = registered(100, DAY - STORAGE_EPOCH_MS);
    // Bytes held now arrive in an off-chain presence beacon rather than a
    // heartbeat block (`content/presence.ts`), so the ledger record is set
    // directly here — the chain no longer carries this at all.
    pl.providers.get(PUB)!.lastActualStoredBytes = 2 * GB_BYTES;
    expect(pl.freeBytes(PUB)).toBe(100 * GB_BYTES - 2 * GB_BYTES);
  });

  it('never zeroes a provider out on one bad signal', () => {
    const pl = registered(10, DAY);
    const p = pl.providers.get(PUB)!;
    p.spotCheckPassRate = 0;
    p.avgLatencyMs = 100_000;
    pl.updateScore(p);
    expect(p.score).toBeGreaterThan(0);
    expect(p.score).toBeLessThan(0.02);   // 0.1 latency x 0.1 spot; uptime is gone
  });
});


describe('providerAt — who is behind a smoke address (a reader crediting its server)', () => {
  const rec = (pub: string, smokeAddr: string, capacityGB = 10) => ({
    pub, deviceId: 'd', registeredAt: DAY, capacityGB, lastActualStoredBytes: 0, smokeAddr,
    avgLatencyMs: 0, spotCheckPassRate: 1, score: 1, discovered: true,
  });

  it('finds a held provider and a discovered one — a reader rarely holds its server\'s chain', () => {
    const pl = registered();
    pl.providers.get(PUB)!.smokeAddr = 'addr-held';
    pl.setDiscovered([rec('found', 'addr-found')]);
    expect(pl.providerAt('addr-held')).toBe(PUB);
    expect(pl.providerAt('addr-found')).toBe('found');
    expect(pl.providerAt('addr-nobody')).toBeUndefined();
  });

  it('the held chain wins: a discovered record cannot claim an address for a key whose chain says otherwise', () => {
    const pl = registered();
    pl.providers.get(PUB)!.smokeAddr = 'addr-real';
    pl.setDiscovered([rec(PUB, 'addr-stale')]);
    expect(pl.providerAt('addr-stale')).toBeUndefined();
    expect(pl.providerAt('addr-real')).toBe(PUB);
  });

  it('a provider whose lease lives stays known though the next page omits it', () => {
    // A discovery page is a salted slice of 20; with more providers than that,
    // a holder the owner had just probed fell out of the next page, `isLive`
    // went false and repair dropped it (T9 steps 5+6, 2026-12-20).
    const pl = new ProviderLedger();
    const t0 = 10 * DAY;
    const joining = { ...rec('joining', 'addr-j'), registeredAt: t0 };
    pl.setDiscovered([rec('served', 'addr-s'), rec('stranger', 'addr-x'), joining], t0);
    pl.liveness.record('served', true, t0 + 1_000);
    pl.setDiscovered([rec('other', 'addr-o')], t0 + 2_000);
    expect(pl.isLive('served', t0 + 2_000)).toBe(true);
    expect(pl.providerAt('addr-s')).toBe('served');
    expect(pl.providerAt('addr-j')).toBe('joining');          // inside its joining grace
    expect(pl.providerAt('addr-x')).toBeUndefined();          // lease long lapsed: absence is forgetting
    // Until the lease lapses — then the next page lets it go.
    const lapsed = t0 + 1_000 + MAX_OFFLINE_MS;
    expect(pl.isLive('served', lapsed)).toBe(false);
    pl.setDiscovered([rec('other', 'addr-o')], lapsed);
    expect(pl.providerAt('addr-s')).toBeUndefined();
    // A page that carries it deregistered replaces it at once.
    pl.setDiscovered([rec('served2', 'addr-2')], t0);
    pl.liveness.record('served2', true, t0);
    pl.setDiscovered([rec('served2', 'addr-2', 0)], t0 + 1);
    expect(pl.isLive('served2', t0 + 1)).toBe(false);
  });

  it('a deregistered provider is a mesh peer, not custody', () => {
    const pl = registered();
    pl.providers.get(PUB)!.smokeAddr = 'addr-held';
    pl.providers.get(PUB)!.capacityGB = 0;
    pl.setDiscovered([rec('gone', 'addr-gone', 0)]);
    expect(pl.providerAt('addr-held')).toBeUndefined();
    expect(pl.providerAt('addr-gone')).toBeUndefined();
  });
});
