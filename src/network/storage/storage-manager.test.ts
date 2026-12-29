import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../node/device', () => ({ getDeviceId: () => 'this-device', getRegionHint: () => undefined, deviceGroupKey: () => undefined }));

import { StorageManager } from '../storage-manager';
import { generateKeyPair as appKeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { signStorageMsg, verifyStorageMsg, receiptSigningPayload } from '../storage-signing';
import { MAX_REPLICA_TARGET, RELEASE_AT } from '../../engine/content/custody';
import { presencePayload, type SignedPresence } from '../../engine/content/presence';
import { MAX_OFFLINE_MS } from '../../engine/content/provider-ledger';
import type { StorageReceipt, TrackedCid } from './types';
import { testLedger } from '../../ledger/test-ledger';

/**
 * Wiring of the outsider-keyed gossip state into StorageManager.handleReceipt
 * (the bounds themselves are pinned in gossip-observations.test.ts).
 */

afterEach(() => vi.restoreAllMocks());

/** This node's own key: a receipt it signed is its own spot check. */
const ME = 'me';

function manager(known: Record<string, { smokeAddr?: string; deviceId?: string; human?: string }>, opts: { live?: (pub: string) => boolean } = {}) {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const providers = new Map(Object.entries(known).map(([pub, p]) => [pub, { pub, capacityGB: 1, ...p }]));
  const liveness = { record: vi.fn(), sweep: () => 0 };
  const ledger = {
    storageProviders: providers,
    providerLedger: {
      get: (pub: string) => providers.get(pub),
      allProviders: () => [...providers.values()],
      liveness,
    },
    isProviderLive: opts.live ?? (() => true),
    getStorageProviders: () => [...providers.values()],
    // A device of `human` where one is named, else its own human.
    getAccountChain: (pub: string) => [known[pub]?.human ? { type: 'sub-open', parent: known[pub].human } : { type: 'open' }],
    revokedBy: () => false,
  };
  const addPeerFallback = vi.fn();
  const fetched: string[] = [];
  // The owner's probe: every holder serves the right bytes unless a test says otherwise.
  const store = {
    addPeerFallback,
    isStarted: () => true,
    fetchBlockFromProvider: vi.fn(async (addr: string) => { fetched.push(addr); return new Uint8Array([1]); }),
    verifyBlockIntegrity: vi.fn(async (_cid: string, _bytes: Uint8Array) => true),
    deleteBlock: vi.fn(async (_cid: string) => {}),
    dropLost: vi.fn(async (_cid: string) => {}),
  };
  const net = { saveTrackedCid: () => {} };
  const sm = new StorageManager(ledger as never, net as never, store as never, new Map([[ME, {} as never]]));
  return { sm, addPeerFallback, providers, liveness, store, fetched };
}

const R = (o: Partial<StorageReceipt>): StorageReceipt => ({
  providerPub: 'p1', requesterPub: 'third-party', cid: 'some-cid', latencyMs: 10, success: true,
  timestamp: Date.now(), signature: 's', ...o,
});

describe('StorageManager.handleReceipt — outsider-keyed state', () => {
  it('keeps no score window for a provider that does not exist', async () => {
    const { sm } = manager({ p1: { smokeAddr: 'addr-p1' } });
    for (let i = 0; i < 20; i++) await sm.handleReceipt(R({ providerPub: `ghost-${i}`, requesterPub: ME }));
    for (let i = 0; i < 20; i++) expect(sm.getReceipts(`ghost-${i}`)).toEqual([]);
    await sm.handleReceipt(R({ providerPub: 'p1', requesterPub: ME }));
    expect(sm.getReceipts('p1')).toHaveLength(1);
  });

  it('a stranger\'s receipts move no score — only this node\'s own spot checks do (D7)', async () => {
    const { sm, providers } = manager({ p1: { smokeAddr: 'addr-p1' } });
    const p1 = providers.get('p1') as unknown as { spotCheckPassRate?: number; avgLatencyMs?: number };
    for (let i = 0; i < 20; i++) await sm.handleReceipt(R({ success: false, latencyMs: 9_999, requesterPub: `colluder-${i}` }));
    expect(sm.getReceipts('p1')).toEqual([]);
    expect(p1.spotCheckPassRate).toBeUndefined();
    expect(p1.avgLatencyMs).toBeUndefined();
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
    const gossip = (r: StorageReceipt) => (sm as unknown as { handleDeliveredReceipt(r: StorageReceipt): void }).handleDeliveredReceipt(r);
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
        handleDeliveredReceipt(r: StorageReceipt): void;
        presence: { accept(raw: unknown): boolean };
        trackedCids: Map<string, TrackedCid>;
        holderAddrs: Map<string, Map<string, string>>;
        selfAddrAt: Map<string, { ts: number; addr: string }>;
        sweepObservations(now: number): void;
      };
      const gossip = async (r: StorageReceipt) => { internals.handleDeliveredReceipt(r); await new Promise(res => setTimeout(res, 0)); };
      return { ...m, pub, keys, signed, gossip, internals };
    }

    it('neither the provider\'s address nor its per-CID route', async () => {
      const p = await provider();
      p.internals.trackedCids.set('own-cid', {
        ownerPub: 'me', confirmedProviders: new Set(), additionalCids: [], lastDistributed: 0, assigned: new Set([p.pub]),
      });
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
 * A receipt is a nomination, never evidence (DECISIONS.md D7): Mallory's ten
 * fake providers, vouched for by her own receipts, kept themselves "live" and
 * repair placed no real copy (research/2026-09-26/C-liveness-timestamps.md, Q3).
 */
describe('StorageManager — only the owner\'s own observations count (D7)', () => {
  const CID = 'own-cid';
  const FAKES = Array.from({ length: 10 }, (_, i) => `fake-${i}`);

  function owner(opts: { live?: (pub: string) => boolean } = {}) {
    const known: Record<string, { smokeAddr?: string }> = { h1: { smokeAddr: 'addr-h1' } };
    for (const f of FAKES) known[f] = { smokeAddr: `addr-${f}` };
    const m = manager(known, opts);
    const internals = m.sm as unknown as { trackedCids: Map<string, TrackedCid> };
    const tracked: TrackedCid = {
      ownerPub: ME, confirmedProviders: new Set(), additionalCids: [], lastDistributed: 0, assigned: new Set(['h1']),
    };
    internals.trackedCids.set(CID, tracked);
    return { ...m, tracked };
  }
  const bound = (pub: string): StorageReceipt => R({ cid: CID, providerPub: pub, requesterPub: pub, ownerPub: ME });

  it('a colluder\'s success receipts for fake holders renew no lease, admit nothing, and prompt no probe', async () => {
    const o = owner();
    for (let round = 0; round < 3; round++) {
      for (const f of FAKES) await o.sm.handleReceipt(R({ cid: CID, providerPub: f, requesterPub: 'mallory', ownerPub: ME }));
    }
    expect(o.liveness.record).not.toHaveBeenCalled();
    expect(o.sm.holderCounts(CID)).toEqual({ live: 0, ever: 0 });
    expect(o.fetched).toEqual([]);
  });

  it('a fake\'s OWN receipt, bound to the owner but never assigned, is neither probed nor admitted', async () => {
    const o = owner();
    for (const f of FAKES) await o.sm.handleReceipt(bound(f));
    expect(o.fetched).toEqual([]);
    expect(o.sm.holderCounts(CID).ever).toBe(0);
    expect(o.liveness.record).not.toHaveBeenCalled();
  });

  it('an assigned holder\'s bound receipt admits it only once the owner\'s own probe hash-checks the bytes', async () => {
    const o = owner();
    o.store.verifyBlockIntegrity.mockResolvedValueOnce(false);        // it served the wrong bytes
    await o.sm.handleReceipt(bound('h1'));
    expect(o.fetched).toEqual(['addr-h1']);
    expect(o.sm.holderCounts(CID).ever).toBe(0);
    // A failed probe records nothing — it was a stranger's word that prompted it.
    expect(o.liveness.record).not.toHaveBeenCalled();
    o.store.fetchBlockFromProvider.mockRejectedValueOnce(new Error('unreachable'));
    await o.sm.handleReceipt(bound('h1'));                             // inside the cooldown: no second probe
    expect(o.fetched).toEqual(['addr-h1']);

    const later = owner();
    await later.sm.handleReceipt(bound('h1'));
    expect(later.sm.holderCounts(CID).ever).toBe(1);
    expect(later.liveness.record).toHaveBeenCalledWith('h1', true);
  });

  it('a reader\'s receipt about a counted holder whose lease lapsed prompts one own probe per cooldown, however many arrive', async () => {
    const o = owner({ live: () => false });
    o.tracked.confirmedProviders.add('h1');
    for (let i = 0; i < 50; i++) await o.sm.handleReceipt(R({ cid: CID, providerPub: 'h1', requesterPub: `reader-${i}` }));
    expect(o.fetched).toEqual(['addr-h1']);
    // …and a live one prompts none: the spot checks already watch it.
    const live = owner();
    live.tracked.confirmedProviders.add('h1');
    await live.sm.handleReceipt(R({ cid: CID, providerPub: 'h1', requesterPub: 'reader' }));
    expect(live.fetched).toEqual([]);
  });

  it('this node\'s own spot check of a holder whose bound receipt it holds admits it', async () => {
    const o = owner();
    o.store.fetchBlockFromProvider.mockRejectedValueOnce(new Error('flaky dial'));
    await o.sm.handleReceipt(bound('h1'));                             // the probe failed: remembered as bound, not admitted
    expect(o.sm.holderCounts(CID).ever).toBe(0);
    await o.sm.handleReceipt(R({ cid: CID, providerPub: 'h1', requesterPub: ME }));  // spot-checks.ts saw it serve
    expect(o.sm.holderCounts(CID).ever).toBe(1);
    // A stranger's success receipt is no spot check.
    const other = owner();
    other.store.fetchBlockFromProvider.mockRejectedValueOnce(new Error('flaky dial'));
    await other.sm.handleReceipt(bound('h1'));
    await other.sm.handleReceipt(R({ cid: CID, providerPub: 'h1', requesterPub: 'mallory' }));
    expect(other.sm.holderCounts(CID).ever).toBe(0);
  });
});

/**
 * The publisher deletes its staging copy only at RELEASE_AT distinct failure
 * domains it assigned and has itself just seen serve the bytes (DECISIONS.md
 * D6). At 2 claimed holders, an attacker who fetched the bytes and vouched for
 * two domains of her own made it delete its only copy (research C, H3c).
 */
describe('StorageManager — the publisher keeps its copy until RELEASE_AT proven domains (D6)', () => {
  const CID = 'own-cid';

  /** Holders h0…h(n-1); `human` gives each its failure domain (default: its own). */
  function publisher(n: number, human: (i: number) => string = i => `human-${i}`) {
    const known: Record<string, { smokeAddr?: string; human?: string }> = {};
    const holders = Array.from({ length: n }, (_, i) => `h${i}`);
    holders.forEach((h, i) => { known[h] = { smokeAddr: `addr-${h}`, human: human(i) }; });
    const m = manager(known);
    const internals = m.sm as unknown as {
      trackedCids: Map<string, TrackedCid>;
      releasePublisherCopy(cid: string): Promise<void>;
    };
    internals.trackedCids.set(CID, {
      ownerPub: ME, confirmedProviders: new Set(holders), additionalCids: [], lastDistributed: 0, assigned: new Set(holders),
    });
    return { ...m, release: () => internals.releasePublisherCopy(CID) };
  }

  it('keeps it at 4 proven domains — where MIN_REPLICAS (2) used to release', async () => {
    const p = publisher(RELEASE_AT - 1);
    await p.release();
    expect(p.store.deleteBlock).not.toHaveBeenCalled();
  });

  it('keeps it when 5 holders share one failure domain — one human\'s five devices are one copy', async () => {
    const p = publisher(RELEASE_AT, () => 'one-human');
    await p.release();
    expect(p.store.deleteBlock).not.toHaveBeenCalled();
    const four = publisher(RELEASE_AT, i => (i === 4 ? 'human-0' : `human-${i}`));   // 5 keys, 4 domains
    await four.release();
    expect(four.store.deleteBlock).not.toHaveBeenCalled();
  });

  it('keeps it when one of 5 domains serves the wrong bytes — custody is proven by hash, not by any answer', async () => {
    const p = publisher(RELEASE_AT);
    p.store.fetchBlockFromProvider.mockImplementation(async (addr: string) => new Uint8Array(addr === 'addr-h4' ? [9] : [1]));
    p.store.verifyBlockIntegrity.mockImplementation(async (_cid: string, bytes: Uint8Array) => bytes[0] === 1);
    await p.release();
    expect(p.store.deleteBlock).not.toHaveBeenCalled();
  });

  it('releases at 5 distinct domains that each proved they serve it', async () => {
    const p = publisher(RELEASE_AT);
    await p.release();
    expect(p.store.deleteBlock).toHaveBeenCalledWith(CID);
    expect(p.fetched).toHaveLength(RELEASE_AT);
  });
});

/**
 * `confirmedProviders` is persisted per own CID, so it needs a bound of its
 * own even though only assigned, proven holders enter it; and the repair loop's
 * lapsed-holder drop must not depend on the owner's key being loaded, or such
 * a CID is never pruned.
 */
describe('StorageManager — the confirmed-holder set of an own CID is bounded', () => {
  const CAP = 2 * MAX_REPLICA_TARGET;
  const CID = 'own-cid';

  function tracking(opts: {
    holders: string[];
    live: Set<string>;
    ownerPub?: string;
    providers?: Array<{ pub: string; deviceId?: string }>;
    /** Written straight into the set, past noteAssigned's cap: what the admission cap must hold against. */
    assigned?: string[];
  }) {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const providers = new Map((opts.providers ?? []).map(p => [p.pub, { capacityGB: 10, score: 1, ...p }]));
    const ledger = {
      storageProviders: providers,
      providerLedger: {
        get: (pub: string) => providers.get(pub),
        liveness: { record: () => {}, sweep: () => 0 },
      },
      isProviderLive: (pub: string) => opts.live.has(pub),
      getStorageProviders: () => [...providers.values()],
      getAccountChain: (pub: string) => [{ type: 'open', accountId: pub }],
      revokedBy: () => false,
      // The owner's chain is not held here: its coverage is unknown, so repair goes on (D2).
      storageStatus: () => null,
    };
    const saved: Array<{ cid: string; confirmedProviders: string[] }> = [];
    const net = { saveTrackedCid: (r: { cid: string; confirmedProviders: string[] }) => { saved.push(r); } };
    const store = {
      addPeerFallback: () => {}, isStarted: () => true,
      fetchBlockFromProvider: async () => new Uint8Array([1]), verifyBlockIntegrity: async () => true,
    };
    const sm = new StorageManager(ledger as never, net as never, store as never, new Map());
    const tracked: TrackedCid = {
      ownerPub: opts.ownerPub ?? 'owner-not-loaded-here', confirmedProviders: new Set(opts.holders),
      additionalCids: [], lastDistributed: 0, assigned: new Set(opts.assigned ?? []),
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

  it('a flood of proven holders stops at the cap and displaces no live holder', async () => {
    const liveHolders = ['h0', 'h1', 'h2', 'h3', 'h4'];
    const fresh = Array.from({ length: 5 * CAP }, (_, i) => `fresh-key-${i}`);
    const t = tracking({ holders: liveHolders, live: new Set(liveHolders), assigned: fresh });
    for (const k of fresh) await t.sm.handleReceipt(selfReceipt(k, `addr-${k}`));
    expect(t.sm.holderCounts(CID).ever).toBe(CAP);                     // filled, then capped
    for (const h of liveHolders) expect(t.tracked.confirmedProviders.has(h)).toBe(true);
    // What is persisted is the bounded set, not the flood.
    expect(t.saved.at(-1)!.confirmedProviders.length).toBeLessThanOrEqual(CAP);
  });

  it('holder addresses are kept only for holders the set admitted', async () => {
    const t = tracking({ holders: [], live: new Set(), assigned: Array.from({ length: 5 * CAP }, (_, i) => `fresh-key-${i}`) });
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

describe('presence is asked of the relays, never gossiped (D8)', () => {
  async function signedBeacon(smokeAddr: string, ts = Date.now()) {
    const keys = await appKeyPair();
    const pub = engineAccountId(keys.priv);
    const beacon = { pub, smokeAddr, ts };
    return { pub, keys, env: { beacon, signature: signStorageMsg(presencePayload(beacon), keys) } as SignedPresence };
  }

  it('a fresh node that heard no gossip learns a discovered provider\'s address from the relays — and it becomes a fetch fallback', async () => {
    const p = await signedBeacon('addr-from-relay');
    const { sm, providers, addPeerFallback } = manager({ [p.pub]: {} });   // discovered: chain record, no address
    const asked: string[][] = [];
    sm.setPresenceTransport({ post: async () => {}, fetch: async (pubs) => { asked.push([...pubs]); return [p.env]; } });
    expect(await sm.refreshPresence()).toBe(1);
    expect(asked).toEqual([[p.pub]]);                                       // only who this node knows of
    expect(providers.get(p.pub)!.smokeAddr).toBe('addr-from-relay');
    expect(addPeerFallback).toHaveBeenCalledWith('addr-from-relay');
  });

  it('a relay cannot forge one: a beacon not signed by the account it names moves nothing', async () => {
    const p = await signedBeacon('addr-real');
    const mallory = await appKeyPair();
    const forged = { beacon: { ...p.env.beacon, smokeAddr: 'attacker' }, signature: signStorageMsg(presencePayload({ ...p.env.beacon, smokeAddr: 'attacker' }), mallory) };
    const { sm, providers, addPeerFallback } = manager({ [p.pub]: {} });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sm.setPresenceTransport({ post: async () => {}, fetch: async () => [forged] });
    await sm.refreshPresence();
    expect(providers.get(p.pub)!.smokeAddr).toBeUndefined();
    expect(addPeerFallback).not.toHaveBeenCalledWith('attacker');
  });

  it('a reader asks for a file\'s uploader too — not a provider, still reachable for its own copy', async () => {
    const u = await signedBeacon('addr-uploader');
    const { sm, addPeerFallback } = manager({});
    sm.setPresenceTransport({ post: async () => {}, fetch: async (pubs) => (pubs.includes(u.pub) ? [u.env] : []) });
    await sm.refreshPresence([u.pub]);
    expect(addPeerFallback).toHaveBeenCalledWith('addr-uploader');
  });

  it('a provider announces itself by posting a signed beacon to the relays — the topic carries none', async () => {
    const keys = await appKeyPair();
    const pub = engineAccountId(keys.priv);
    const providers = new Map([[pub, { pub, capacityGB: 1 }]]);
    const posted: SignedPresence[] = [];
    const sm = new StorageManager({
      storageProviders: providers,
      providerLedger: { get: (p: string) => providers.get(p), allProviders: () => [...providers.values()] },
    } as never, { running: true } as never, {
      isStarted: () => true, storageUsedBytes: async () => 7, getSmokeHostname: async () => 'addr-me',
      notes: { list: async () => [], read: async () => undefined, write: async () => {}, drop: async () => {} },
    } as never, new Map([[pub, keys]]));
    sm.setPresenceTransport({ post: async (env) => { posted.push(env as SignedPresence); }, fetch: async () => [] });
    await sm.broadcastStorageStats(pub, keys);
    expect(posted).toHaveLength(1);
    expect(posted[0].beacon).toMatchObject({ pub, smokeAddr: 'addr-me', storedBytes: 7 });
    expect(verifyStorageMsg(posted[0].signature, presencePayload(posted[0].beacon), pub)).toBe(true);
  });

  it('nothing to ask about → no request at all', async () => {
    const { sm } = manager({});
    const fetch = vi.fn(async () => []);
    sm.setPresenceTransport({ post: async () => {}, fetch });
    expect(await sm.refreshPresence()).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('StorageManager — what a server\'s space keeper reports', () => {
  it('start() listens for losses on the store', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const net = { running: true, isRunning: () => true, on: () => {}, saveTrackedCid: () => {}, loadTrackedCids: async () => [], loadFileIndex: async () => [] };
    const store: Record<string, unknown> = {
      setProviderClassifier() {}, setBlockPushHandler() {}, addPeerFallback() {}, isStarted: () => true,
      getSmokeHostname: async () => 'me-addr', listCached: async () => [], deleteBlock: vi.fn(async () => {}), dropLost: vi.fn(async () => {}),
    };
    const sm = new StorageManager(testLedger(), net as never, store as never, new Map());
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
    try {
      await sm.start();
      (store.onCustodyLost as (f: string[]) => void)(['root']);
      await vi.waitFor(() => expect(store.dropLost).toHaveBeenCalledWith('root'));
      expect(store.deleteBlock).not.toHaveBeenCalled();
      sm.stop();
    } finally { vi.useRealTimers(); }
  });

  it('a file whose custody was lost is handed to the store as lost, never deleted whole, and presence moves', async () => {
    const { sm, store } = manager({});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const updated = vi.fn();
    sm.on('storage:providers-updated', updated);
    const inner = sm as unknown as { signals: { forget(c: string): void }; broadcastStorageStatsForLocalProviders(): Promise<void> };
    const forget = vi.spyOn(inner.signals, 'forget');
    const broadcast = vi.spyOn(inner, 'broadcastStorageStatsForLocalProviders').mockResolvedValue();
    await (sm as unknown as { dropLostCustody(f: string[]): Promise<void> }).dropLostCustody(['root-a', 'root-b']);
    expect([store.dropLost.mock.calls, store.deleteBlock.mock.calls]).toEqual([[['root-a'], ['root-b']], []]);
    // Its demand and read signals go with it, and the new holdings are posted.
    expect(forget.mock.calls).toEqual([['root-a'], ['root-b']]);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(updated).toHaveBeenCalledTimes(1);
  });

  it('a lease that lapsed while away is told to the store, which keeps its blocks as spares; one that did not is not', async () => {
    for (const [awayMs, told] of [[MAX_OFFLINE_MS + 60_000, 1], [60_000, 0]] as const) {
      const { sm, store } = manager({ [ME]: { deviceId: 'this-device' } });
      const noteLapsed = vi.fn(async () => {});
      Object.assign(store, { noteLapsed, listCached: async () => ['held'] });
      (sm as unknown as { ledger: { providerLedger: Record<string, unknown> } }).ledger.providerLedger.leaseClock = () => Date.now() - awayMs;
      await sm.reclaimLapsedLeases();
      expect(noteLapsed).toHaveBeenCalledTimes(told);
      expect(store.deleteBlock).not.toHaveBeenCalled();
    }
  });
});
