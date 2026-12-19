import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../node/device', () => ({ getDeviceId: () => 'this-device', getRegionHint: () => undefined }));

import { StorageManager } from '../storage-manager';
import { generateKeyPair as appKeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { signStorageMsg, receiptSigningPayload } from '../storage-signing';
import { MAX_REPLICA_TARGET } from '../../engine/content/custody';
import { presencePayload, type SignedPresence } from '../../engine/content/presence';
import { MAX_OFFLINE_MS } from '../../engine/content/provider-ledger';
import type { StorageReceipt, TrackedCid } from './types';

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
      allProviders: () => [...providers.values()],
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

  it('a genuine self-receipt replayed with a swapped address is dropped, and routing keeps the real one', async () => {
    const keys = await appKeyPair();
    const pub = engineAccountId(keys.priv);
    const { sm, providers } = manager({ [pub]: { smokeAddr: 'addr-real' } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unsigned = {
      cid: 'some-cid', providerPub: pub, requesterPub: pub, latencyMs: 0, success: true,
      timestamp: Date.now(), providerSmokeAddr: 'addr-real',
    };
    const genuine = { ...unsigned, signature: signStorageMsg(receiptSigningPayload(unsigned), keys) } as StorageReceipt;
    const gossip = (r: StorageReceipt) => (sm as unknown as { handleGossipReceipt(r: StorageReceipt): void }).handleGossipReceipt(r);
    gossip({ ...genuine, providerSmokeAddr: 'attacker-addr' });
    await new Promise(r => setTimeout(r, 0));
    expect(providers.get(pub)!.smokeAddr).toBe('addr-real');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('invalid or unsigned'));
  });

  describe('a replayed OLDER genuine self-receipt never moves routing back to the address it carried', () => {
    // The smoke address changes on every restart; a self-receipt signed before
    // one stays valid forever (ARCHITECTURE.md §13 S1 — signing alone is not freshness).
    async function provider(smokeAddr = 'addr-old') {
      const keys = await appKeyPair();
      const pub = engineAccountId(keys.priv);
      const m = manager({ [pub]: { smokeAddr } });
      // Held for 'me', the owner the tests track their CID for.
      const signed = (timestamp: number, providerSmokeAddr: string, cid = 'some-cid'): StorageReceipt => {
        const unsigned = { cid, providerPub: pub, requesterPub: pub, latencyMs: 0, success: true, timestamp, providerSmokeAddr, ownerPub: 'me' };
        return { ...unsigned, signature: signStorageMsg(receiptSigningPayload(unsigned), keys) } as StorageReceipt;
      };
      const internals = m.sm as unknown as {
        handleGossipReceipt(r: StorageReceipt): void;
        presence: { accept(raw: unknown): boolean };
        trackedCids: Map<string, TrackedCid>;
        holderAddrs: Map<string, Map<string, string>>;
        selfAddrAt: Map<string, { ts: number; addr: string }>;
        sweepObservations(now: number): void;
      };
      const gossip = async (r: StorageReceipt) => { internals.handleGossipReceipt(r); await new Promise(res => setTimeout(res, 0)); };
      return { ...m, pub, keys, signed, gossip, internals };
    }

    it('neither the provider\'s address nor its per-CID route', async () => {
      const p = await provider();
      p.internals.trackedCids.set('own-cid', { ownerPub: 'me', confirmedProviders: new Set(), additionalCids: [], lastDistributed: 0 });
      const now = Date.now();
      const captured = p.signed(now - 60_000, 'addr-old', 'own-cid');      // signed before the provider restarted
      await p.gossip(p.signed(now - 1_000, 'addr-new', 'own-cid'));
      expect(p.providers.get(p.pub)!.smokeAddr).toBe('addr-new');
      await p.gossip(captured);
      expect(p.providers.get(p.pub)!.smokeAddr).toBe('addr-new');
      expect(p.internals.holderAddrs.get('own-cid')?.get(p.pub)).toBe('addr-new');
    });

    it('nor past a fresher presence beacon from the same provider', async () => {
      const p = await provider('addr-beacon');      // as the beacon set it (a changed one would also schedule a retry)
      const now = Date.now();
      const beacon = { pub: p.pub, smokeAddr: 'addr-beacon', ts: now - 1_000 };
      const env: SignedPresence = { beacon, signature: signStorageMsg(presencePayload(beacon), p.keys) };
      expect(p.internals.presence.accept(env)).toBe(true);
      expect(p.providers.get(p.pub)!.smokeAddr).toBe('addr-beacon');
      await p.gossip(p.signed(now - 60_000, 'addr-old'));
      expect(p.providers.get(p.pub)!.smokeAddr).toBe('addr-beacon');
    });

    it('and a replayed OLDER genuine beacon moves it neither on arrival nor on a discovery refresh', async () => {
      const p = await provider('addr-old');
      const addr = () => p.providers.get(p.pub)!.smokeAddr;
      const now = Date.now();
      const beacon = (ts: number, smokeAddr: string): SignedPresence => {
        const b = { pub: p.pub, smokeAddr, ts };
        return { beacon: b, signature: signStorageMsg(presencePayload(b), p.keys) };
      };
      await p.gossip(p.signed(now - 1_000, 'addr-live'));
      expect(addr()).toBe('addr-live');
      expect(p.internals.presence.accept(beacon(now - 60_000, 'addr-dead'))).toBe(true);   // captured last session
      expect(addr()).toBe('addr-live');
      // A refresh replaces provider records wholesale, without addresses.
      (p.providers.get(p.pub) as { smokeAddr?: string }).smokeAddr = undefined;
      p.sm.applyKnownPresence();
      expect(addr()).toBe('addr-live');
      // A beacon signed after the self-receipt still moves it, both ways.
      expect(p.internals.presence.accept(beacon(now - 500, 'addr-newer'))).toBe(true);
      expect(addr()).toBe('addr-newer');
      (p.providers.get(p.pub) as { smokeAddr?: string }).smokeAddr = undefined;
      p.sm.applyKnownPresence();
      expect(addr()).toBe('addr-newer');
    });

    it('nor does a beacon older than one lease, even with no self-receipt to beat', async () => {
      const p = await provider('addr-current');
      const b = { pub: p.pub, smokeAddr: 'addr-dead', ts: Date.now() - MAX_OFFLINE_MS - 60_000 };
      expect(p.internals.presence.accept({ beacon: b, signature: signStorageMsg(presencePayload(b), p.keys) })).toBe(true);
      expect(p.providers.get(p.pub)!.smokeAddr).toBe('addr-current');
    });

    it('what it remembers per provider goes when the provider does', async () => {
      const p = await provider();
      await p.gossip(p.signed(Date.now() - 1_000, 'addr-new'));
      expect(p.internals.selfAddrAt.has(p.pub)).toBe(true);
      p.providers.delete(p.pub);
      p.internals.sweepObservations(Date.now());
      expect(p.internals.selfAddrAt.size).toBe(0);
    });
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

/**
 * `confirmedProviders` is persisted per own CID and any validly-signed receipt
 * adds a key to it (ARCHITECTURE.md §13 S11), so it needs a bound of its own;
 * and the repair loop's lapsed-holder drop must not depend on the owner's key
 * being loaded, or such a CID is never pruned.
 */
describe('StorageManager — the confirmed-holder set of an own CID is bounded', () => {
  const CAP = 2 * MAX_REPLICA_TARGET;
  const CID = 'own-cid';

  function tracking(opts: {
    holders: string[];
    live: Set<string>;
    ownerPub?: string;
    providers?: Array<{ pub: string; deviceId?: string }>;
  }) {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const providers = new Map((opts.providers ?? []).map(p => [p.pub, { capacityGB: 10, score: 1, ...p }]));
    const ledger = {
      storageProviders: providers,
      providerLedger: {
        get: (pub: string) => providers.get(pub),
        liveness: { record: () => {}, sweep: () => 0 },
        settledFor: () => new Map(),
      },
      isProviderLive: (pub: string) => opts.live.has(pub),
      getStorageProviders: () => [...providers.values()],
    };
    const saved: Array<{ cid: string; confirmedProviders: string[] }> = [];
    const net = { saveTrackedCid: (r: { cid: string; confirmedProviders: string[] }) => { saved.push(r); } };
    const store = { addPeerFallback: () => {} };
    const sm = new StorageManager(ledger as never, net as never, store as never, new Map());
    const tracked: TrackedCid = {
      ownerPub: opts.ownerPub ?? 'owner-not-loaded-here', confirmedProviders: new Set(opts.holders),
      additionalCids: [], lastDistributed: 0,
    };
    const internals = sm as unknown as {
      trackedCids: Map<string, TrackedCid>;
      holderAddrs: Map<string, Map<string, string>>;
      retryUnconfirmedDistributions(): Promise<void>;
    };
    internals.trackedCids.set(CID, tracked);
    return { sm, tracked, saved, internals };
  }

  // Bound to the tracked owner, or no holder is admitted and the cap is never reached.
  const selfReceipt = (pub: string, addr?: string): StorageReceipt => ({
    providerPub: pub, requesterPub: pub, cid: CID, latencyMs: 0, success: true,
    timestamp: Date.now(), signature: 'checked-upstream', providerSmokeAddr: addr, ownerPub: 'owner-not-loaded-here',
  });

  it('a flood of receipts from fresh keys stops at the cap and displaces no live holder', async () => {
    const liveHolders = ['h0', 'h1', 'h2', 'h3', 'h4'];
    const t = tracking({ holders: liveHolders, live: new Set(liveHolders) });
    for (let i = 0; i < 5 * CAP; i++) await t.sm.handleReceipt(selfReceipt(`fresh-key-${i}`));
    expect(t.sm.holderCounts(CID).ever).toBe(CAP);                     // filled, then capped
    for (const h of liveHolders) expect(t.tracked.confirmedProviders.has(h)).toBe(true);
    // What is persisted is the bounded set, not the flood.
    expect(t.saved.at(-1)!.confirmedProviders.length).toBeLessThanOrEqual(CAP);
  });

  it('holder addresses are kept only for holders the set admitted', async () => {
    const t = tracking({ holders: [], live: new Set() });
    for (let i = 0; i < 5 * CAP; i++) await t.sm.handleReceipt(selfReceipt(`fresh-key-${i}`, `addr-${i}`));
    expect(t.internals.holderAddrs.get(CID)?.size ?? 0).toBeLessThanOrEqual(CAP);
  });

  it('a CID whose owner key is not loaded still has its lapsed holders dropped', async () => {
    const t = tracking({
      holders: ['lapsed-1', 'live-1', 'lapsed-2'],
      live: new Set(['live-1', 'candidate']),
      providers: [{ pub: 'live-1', deviceId: 'dev-a' }, { pub: 'candidate', deviceId: 'dev-b' }],
    });
    await t.internals.retryUnconfirmedDistributions();
    expect([...t.tracked.confirmedProviders]).toEqual(['live-1']);
    expect(t.saved).toContainEqual(expect.objectContaining({ cid: CID, confirmedProviders: ['live-1'] }));
  });
});
