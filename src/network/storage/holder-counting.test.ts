import { describe, it, expect, vi, afterEach } from 'vitest';

const wire = vi.hoisted(() => ({ deviceKey: undefined as { pub: string; priv: string } | undefined, verified: 0 }));
vi.mock('../node/device', () => ({
  getDeviceId: () => 'this-device', getRegionHint: () => undefined, deviceGroupKey: () => wire.deviceKey,
}));
vi.mock('../../engine/core/keys', async (original) => {
  const keys = await original<typeof import('../../engine/core/keys')>();
  return { ...keys, verify: (...a: Parameters<typeof keys.verify>) => { wire.verified++; return keys.verify(...a); } };
});

import { StorageManager } from '../storage-manager';
import { runSpotChecks } from './spot-checks';
import { fetchProviderGenesis } from '../account-resolver';
import { generateKeyPair as appKeyPair } from '../../core/crypto';
import { engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { testLedger } from '../../ledger/test-ledger';
import { generateKeyPair, sign, type KeyPair } from '../../engine/core/keys';
import { deriveCommitment } from '../../engine/core/identity';
import { attestAt, TEST_ATTESTERS } from '../../engine/core/test-identity';
import { createBlock, createOpenBlock, type Block } from '../../engine/core/block';
import { blockToBase64 } from '../../engine/core/block-codec';
import { AccountAccumulator } from '../../engine/core/accumulator';
import { createSubOpenBlock } from '../../engine/core/sub-accounts';
import { cosignSubCut, subCutToHex } from '../../engine/core/sub-cut';
import { MAX_REPLICA_TARGET, REDUNDANCY_TARGET, RELEASE_AT } from '../../engine/content/custody';
import { MIN_JOINT_FAILURES, observationBucketMs } from '../../engine/content/failure-domain';
import { presencePayload, PRESENCE_MAX_SKEW_MS, type SignedPresence } from '../../engine/content/presence';
import { backingsPayload, signBacking, MAX_BACKINGS } from '../../engine/content/holder-proof';
import { MAX_GROUPS_PER_HOLDER, type HolderProof } from './holder-proofs';
import { MAX_OFFLINE_MS } from '../../engine/content/provider-ledger';
import type { TrackedCid } from './types';

/**
 * Who counts as a copy when the holders are known from a relay page only —
 * nearly all of them, in a large network (D33.2, D33.4). The real
 * StorageManager and EngineLedger; only the wire is faked.
 */

const retries: Array<() => void> = [];
afterEach(() => {
  for (const cancel of retries.splice(0)) cancel();          // a proof schedules a repair 2 s on, past the end of the test
  vi.useRealTimers(); vi.restoreAllMocks(); wire.deviceKey = undefined;
});

const CID = 'own-cid';
const NET = 'testnet';
interface Acct { keys: KeyPair; pub: string; genesis: Block }

function human(keys: KeyPair = generateKeyPair()): Acct {
  const now = Date.now();
  const c = deriveCommitment(`nid-${keys.pub}`, keys.pub);
  const genesis = createOpenBlock(
    { accountId: keys.pub, identityCommitment: c, attestations: attestAt(keys.pub, c, now), timestamp: now }, keys.priv, new AccountAccumulator());
  return { keys, pub: keys.pub, genesis };
}
function device(main: { keys: KeyPair }, label: string): Acct {
  const keys = generateKeyPair();
  return { keys, pub: keys.pub, genesis: createSubOpenBlock({ network: NET, child: keys, parent: main.keys, label, timestamp: Date.now() }, new AccountAccumulator()) };
}
const humans = (n: number) => Array.from({ length: n }, () => human());
const text = (a: Acct) => blockToBase64(a.genesis);

/** What a relay answers to `/providers?pub=…`, given the accounts it has archived — or admits to. */
function relayShowing(accounts: readonly Acct[]) {
  const by = new Map(accounts.map(a => [a.pub, a]));
  return (pubs: readonly string[]) => {
    const out = new Set<string>();
    for (const p of pubs) for (let id: string | undefined = p; id && by.has(id); id = by.get(id)!.genesis.parent) out.add(text(by.get(id)!));
    return [...out];
  };
}

/** One relay, answering with these blocks. */
const showing = (o: { sm: StorageManager }, answer: (pubs: readonly string[]) => string[]) => o.sm.setGenesisTransport(async pubs => [answer(pubs)]);

function beacon(a: Acct, groups: readonly KeyPair[] = [], ts = Date.now()): SignedPresence {
  const b = { pub: a.pub, smokeAddr: `addr-${a.pub}`, ts };
  const env: SignedPresence = { beacon: b, signature: sign(presencePayload(b), a.keys.priv) };
  if (groups.length === 0) return env;
  const backings = groups.map(g => signBacking(g, NET, a.pub));
  return { ...env, backings, backingsSignature: sign(backingsPayload(NET, b, backings), a.keys.priv) };
}

const keysOf = (n: number) => Array.from({ length: n }, () => generateKeyPair());

function owner(opts: { providers: Array<Acct & { deviceId?: string }>; holders?: Acct[]; shown?: readonly Acct[]; persisted?: Record<string, unknown>[] }) {
  for (const m of ['log', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  const me = human();
  const ledger = testLedger();
  const discover = (list = opts.providers) => ledger.setDiscoveredProviders(list.map(p => ({
    pub: p.pub, deviceId: p.deviceId ?? `dev-${p.pub}`, registeredAt: Date.now(), capacityGB: 10, lastActualStoredBytes: 0,
    smokeAddr: `addr-${p.pub}`, avgLatencyMs: 0, spotCheckPassRate: 1, score: 1, discovered: true,
  })));
  discover();
  const fetched: string[] = [];
  const deleted: string[] = [];
  const asked: string[][] = [];
  const disk = { shown: opts.shown ?? opts.providers, saved: new Map<string, Record<string, unknown>>() };
  const store = {
    isStarted: () => true, addPeerFallback: () => {}, getSmokeHostname: async () => 'addr-me', storageUsedBytes: async () => 0,
    notes: { list: async () => [], read: async () => undefined, write: async () => {}, drop: async () => {} },
    fetchBlockFromProvider: async (addr: string) => { fetched.push(addr); return new Uint8Array([1]); },
    verifyBlockIntegrity: async () => true, deleteBlock: async (c: string) => { deleted.push(c); },
    sendStorageMessage: async () => true, getBlock: async () => null, pushBlock: async () => {}, listCached: async () => [],
    setProviderClassifier() {}, setBlockPushHandler() {},
  };
  const net = {
    running: true, isRunning: () => true, on: () => {}, loadFileIndex: async () => [],
    saveTrackedCid: (r: Record<string, unknown>) => { disk.saved.set(r.cid as string, structuredClone(r)); },
    loadTrackedCids: async () => opts.persisted ?? [],
  };
  // KeyPair shapes differ only in what the storage signer derives; these tests sign nothing as the owner but receipts.
  const appKeys = { pub: me.keys.pub, priv: me.keys.priv } as never;
  const sm = new StorageManager(ledger, net as never, store as never, new Map([[me.pub, appKeys]]));
  sm.setGenesisTransport(async (pubs) => { asked.push([...pubs]); return [relayShowing(disk.shown)(pubs)]; });
  const inner = sm as unknown as {
    trackedCids: Map<string, TrackedCid>; lastPresenceAsk: number; lastGenesisAsk: number;
    presence: { accept(raw: unknown): boolean; freshestBeacon(pub: string): { ts: number } | undefined };
    domains: { record(pub: string, ok: boolean, now: number): void; invalidate(): void };
    spotCheckDeps: Parameters<typeof runSpotChecks>[0];
    retryUnconfirmedDistributions(): Promise<void>; releasePublisherCopy(cid: string): Promise<void>;
    reachableRetry: ReturnType<typeof setTimeout> | null; sweepObservations(now: number): void; saveTracked(cid: string, t: TrackedCid): void;
    proofs: { size(): number; groupsOf(pub: string): Iterable<string>; proofOf(pub: string): HolderProof | undefined; restore(pub: string, proof: HolderProof): void };
    targetFor(cid: string, holders: Iterable<string>, now: number): number;
    calibration: { capacityFor(pub: string): number }; signals: { concurrentReads(cid: string): number };
  };
  const tracked: TrackedCid = {
    ownerPub: me.pub, confirmedProviders: new Set((opts.holders ?? opts.providers).map(p => p.pub)),
    additionalCids: [], lastDistributed: 0, assigned: new Set(),
  };
  if (!opts.persisted) inner.trackedCids.set(CID, tracked);
  retries.push(() => { if (inner.reachableRetry) clearTimeout(inner.reachableRetry); });
  const sent: string[][] = [];
  vi.spyOn(sm as unknown as { buildCacheRequest(...a: unknown[]): Promise<unknown> }, 'buildCacheRequest')
    .mockImplementation(async (...a) => { const t = (a[4] as { pub: string }[]).map(p => p.pub); sent.push(t); return { timestamp: Date.now(), targetProviders: t }; });
  const live = () => sm.holderCounts(CID).live;
  const repair = async () => { inner.lastPresenceAsk = 0; tracked.lastDistributed = 0; await inner.retryUnconfirmedDistributions(); };
  return { sm, ledger, inner, store, tracked, live, repair, fetched, deleted, asked, sent, disk, discover, me };
}

describe('holders known from a relay page only', () => {
  it('16 devices of one human are 1 copy', async () => {
    const luci = human();
    const devices = Array.from({ length: 16 }, (_, i) => device(luci, `d${i}`));
    const o = owner({ providers: devices, shown: [...devices, luci] });
    await o.sm.showHumans();
    expect(o.live()).toBe(1);
  });

  it('the main key counts with its devices', async () => {
    const luci = human();
    const o = owner({ providers: [luci, device(luci, 'a'), device(luci, 'b'), human()] });
    await o.sm.showHumans();
    expect(o.live()).toBe(2);
  });

  it('holders that keep failing together are one copy', async () => {
    const hs = humans(3);
    const o = owner({ providers: hs });
    await o.sm.showHumans();
    expect(o.live()).toBe(3);
    const now = Date.now();
    for (let i = 0; i < 2 * MIN_JOINT_FAILURES; i++) for (const h of hs) o.inner.domains.record(h.pub, i % 2 === 0, now - i * observationBucketMs());
    o.inner.domains.invalidate();
    expect(o.live()).toBe(1);
  });

  it('a confirmed holder is spot-checked, and its lease renewed', async () => {
    const [h] = humans(1);
    const o = owner({ providers: [h!] });
    await o.sm.showHumans();
    vi.spyOn(o.sm, 'handleReceipt').mockResolvedValue();
    const seen = vi.spyOn(o.ledger.providerLedger.liveness, 'record');
    await runSpotChecks({ ...o.inner.spotCheckDeps, handleReceipt: async () => {}, isShort: () => false });
    expect(o.fetched).toEqual([`addr-${h!.pub}`]);
    expect(seen).toHaveBeenCalledWith(h!.pub, true);
  });
});

describe('a provider whose human is not shown (D33.2)', () => {
  it('is not counted, and counts as soon as it is shown', async () => {
    const hs = humans(3);
    const o = owner({ providers: hs, shown: [] });
    await o.sm.showHumans();
    expect(o.live()).toBe(0);
    expect(o.sm.holderCounts(CID).ever).toBe(3);                 // still a holder, still served from
    o.disk.shown = hs;
    await o.sm.showHumans();
    expect(o.live()).toBe(3);
  });

  it('a device whose main is no attested human is not shown — a delegation is one free signature', async () => {
    const nobody = { keys: generateKeyPair() };
    const devices = [device(nobody, 'a'), device(nobody, 'b')];
    const o = owner({ providers: devices });
    await o.sm.showHumans();
    expect(o.live()).toBe(0);
  });

  it('forged, foreign and tampered genesis blocks show nobody', async () => {
    const [h, other] = humans(2);
    const luci = human();
    const elsewhere = generateKeyPair();
    const foreign: Acct = { keys: elsewhere, pub: elsewhere.pub, genesis: createSubOpenBlock({ network: 'mainnet', child: elsewhere, parent: luci.keys, label: 'x', timestamp: 1 }, new AccountAccumulator()) };
    const o = owner({ providers: [h!, foreign] });
    showing(o, () => [text(other!), text(foreign), text(luci), blockToBase64({ ...h!.genesis, timestamp: 5 }), 'junk', '']);
    await o.sm.showHumans();
    expect(o.live()).toBe(0);
  });

  it('a relay that hides or falsifies a genesis is worked around by another', async () => {
    const hs = humans(2);
    const o = owner({ providers: hs });
    const page = relayShowing(hs);
    const answer = (url: string): unknown => {
      const pubs = new URL(url).searchParams.getAll('pub');
      if (url.startsWith('http://hides')) return { blocks: [], genesis: [] };
      if (url.startsWith('http://old')) return { blocks: ['a page of providers, as an old relay answers'] };
      if (url.startsWith('http://lies')) return { blocks: [], genesis: [blockToBase64({ ...hs[0]!.genesis, timestamp: 7 })] };
      return { blocks: [], genesis: page(pubs) };
    };
    const fetchFn = (async (url: string) => {
      if (url.startsWith('http://down')) throw new Error('down');
      return { ok: true, json: async () => answer(url) };
    }) as unknown as typeof fetch;
    const ask = (bases: string[]) => o.sm.setGenesisTransport(pubs => fetchProviderGenesis(bases, NET, pubs, fetchFn));
    ask(['http://hides', 'http://old', 'http://lies', 'http://down']);
    await o.sm.showHumans();
    expect(o.live()).toBe(0);
    ask(['http://hides', 'http://old', 'http://lies', 'http://down', 'http://honest']);
    await o.sm.showHumans();
    expect(o.live()).toBe(2);
  });

  it('is asked about once: what is shown is remembered, and only for as long as the provider is', async () => {
    const hs = humans(2);
    const o = owner({ providers: hs });
    await o.sm.showHumans();
    await o.sm.showHumans();
    expect(o.asked).toHaveLength(1);
    const proofs = o.inner.proofs;
    o.inner.presence.accept(beacon(hs[0]!, [generateKeyPair()]));
    expect(proofs.size()).toBe(2);
    expect([...proofs.groupsOf(hs[0]!.pub)]).toHaveLength(1);
    o.inner.trackedCids.clear();
    o.ledger.setDiscoveredProviders(hs.map(h => ({ pub: h.pub, deviceId: '', registeredAt: 0, capacityGB: 0, lastActualStoredBytes: 0, avgLatencyMs: 0, spotCheckPassRate: 1, score: 1 })));
    o.ledger.providerLedger.clear();
    o.inner.sweepObservations(Date.now());
    expect(proofs.size()).toBe(0);
  });

  it('an open nobody attested, or attested for another person, shows nobody', async () => {
    const h = human();
    const free = (attestations: Block['attestations'] & object): Acct => {
      const keys = generateKeyPair();
      const now = Date.now();
      const genesis = createOpenBlock(
        { accountId: keys.pub, identityCommitment: h.genesis.identityCommitment!, attestations, timestamp: now }, keys.priv, new AccountAccumulator());
      return { keys, pub: keys.pub, genesis };
    };
    const fakes = [free([]), free(h.genesis.attestations!), ...Array.from({ length: 6 }, () => free([]))];
    // A device under a main nobody attested is worth no more.
    const o = owner({ providers: [...fakes, device(fakes[0]!, 'x')], shown: [...fakes, device(fakes[0]!, 'x')] });
    await o.sm.showHumans();
    expect(o.live()).toBe(0);
    expect(o.sm.selectProviders(10)).toEqual([]);
  });

  it('a genesis its own account did not sign shows nobody: no main can take a stranger as its device', async () => {
    const mallory = human();
    const [victim, victim2, intact] = humans(3);
    // The main's delegation is genuine; the block is signed by Mallory, not by the key it is about.
    const stolen = (v: Acct) => {
      const { hash, signature, accumulatorRoot, ...content } = createSubOpenBlock({ network: NET, child: v.keys, parent: mallory.keys, label: 'x', timestamp: 1 }, new AccountAccumulator());
      void hash; void signature; void accumulatorRoot;
      return blockToBase64(createBlock(content, mallory.keys.priv, new AccountAccumulator()));
    };
    const o = owner({ providers: [victim!, victim2!, intact!] });
    showing(o, () => [stolen(victim!), stolen(victim2!), text(mallory), blockToBase64({ ...intact!.genesis, signature: victim!.genesis.signature })]);
    await o.sm.showHumans();
    expect(o.live()).toBe(0);
  });

  it('a relay that sends many false blocks per account cannot crowd out the genuine one', async () => {
    const hs = humans(6);
    const by = new Map(hs.map(h => [h.pub, h]));
    // Keys nobody will ever show keep every ask full, so what one ask misses the next does too.
    const free = Array.from({ length: 60 }, () => { const keys = generateKeyPair(); return { keys, pub: keys.pub, genesis: hs[0]!.genesis }; });
    const o = owner({ providers: [...hs, ...free], holders: hs });
    const page = relayShowing(hs);
    const fetchFn = (async (url: string) => {
      const pubs = new URL(url).searchParams.getAll('pub');
      const lies = pubs.flatMap(p => by.has(p) ? Array.from({ length: 9 }, (_, i) => blockToBase64({ ...by.get(p)!.genesis, signature: sign(`lie ${i}`, by.get(p)!.keys.priv) })) : []);
      return { ok: true, json: async () => ({ genesis: url.startsWith('http://lies') ? lies : page(pubs) }) };
    }) as unknown as typeof fetch;
    o.sm.setGenesisTransport(pubs => fetchProviderGenesis(['http://lies', 'http://honest'], NET, pubs, fetchFn));
    const from = wire.verified;
    await o.sm.showHumans();
    expect(o.live()).toBe(6);
    expect(wire.verified - from).toBeLessThanOrEqual(6 * 5);     // one false block, the genuine one, its attestations
  });

  it('one relay may answer with two blocks per account asked, no more', async () => {
    const fetchFn = (async () => ({ ok: true, json: async () => ({ genesis: Array.from({ length: 500 }, (_, i) => `t${i}`) }) })) as unknown as typeof fetch;
    expect((await fetchProviderGenesis(['http://a', 'http://b'], NET, ['x', 'y', 'x'], fetchFn)).flat()).toHaveLength(2 * 2 * 2);
  });

  it('holders are asked about first, and nobody waits for ever behind those no relay shows', async () => {
    const free = Array.from({ length: 120 }, () => { const keys = generateKeyPair(); return { keys, pub: keys.pub, genesis: undefined as never }; });
    const holders = free.slice(-3);
    const o = owner({ providers: free, holders, shown: [] });
    for (let i = 0; i < 40; i++) await o.sm.showHumans();
    for (const ask of o.asked) expect(holders.every(h => ask.includes(h.pub))).toBe(true);
    expect(new Set(o.asked.flat()).size).toBe(120);
  });
});

describe('a human shown after the holders were first counted', () => {
  const setup = () => {
    const luci = human(), other = human();
    const devices = Array.from({ length: 12 }, (_, i) => device(luci, `d${i}`));
    return { luci, other, devices };
  };

  it('by a relay: its devices become one copy at once', async () => {
    const { luci, other, devices } = setup();
    const o = owner({ providers: [...devices, other], shown: [other] });
    await o.sm.showHumans();
    expect(o.live()).toBe(1);
    o.disk.shown = [other, luci, ...devices];
    await o.sm.showHumans();
    expect(o.live()).toBe(2);
  });

  it('by its chain reaching this ledger: one copy at once, and the own copy stays', async () => {
    const { luci, other, devices } = setup();
    const o = owner({ providers: [...devices, other], holders: devices, shown: [other] });
    for (const d of devices) expect(o.ledger.addBlock(d.genesis).success).toBe(true);
    await o.sm.showHumans();
    o.sm.selectProviders(10);
    expect(o.live()).toBe(0);
    expect(o.ledger.addBlock(luci.genesis).success).toBe(true);
    expect(o.live()).toBe(1);
    expect(o.sm.selectProviders(10)).toHaveLength(2);
    await o.inner.releasePublisherCopy(CID);
    expect(o.deleted).toEqual([]);
  });
});

describe('only proven hints merge (§5.2)', () => {
  it('16 devices of one human copying 16 honest device ids leave the 16 honest domains alone', async () => {
    const honest = humans(16);
    const mallory = human();
    const copies = honest.map((h, i) => ({ ...device(mallory, `d${i}`), deviceId: `dev-${h.pub}` }));
    const o = owner({ providers: [...copies, ...honest], holders: [...honest, ...copies], shown: [...honest, ...copies, mallory] });
    await o.sm.showHumans();
    expect(o.live()).toBe(17);                                   // 16 honest + one human's 16 devices
  });

  it('two accounts on one device, which signed both keys, count once — for a lease after one stops naming it', async () => {
    const [a, b, c] = humans(3);
    const o = owner({ providers: [a!, b!, c!] });
    await o.sm.showHumans();
    const box = generateKeyPair();
    o.inner.presence.accept(beacon(a!, [box]));
    expect(o.live()).toBe(3);                                    // a group of one
    o.inner.presence.accept(beacon(b!, [box]));
    expect(o.live()).toBe(2);
    o.inner.presence.accept(beacon(a!, [], Date.now() + 1_000));
    o.inner.presence.accept(beacon(b!, [generateKeyPair()], Date.now() + 1_000));
    o.inner.sweepObservations(Date.now());
    o.inner.domains.invalidate();
    expect(o.live()).toBe(2);
  });

  describe('a group lapses once its holder has stopped naming it for a lease (S68)', () => {
    const LEASE = MAX_OFFLINE_MS;
    /** Holders in one group; `at` says a beacon each, signed `ms` after the start, naming `groups`. */
    async function grouped(n: number, seen = 1) {
      vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
      const hs = humans(n);
      const o = owner({ providers: hs });
      await o.sm.showHumans();
      const start = Date.now();
      const say = (ms: number, groups: (i: number) => KeyPair[]) => {
        vi.setSystemTime(start + ms);
        hs.forEach((h, i) => o.inner.presence.accept(beacon(h, groups(i))));
        for (const h of hs) o.ledger.providerLedger.liveness.record(h.pub, true, start + ms);
      };
      const live = () => { o.inner.domains.invalidate(); return o.live(); };
      const box = generateKeyPair();
      for (let i = 0; i < seen; i++) say(i * LEASE / 4, () => [box]);
      return { hs, o, say, live, box };
    }

    it('a leaked key joins its victims no longer than a lease after they replaced it, whatever the thief goes on signing', async () => {
      const { say, live, box } = await grouped(6);
      expect(live()).toBe(1);
      const own = keysOf(6);
      const next = (i: number) => i === 5 ? [box] : [own[i]!];       // number 5 is the thief
      say(LEASE - 1, next);
      expect(live()).toBe(1);
      say(LEASE + 1, next);
      expect(live()).toBe(6);
    });

    it('two accounts that go on naming their device stay one copy, for ever', async () => {
      const { live, say, box } = await grouped(2, 12);               // three leases
      expect(live()).toBe(1);
      for (let i = 0; i < 6; i++) { say(4 * LEASE + i * LEASE * 0.49, () => [box]); expect(live()).toBe(1); }
    });

    it('a device that renews its key keeps its accounts together, though they change over one after the other', async () => {
      const { say, live, box } = await grouped(2);
      let old = box;
      for (let day = 1; day <= 12; day++) {
        const key = generateKeyPair();
        say(day * 2 * LEASE - LEASE / 8, () => [old]);
        say(day * 2 * LEASE, i => i === 0 ? [key] : [old]);
        expect(live()).toBe(1);
        say(day * 2 * LEASE + LEASE / 24, () => [key]);
        expect(live()).toBe(1);
        old = key;
      }
    });

    it('silence splits nobody: neither the holders\' nor the owner\'s', async () => {
      const { hs, o, live, say, box } = await grouped(2);
      vi.setSystemTime(Date.now() + 5 * LEASE);
      o.inner.sweepObservations(Date.now());
      for (const h of hs) o.ledger.providerLedger.liveness.record(h.pub, true, Date.now());
      expect(live()).toBe(1);
      say(6 * LEASE, () => [box]);
      expect(live()).toBe(1);
    });

    it('is joined again, at once, when it is named again', async () => {
      const { say, o, box, live } = await grouped(2);
      say(2 * LEASE, () => []);
      expect(live()).toBe(2);
      say(2 * LEASE + 1_000, () => [box]);
      expect(o.live()).toBe(1);                                      // without waiting for the cached domains to expire
    });

    it('lapses at once when a beacon shows it, without waiting for the cached domains to expire', async () => {
      const { say, o, live } = await grouped(2);
      const own = keysOf(2);
      say(LEASE, i => [own[i]!]);
      expect(live()).toBe(1);
      say(LEASE + 1, i => [own[i]!]);                                // names nothing new
      expect(o.live()).toBe(2);
    });

    it('an account that goes quiet stays one copy with its device for the rest of its own lease, over a key renewal', async () => {
      const { hs, o, live, box } = await grouped(2);
      const [a, b] = hs;
      const start = Date.now();
      const next = generateKeyPair();
      const post = LEASE / 24, quietFrom = LEASE * 0.45, renewed = LEASE / 2;
      for (let ms = post; ms < quietFrom + LEASE; ms += post) {
        vi.setSystemTime(start + ms);
        o.inner.presence.accept(beacon(a!, [ms < renewed ? box : next]));
        o.ledger.providerLedger.liveness.record(a!.pub, true, start + ms);
        if (ms < quietFrom) {
          o.inner.presence.accept(beacon(b!, [box]));
          o.ledger.providerLedger.liveness.record(b!.pub, true, start + ms);
        }
        expect(live(), `${ms / LEASE} leases in`).toBe(1);
      }
    });

    it('a lapsed group does not come back when the beacon that showed it has aged out', async () => {
      const { hs, o, say, live, box } = await grouped(2);
      say(LEASE + 1, i => i === 0 ? [] : [box]);
      expect(live()).toBe(2);
      vi.setSystemTime(Date.now() + 3 * LEASE);
      o.inner.sweepObservations(Date.now());
      expect(o.inner.presence.freshestBeacon(hs[0]!.pub)).toBeUndefined();
      for (const h of hs) o.ledger.providerLedger.liveness.record(h.pub, true, Date.now());
      expect(live()).toBe(2);
    });

    it('a replayed beacon never makes a group older than what is known', async () => {
      const { hs, o, box } = await grouped(1);
      const known = Date.now() + 1_000;
      const fresh = owner({ providers: hs });
      fresh.inner.proofs.restore(hs[0]!.pub, { groups: { [box.pub]: known } });
      fresh.inner.presence.accept(beacon(hs[0]!, [box], known - 1_000));
      expect(fresh.inner.proofs.proofOf(hs[0]!.pub)?.groups).toEqual({ [box.pub]: known });
      expect(o.live()).toBe(1);
    });

    it('the saved time follows the holder: a restart neither splits nor joins anyone for longer', async () => {
      const { hs, o, say, box } = await grouped(2);
      o.inner.saveTracked(CID, o.tracked);
      for (let i = 1; i <= 36; i++) { say(i * LEASE / 24, () => [box]); await Promise.resolve(); }
      const restarted = async () => {
        const two = owner({ providers: hs, persisted: [...o.disk.saved.values()] });
        await two.sm.start();
        const now = () => { two.inner.domains.invalidate(); return two.live(); };
        const hear = (groups: KeyPair[]) => {
          hs.forEach(h => { two.inner.presence.accept(beacon(h, groups)); two.ledger.providerLedger.liveness.record(h.pub, true, Date.now()); });
        };
        return { two, now, hear };
      };
      const stripped = await restarted();
      vi.setSystemTime(Date.now() + LEASE / 24);
      stripped.hear([]);
      expect(stripped.now()).toBe(1);
      vi.setSystemTime(Date.now() + LEASE);
      stripped.hear([]);
      expect(stripped.now()).toBe(2);
      stripped.two.sm.stop();
    });

    it('a saved proof without times is dropped, and takes no room', async () => {
      const [a] = humans(1);
      const o = owner({ providers: [a!] });
      o.inner.proofs.restore(a!.pub, { groups: ['x', 'y'] as never });
      expect(o.inner.proofs.groupsOf(a!.pub)).toEqual([]);
      expect(o.inner.proofs.size()).toBe(0);
    });

    it('a beacon that names its group costs its two signatures once, however many relays serve it', async () => {
      const { hs, o, box } = await grouped(1);
      const cost = (env: SignedPresence) => { const from = wire.verified; o.inner.presence.accept(env); return wire.verified - from; };
      const again = cost(beacon(hs[0]!, [box], Date.now()));          // already read
      const env = beacon(hs[0]!, [box], Date.now() + 1_000);
      expect(cost(env)).toBe(3);
      expect([cost(env), cost(env)]).toEqual([again, again]);
    });
  });

  it('nobody is put in a group without both keys: the group\'s for the provider, the provider\'s for the group', async () => {
    const [victim, victim2, mallory] = humans(3);
    const o = owner({ providers: [victim!, victim2!, mallory!] });
    await o.sm.showHumans();
    const evil = generateKeyPair();
    const honestBox = generateKeyPair();
    for (const v of [victim!, victim2!]) {
      // Mallory's group key signs the victims, but they never signed the group.
      const env = beacon(v);
      const backings = [signBacking(evil, NET, v.pub)];
      o.inner.presence.accept({ ...env, backings, backingsSignature: sign(backingsPayload(NET, env.beacon, backings), mallory!.keys.priv) });
      o.inner.presence.accept({ ...env, backings });
    }
    expect(o.live()).toBe(3);
    // Mallory names the honest group: with the victim's own signature replayed, and with none of its own.
    o.inner.presence.accept(beacon(victim!, [honestBox], Date.now() + 1_000));
    const env = beacon(mallory!, [], Date.now() + 1_000);
    for (const backing of [signBacking(honestBox, NET, victim!.pub), signBacking(honestBox, 'mainnet', mallory!.pub)]) {
      o.inner.presence.accept({ ...env, backings: [backing], backingsSignature: sign(backingsPayload(NET, env.beacon, [backing]), mallory!.keys.priv) });
    }
    expect(o.live()).toBe(3);
  });

  it('a group stripped by one relay is learned from another relay\'s copy of the same beacon', async () => {
    const [a, b] = humans(2);
    const o = owner({ providers: [a!, b!] });
    await o.sm.showHumans();
    const box = generateKeyPair();
    const full = [beacon(a!, [box]), beacon(b!, [box])];
    for (const e of full) o.inner.presence.accept({ beacon: e.beacon, signature: e.signature });
    expect(o.live()).toBe(2);
    for (const e of full) o.inner.presence.accept(e);
    expect(o.live()).toBe(1);
  });

  it('an envelope older than a lease proves no group: people who moved apart are not joined again by a replay', async () => {
    const [a, b] = humans(2);
    const o = owner({ providers: [a!, b!] });
    await o.sm.showHumans();
    const box = generateKeyPair();
    for (const ts of [Date.now() - MAX_OFFLINE_MS - 1_000, Date.now() + PRESENCE_MAX_SKEW_MS + 5_000]) {
      for (const x of [a!, b!]) o.inner.presence.accept(beacon(x, [box], ts));
    }
    expect(o.live()).toBe(2);
    for (const x of [a!, b!]) o.inner.presence.accept(beacon(x, [box], Date.now() - MAX_OFFLINE_MS / 2));
    expect(o.live()).toBe(1);
  });

  it('two accounts served from one device send its key\'s signature, one served elsewhere does not', async () => {
    const app = await Promise.all([appKeyPair(), appKeyPair(), appKeyPair()]);
    const [a, b, c] = app.map(k => human(engineKeysFromAppPrivate(k.priv)));
    const box = owner({ providers: [{ ...a!, deviceId: 'this-device' }, { ...b!, deviceId: 'this-device' }, c!] });
    // A device's own accounts are chains it holds.
    vi.spyOn(box.ledger, 'storageProviders', 'get').mockReturnValue(new Map(box.ledger.getStorageProviders().map(p => [p.pub, p])));
    wire.deviceKey = generateKeyPair();
    const posted: SignedPresence[] = [];
    box.sm.setPresenceTransport({ post: async (env: SignedPresence) => { posted.push(env); }, fetch: async () => [] } as never);
    for (const [i, x] of [a!, b!, c!].entries()) await box.sm.broadcastStorageStats(x.pub, app[i]!);
    expect(posted.map(e => e.backings?.map(k => k.group))).toEqual([[wire.deviceKey.pub], [wire.deviceKey.pub], undefined]);
    const reader = owner({ providers: [a!, b!, c!] });
    await reader.sm.showHumans();
    for (const e of posted) reader.inner.presence.accept(e);
    expect(reader.live()).toBe(2);
  });

  it('groups are kept for known holders only, a few per beacon and per holder', async () => {
    const [a, outsider] = humans(2);
    const o = owner({ providers: [a!] });
    const keys = (n: number) => Array.from({ length: n }, () => generateKeyPair());
    o.inner.presence.accept(beacon(outsider!, keys(1)));
    o.inner.presence.accept(beacon(a!, keys(MAX_BACKINGS + 1)));
    expect(o.inner.proofs.size()).toBe(0);
    for (let i = 0; i < 4; i++) o.inner.presence.accept(beacon(a!, keys(MAX_BACKINGS), Date.now() + i));
    expect([...o.inner.proofs.groupsOf(a!.pub)]).toHaveLength(MAX_GROUPS_PER_HOLDER);
  });

  it('group signatures that prove nothing are checked once per beacon, whoever serves it', async () => {
    const [a] = humans(1);
    const o = owner({ providers: [a!] });
    const cost = (env: SignedPresence) => { const from = wire.verified; o.inner.presence.accept(env); return wire.verified - from; };
    const plain = beacon(a!, [], Date.now() - 10);
    cost(plain);
    const again = cost(plain);
    const bad = beacon(a!);
    const backings = Array.from({ length: MAX_BACKINGS }, () => signBacking(generateKeyPair(), 'mainnet', a!.pub));
    const env = { ...bad, backings, backingsSignature: sign(backingsPayload(NET, bad.beacon, backings), a!.keys.priv) };
    // A relay's own forgery is not the provider's word: it must not stop the real one from being read.
    cost({ ...env, backingsSignature: plain.signature });
    expect(cost(env)).toBeGreaterThan(MAX_BACKINGS);
    expect(cost(env)).toBe(again);
    const box = generateKeyPair();
    o.inner.presence.accept(beacon(a!, [box], bad.beacon.ts + 1));
    expect([...o.inner.proofs.groupsOf(a!.pub)]).toEqual([box.pub]);
  });

  it('what is proven after the last save survives a restart too', async () => {
    const [a, b] = humans(2);
    const one = owner({ providers: [a!, b!], shown: [] });
    one.inner.saveTracked(CID, one.tracked);
    one.disk.shown = [a!, b!];
    await one.sm.showHumans();
    const box = generateKeyPair();
    for (const x of [a!, b!]) one.inner.presence.accept(beacon(x, [box]));
    await Promise.resolve();
    const c = human();
    const two = owner({ providers: [a!, b!, c], shown: [c], persisted: [...one.disk.saved.values()] });
    await two.sm.showHumans();
    two.sm.selectProviders(1);                                   // inferred before the saved proofs are read
    await two.sm.start();
    expect(two.sm.holderCounts(CID)).toEqual({ live: 1, ever: 2 });
    two.sm.stop();
  });

  it('what a holder proved survives the owner\'s restart', async () => {
    const [a, b] = humans(2);
    const one = owner({ providers: [a!, b!] });
    await one.sm.showHumans();
    const box = generateKeyPair();
    for (const x of [a!, b!]) one.inner.presence.accept(beacon(x, [box]));
    one.inner.saveTracked(CID, one.tracked);
    const two = owner({ providers: [a!, b!], shown: [], persisted: [...one.disk.saved.values()] });
    await two.sm.start();
    expect(two.sm.holderCounts(CID)).toEqual({ live: 1, ever: 2 });   // no relay shows anything now
    two.sm.stop();
  });
});

describe('what "not counted" does to repair', () => {
  it('unshown holders that serve the file do not make up for shown ones that do not', async () => {
    const shown = humans(RELEASE_AT), unshown = humans(4);
    const o = owner({ providers: [...shown, ...unshown], shown });
    await o.sm.showHumans();
    expect(o.live()).toBe(RELEASE_AT);
    const serve = o.store.fetchBlockFromProvider;
    o.store.fetchBlockFromProvider = async addr => { if (addr === `addr-${shown[0]!.pub}`) throw new Error('gone'); return serve(addr); };
    await o.inner.releasePublisherCopy(CID);
    expect(o.deleted).toEqual([]);
    o.store.fetchBlockFromProvider = serve;
    await o.inner.releasePublisherCopy(CID);
    expect(o.deleted).toEqual([CID]);
  });

  it('an unshown holder\'s capacity does not lower the number of copies', async () => {
    const [shown, unshown] = humans(2);
    const o = owner({ providers: [shown!, unshown!], shown: [shown!] });
    await o.sm.showHumans();
    vi.spyOn(o.inner.signals, 'concurrentReads').mockReturnValue(1_000);
    vi.spyOn(o.inner.calibration, 'capacityFor').mockImplementation(pub => pub === unshown!.pub ? 1_000_000 : 1);
    expect(o.inner.targetFor(CID, [shown!.pub, unshown!.pub], Date.now())).toBe(MAX_REPLICA_TARGET);
  });

  it('a new copy never goes to a human that holds one, and a human\'s spare devices block nobody else', async () => {
    const mallory = human();
    const honest = humans(5);
    const copies = honest.map((h, i) => ({ ...device(mallory, `d${i}`), deviceId: `dev-${h.pub}` }));
    const spare = device(mallory, 'spare');
    const o = owner({ providers: [...copies, spare, ...honest], shown: [...copies, spare, mallory, ...honest] });
    await o.sm.showHumans();
    const offered = o.sm.selectProviders(10, copies.map(c => c.pub)).map(p => p.pub);
    expect(offered).not.toContain(spare.pub);
    expect(offered.sort()).toEqual(honest.map(h => h.pub).sort());   // though each of the copies names one of theirs as its device (S66)
  });

  it('unshown holders and unshown candidates only: no copy is placed, none dropped, the own copy stays', async () => {
    const hs = humans(RELEASE_AT + 2);
    const o = owner({ providers: [...hs, ...humans(20)], holders: hs, shown: [] });
    for (let i = 0; i < 10; i++) await o.repair();
    expect(o.sent).toEqual([]);
    expect(o.tracked.confirmedProviders.size).toBe(hs.length);
    await o.inner.releasePublisherCopy(CID);
    expect(o.deleted).toEqual([]);
  });

  it('a genesis that comes late: repair replaced the unshown holders within the replica limit, and then stops', async () => {
    const late = humans(25);
    const spare = humans(40);
    const o = owner({ providers: [...late, ...spare], holders: late, shown: spare });
    const everSent = new Set<string>();
    for (let i = 0; i < 10; i++) {
      await o.repair();
      for (const p of o.sent.splice(0).flat()) { everSent.add(p); o.tracked.confirmedProviders.add(p); }   // each one confirms
      expect(o.tracked.confirmedProviders.size).toBeLessThanOrEqual(MAX_REPLICA_TARGET);
    }
    expect(everSent.size).toBe(REDUNDANCY_TARGET);
    expect(o.live()).toBe(REDUNDANCY_TARGET);
    o.disk.shown = [...late, ...spare];
    await o.repair();
    for (let i = 0; i < 5; i++) await o.repair();
    expect(o.sent).toEqual([]);
    expect(o.live()).toBeGreaterThanOrEqual(REDUNDANCY_TARGET);
  });

  it('one human\'s devices cannot fill the replica limit and so shut repair out', async () => {
    const mallory = human();
    const devices = Array.from({ length: MAX_REPLICA_TARGET }, (_, i) => device(mallory, `d${i}`));
    const honest = humans(12);
    const o = owner({ providers: [...devices, ...honest], holders: devices, shown: [...devices, mallory, ...honest] });
    await o.repair();
    expect(o.sent.flat()).toHaveLength(REDUNDANCY_TARGET - 1);
    for (const p of o.sent.flat()) { expect(honest.some(h => h.pub === p)).toBe(true); o.tracked.confirmedProviders.add(p); }
    expect(o.tracked.confirmedProviders.size).toBeLessThanOrEqual(MAX_REPLICA_TARGET);
    expect(o.live()).toBe(REDUNDANCY_TARGET);
  });

  it('a new file goes to one device per human, and never to one whose human is not shown', async () => {
    const mallory = human();
    const devices = Array.from({ length: 12 }, (_, i) => device(mallory, `d${i}`));
    const honest = humans(3);
    const o = owner({ providers: [...devices, ...honest, ...humans(2)], holders: [], shown: [...devices, mallory, ...honest] });
    await o.sm.showHumans();
    for (let i = 0; i < 10; i++) expect(o.sm.selectProviders(10)).toHaveLength(4);
  });

  it('a device that dropped this file lately is asked again only when the others do not suffice', async () => {
    const hs = humans(4), after = new Set([hs[0]!.pub, hs[1]!.pub]);
    const o = owner({ providers: hs, holders: [] });
    await o.sm.showHumans();
    for (let i = 0; i < 10; i++) {
      expect(o.sm.selectProviders(2, [], after).map(p => p.pub).sort()).toEqual([hs[2]!.pub, hs[3]!.pub].sort());
      const all = o.sm.selectProviders(10, [], after).map(p => p.pub);
      expect(new Set(all).size).toBe(4);
      expect(all.slice(0, 2).some(p => after.has(p))).toBe(false);
    }
  });

  it('the stand-ins the owner named come first, in its order, by the same rules as anyone', async () => {
    const hs = humans(8), [a, b, c, d] = hs, pub = (x: Acct | undefined) => x!.pub;
    const unshown = human(), twin = device(a!, 'twin');
    const o = owner({ providers: [...hs, unshown, twin], shown: [...hs, twin], holders: [d!] });
    await o.sm.showHumans();
    const first = [pub(unshown), pub(c), pub(d), pub(a), pub(twin), pub(b)];
    for (let i = 0; i < 10; i++) {
      expect(o.sm.selectProviders(2, [pub(d)], new Set(), first).map(p => p.pub)).toEqual([pub(c), pub(a)]);
      const all = o.sm.selectProviders(10, [pub(d)], new Set([pub(c)]), first).map(p => p.pub);
      expect(all.slice(0, 2)).toEqual([pub(a), pub(b)]);         // one that dropped the file is no first choice
      expect(all.at(-1)).toBe(pub(c));
      expect(new Set(all).size).toBe(7);
    }
    o.tracked.listed = { holders: [pub(d)], standIns: [pub(b), pub(c)], at: 1 };
    await o.repair();
    expect(o.sent[0]!.slice(0, 2)).toEqual([pub(b), pub(c)]);     // and that is what the repair of an owner back asks for
  });

  it('a stated device id decides nothing about others (S66)', async () => {
    const [a, b, c] = humans(3);
    const same = [{ ...a!, deviceId: 'box' }, { ...b!, deviceId: 'box' }, c!];
    const o = owner({ providers: same, holders: [a!] });
    await o.sm.showHumans();
    expect(o.sm.selectProviders(10)).toHaveLength(3);
    await o.repair();
    expect(o.sent.flat().sort()).toEqual([b!.pub, c!.pub].sort());
    for (const p of [b!, c!]) o.tracked.confirmedProviders.add(p.pub);
    expect(o.live()).toBe(3);
  });
});

describe('a revoked device (storage-node.md §3)', () => {
  /**
   * `main`'s signed `sub-revoke` of `dev`, as a relay serves it, with its referees' cut; its place in the main's
   * chain is not what a holder checks. `outcome: null` leaves the cut out.
   */
  const revokeText = (main: { keys: KeyPair; pub: string; genesis: Block }, dev: Acct, signer = main.keys,
    cut: { network?: string; referees?: readonly KeyPair[]; outcome?: null } = {}) => {
    const ts = Date.now();
    const statement = { ...cutStatement(main.pub, dev), network: cut.network ?? NET };
    const outcome = cut.outcome === null ? undefined
      : subCutToHex({ statement, cosigs: (cut.referees ?? TEST_ATTESTERS).map(a => cosignSubCut(statement, a, ts)) });
    return blockToBase64(createBlock({
      accountId: main.pub, index: 1, type: 'sub-revoke', previousHash: main.genesis.hash, shard: main.genesis.shard, timestamp: ts,
      balance: main.genesis.balance, recipient: dev.pub, sourceHash: dev.genesis.hash, cutIndex: 0, amount: 0n, ...(outcome ? { outcome } : {}),
    }, signer.priv, new AccountAccumulator()));
  };

  function setup() {
    const luci = human();
    const [dev, other] = [device(luci, 'rack1'), device(luci, 'rack2')];
    const hs = humans(2);
    const o = owner({ providers: [dev, ...hs], shown: [dev, other, luci, ...hs] });
    vi.spyOn(o.sm as unknown as { addrOf(pub: string): string }, 'addrOf').mockImplementation(pub => `addr-${pub}`);
    return { luci, dev, other, hs, o };
  }

  it('a cut shown by a relay: not counted, not selected, and asked about again once shown', async () => {
    const { luci, dev, hs, o } = setup();
    await o.sm.showHumans();
    expect(o.live()).toBe(3);
    // Shown already: the next ask names it again, or a later revoke would never be seen.
    showing(o, pubs => [...relayShowing([dev, luci, ...hs])(pubs), ...(pubs.includes(dev.pub) ? [revokeText(luci, dev)] : [])]);
    await o.sm.showHumans();
    expect(o.live()).toBe(2);
    for (let i = 0; i < 10; i++) expect(o.sm.selectProviders(10).map(p => p.pub)).not.toContain(dev.pub);
  });

  it('a revoke signed by anyone but the device\'s own main cuts nothing', async () => {
    const { luci, dev, other, hs, o } = setup();
    const mallory = human();
    const otherAcct = { keys: other.keys, pub: other.pub, genesis: other.genesis };
    // One relay each: a relay's first revoke of a device is the only one of its read.
    const page = relayShowing([dev, luci, ...hs]);
    o.sm.setGenesisTransport(async pubs => [revokeText(mallory, dev), revokeText(otherAcct, dev), revokeText(luci, dev, mallory.keys), 'junk']
      .map(r => [...page(pubs), r]));
    await o.sm.showHumans();
    await o.sm.showHumans();
    expect(o.live()).toBe(3);
  });

  it('a relay\'s revokes are read once per device asked about: a forgery first spends its turn, and an unasked device is not cut', async () => {
    const { luci, dev, other, hs, o } = setup();
    const page = relayShowing([dev, luci, ...hs]);
    const isCut = (pub: string) => (o.inner.proofs as unknown as { isCut(p: string): boolean }).isCut(pub);
    showing(o, pubs => [...page(pubs), text(other), revokeText(luci, other), revokeText(luci, dev, human().keys), revokeText(luci, dev)]);
    await o.sm.showHumans();
    await o.sm.showHumans();
    expect([isCut(dev.pub), isCut(other.pub), o.live()]).toEqual([false, false, 3]);
    // From a second relay, the genuine one is read.
    o.sm.setGenesisTransport(async pubs => [[...page(pubs), revokeText(luci, dev, human().keys)], [...page(pubs), revokeText(luci, dev)]]);
    await o.sm.showHumans();
    expect(isCut(dev.pub)).toBe(true);
  });

  it('a revoke whose cut is for another network, by other referees, or missing cuts nothing: the block names no network', async () => {
    const { luci, dev, hs, o } = setup();
    const page = relayShowing([dev, luci, ...hs]);
    o.sm.setGenesisTransport(async pubs => [
      revokeText(luci, dev, luci.keys, { network: 'mainnet' }),
      revokeText(luci, dev, luci.keys, { referees: [generateKeyPair(), generateKeyPair()] }),   // an earlier relay generation's keys
      revokeText(luci, dev, luci.keys, { outcome: null }),
    ].map(r => [...page(pubs), r]));
    await o.sm.showHumans();
    await o.sm.showHumans();
    expect(o.live()).toBe(3);
    // The same main's revoke with this network's cut does.
    showing(o, pubs => [...page(pubs), revokeText(luci, dev)]);
    await o.sm.showHumans();
    expect(o.live()).toBe(2);
  });

  it('a cut holder\'s capacity does not lower the replica target', async () => {
    const { luci, dev, hs, o } = setup();
    vi.spyOn(o.inner.signals, 'concurrentReads').mockReturnValue(1_000);
    vi.spyOn(o.inner.calibration, 'capacityFor').mockImplementation(pub => pub === dev.pub ? 1_000_000 : 1);
    const holders = [dev.pub, hs[0]!.pub];
    await o.sm.showHumans();
    expect(o.inner.targetFor(CID, holders, Date.now())).toBeLessThan(MAX_REPLICA_TARGET);   // counted, it does
    showing(o, pubs => [...relayShowing([dev, luci, ...hs])(pubs), ...(pubs.includes(dev.pub) ? [revokeText(luci, dev)] : [])]);
    await o.sm.showHumans();
    expect(o.inner.targetFor(CID, holders, Date.now())).toBe(MAX_REPLICA_TARGET);
  });

  it('a cut in a main chain held here: not counted and not selected, with no relay asked', async () => {
    const { luci, dev, hs, o } = setup();
    await o.sm.showHumans();
    expect(o.live()).toBe(3);
    const rv = createBlock({
      accountId: luci.pub, index: 1, type: 'sub-revoke', previousHash: luci.genesis.hash, shard: luci.genesis.shard, timestamp: luci.genesis.timestamp + 1000,
      balance: luci.genesis.balance, recipient: dev.pub, sourceHash: dev.genesis.hash, cutIndex: 0, amount: 0n,
      outcome: subCutToHex({ statement: cutStatement(luci.pub, dev), cosigs: TEST_ATTESTERS.map(a => cosignSubCut(cutStatement(luci.pub, dev), a, luci.genesis.timestamp + 1000)) }),
    }, luci.keys.priv, accOf(luci.genesis));
    expect(o.ledger.replayPersisted([luci.genesis, rv]).failed).toBe(0);
    showing(o, relayShowing([dev, luci, ...hs]));
    expect(o.live()).toBe(2);
    for (let i = 0; i < 10; i++) expect(o.sm.selectProviders(10).map(p => p.pub)).not.toContain(dev.pub);
  });

  it('a read from it does not renew its lease, whoever proves the address', async () => {
    const { luci, dev, hs, o } = setup();
    showing(o, pubs => [...relayShowing([dev, luci, ...hs])(pubs), ...(pubs.includes(dev.pub) ? [revokeText(luci, dev)] : [])]);
    await o.sm.showHumans();
    const sm = o.sm as unknown as { proven: { at(addr: string): Promise<string> }; noteServed(addr: string): Promise<void> };
    vi.spyOn(sm.proven, 'at').mockImplementation(async addr => addr);
    const heard = vi.spyOn(o.ledger.providerLedger.liveness, 'record');
    for (const pub of [dev.pub, hs[0]!.pub]) await sm.noteServed(pub);
    expect(heard.mock.calls).toEqual([[hs[0]!.pub, true]]);
  });

  it('what is known to be cut is saved with the file it holds, and survives a restart', async () => {
    const { luci, dev, hs, o } = setup();
    await o.sm.showHumans();
    showing(o, pubs => [...relayShowing([dev, luci, ...hs])(pubs), ...(pubs.includes(dev.pub) ? [revokeText(luci, dev)] : [])]);
    await o.sm.showHumans();
    await Promise.resolve();                                     // the save is batched into a microtask
    expect(JSON.stringify([...o.disk.saved.values()])).toContain('"cut":true');
    // No relay serves the revoke now: what was saved is all that cuts it.
    const fresh = owner({ providers: [dev, ...hs], shown: [dev, luci, ...hs], persisted: [...o.disk.saved.values()] });
    await fresh.sm.start();
    await fresh.sm.showHumans();
    expect(fresh.live()).toBe(2);
    fresh.sm.stop();
  });

  it('the cut is forgotten with the holder, and cleared with the rest', async () => {
    const { luci, dev, hs, o } = setup();
    showing(o, pubs => [...relayShowing([dev, luci, ...hs])(pubs), ...(pubs.includes(dev.pub) ? [revokeText(luci, dev)] : [])]);
    await o.sm.showHumans();
    const proofs = o.inner.proofs as unknown as { isCut(pub: string): boolean; sweep(keep: (pub: string) => boolean): void; clear(): void; size(): number };
    expect(proofs.isCut(dev.pub)).toBe(true);
    // Its human and groups are not remembered (the relay shows no main here): the cut is what `size` counts.
    const only = owner({ providers: [dev, ...hs], shown: [...hs] });
    const p = only.inner.proofs as unknown as typeof proofs & { restore(pub: string, proof: HolderProof): void };
    p.restore(dev.pub, { cut: true });
    expect(p.size()).toBe(1);
    p.sweep(pub => pub !== dev.pub);
    expect([p.size(), p.isCut(dev.pub)]).toEqual([0, false]);
    p.restore(dev.pub, { cut: true });
    p.clear();
    expect([p.size(), p.isCut(dev.pub)]).toEqual([0, false]);
    // Kept, it stays.
    proofs.sweep(() => true);
    expect(proofs.isCut(dev.pub)).toBe(true);
  });

  it('shown devices asked again never crowd out the unshown: those are asked first', async () => {
    const mains = humans(4);
    const devices = mains.flatMap(m => Array.from({ length: 15 }, (_, i) => device(m, `d${i}`)));
    const unshown = humans(3);
    const o = owner({ providers: [...devices, ...unshown], shown: [...devices, ...mains] });
    for (const d of devices) o.inner.proofs.restore(d.pub, { human: d.genesis.parent! });
    for (let i = 0; i < 8; i++) {
      await o.sm.showHumans();
      const asked = o.asked.at(-1)!;
      expect(asked).toHaveLength(50);
      for (const u of unshown) expect(asked).toContain(u.pub);
    }
  });
});

const accOf = (genesis: Block) => { const acc = new AccountAccumulator(); acc.append(genesis); return acc; };
const cutStatement = (main: string, dev: Acct) => ({ network: NET, main, sub: dev.pub, cutIndex: 0, cutHash: dev.genesis.hash });
