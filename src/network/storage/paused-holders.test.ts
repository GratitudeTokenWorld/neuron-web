import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../node/device', () => ({
  getDeviceId: () => 'this-device', getRegionHint: () => undefined, deviceGroupKey: () => undefined,
}));

import { StorageManager } from '../storage-manager';
import { generateKeyPair as appKeyPair } from '../../core/crypto';
import { engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { testLedger } from '../../ledger/test-ledger';
import { generateKeyPair, sign, verify, type KeyPair } from '../../engine/core/keys';
import { checkMePayload } from '../../engine/content/checker-draw';
import { deriveCommitment } from '../../engine/core/identity';
import { attestAt } from '../../engine/core/test-identity';
import { createOpenBlock, type Block } from '../../engine/core/block';
import { blockToBase64 } from '../../engine/core/block-codec';
import { AccountAccumulator } from '../../engine/core/accumulator';
import { REDUNDANCY_TARGET, RELEASE_AT, FAILURES_BEFORE_EVICTION } from '../../engine/content/custody';
import { presencePayload, type SignedPresence } from '../../engine/content/presence';
import { backingsPayload, MAX_BACKINGS, signBacking } from '../../engine/content/holder-proof';
import { ProviderPresence } from './presence-routing';
import { pauseEntry, pausedSinceOf } from '../../engine/content/presence-pause';
import { MAX_OFFLINE_MS, STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import type { TrackedCid } from './types';
import { runSpotChecks, type SpotCheckDeps } from './spot-checks';

/**
 * A holder whose download limit is used up says so (D33.3): owners place nothing new on it, and stop counting what it
 * holds once it has been paused longer than a lease — without dropping it, so it counts again when it resumes. The
 * real StorageManager and EngineLedger; only the wire is faked. Disproved by a paused holder being offered a copy, a
 * short pause costing a count, a long one being dropped or re-sent the bytes, or anyone but the holder pausing it.
 */

const retries: Array<() => void> = [];
afterEach(() => {
  for (const cancel of retries.splice(0)) cancel();
  vi.useRealTimers(); vi.restoreAllMocks();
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
const humans = (n: number) => Array.from({ length: n }, () => human());

/** A beacon, paused since `since` if given, signed by `signer` (the holder unless said otherwise). */
function beacon(a: Acct, opts: { since?: number; ts?: number; signer?: KeyPair; addr?: string } = {}): SignedPresence {
  const b = { pub: a.pub, smokeAddr: opts.addr ?? `addr-${a.pub}`, ts: opts.ts ?? Date.now() };
  const env: SignedPresence = { beacon: b, signature: sign(presencePayload(b), a.keys.priv) };
  if (opts.since === undefined) return env;
  const backings = [pauseEntry(opts.since)];
  return { ...env, backings, backingsSignature: sign(backingsPayload(NET, b, backings), (opts.signer ?? a.keys).priv) };
}

function owner(opts: { providers: Acct[]; holders?: Acct[]; app?: Awaited<ReturnType<typeof appKeyPair>> }) {
  for (const m of ['log', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  const me = human(opts.app ? engineKeysFromAppPrivate(opts.app.priv) : undefined);
  const ledger = testLedger();
  ledger.setDiscoveredProviders(opts.providers.map(p => ({
    pub: p.pub, deviceId: `dev-${p.pub}`, registeredAt: Date.now(), capacityGB: 10, lastActualStoredBytes: 0,
    smokeAddr: `addr-${p.pub}`, avgLatencyMs: 0, spotCheckPassRate: 1, score: 1, discovered: true,
  })));
  const deleted: string[] = [];
  const store = {
    isStarted: () => true, addPeerFallback: () => {}, getSmokeHostname: async () => 'addr-me', storageUsedBytes: async () => 0,
    notes: { list: async () => [], read: async () => undefined, write: async () => {}, drop: async () => {} },
    fetchBlockFromProvider: async (_addr: string): Promise<Uint8Array> => new Uint8Array([1]),
    verifyBlockIntegrity: async () => true, deleteBlock: async (c: string) => { deleted.push(c); },
    sendStorageMessage: async () => true, getBlock: async () => null, pushBlock: async () => {}, listCached: async () => [],
    setProviderClassifier() {}, setBlockPushHandler() {},
  };
  const net = {
    running: true, isRunning: () => true, on: () => {}, loadFileIndex: async () => [],
    saveTrackedCid: () => {}, loadTrackedCids: async () => [],
  };
  const appKeys = opts.app ?? { pub: me.keys.pub, priv: me.keys.priv } as never;
  const sm = new StorageManager(ledger, net as never, store as never, new Map([[me.pub, appKeys]]));
  const genesis = new Map([...opts.providers, me].map(a => [a.pub, blockToBase64(a.genesis)]));
  sm.setGenesisTransport(async pubs => [pubs.flatMap(p => genesis.has(p) ? [genesis.get(p)!] : [])]);
  const inner = sm as unknown as {
    trackedCids: Map<string, TrackedCid>; lastPresenceAsk: number;
    presence: { accept(raw: unknown): boolean; pauseStandingOf(pub: string): string; pauses: Map<string, unknown> };
    retryUnconfirmedDistributions(): Promise<void>; releasePublisherCopy(cid: string): Promise<void>;
    reachableRetry: ReturnType<typeof setTimeout> | null; sweepObservations(now: number): void; spotCheckDeps: SpotCheckDeps;
    afterEvidence(cid: string, tracked: TrackedCid, prevSize: number, wasHandedOff: boolean): void;
    targetFor(cid: string, holders: Iterable<string>, now: number): number;
    calibration: { capacityFor(pub: string): number }; signals: { concurrentReads(cid: string): number };
  };
  const tracked: TrackedCid = {
    ownerPub: me.pub, confirmedProviders: new Set((opts.holders ?? opts.providers).map(p => p.pub)),
    additionalCids: [], lastDistributed: 0, assigned: new Set(),
  };
  inner.trackedCids.set(CID, tracked);
  retries.push(() => { if (inner.reachableRetry) clearTimeout(inner.reachableRetry); });
  const sent: string[][] = [];
  vi.spyOn(sm as unknown as { buildCacheRequest(...a: unknown[]): Promise<unknown> }, 'buildCacheRequest')
    .mockImplementation(async (...a) => { const t = (a[4] as { pub: string }[]).map(p => p.pub); sent.push(t); return { timestamp: Date.now(), targetProviders: t }; });
  const live = () => sm.holderCounts(CID).live;
  const repair = async () => { inner.lastPresenceAsk = 0; tracked.lastDistributed = 0; await inner.retryUnconfirmedDistributions(); };
  return { sm, ledger, inner, tracked, live, repair, sent, deleted, me, store };
}

const pubs = (as: readonly { pub: string }[]) => as.map(a => a.pub);
const LONG_AGO = () => Date.now() - MAX_OFFLINE_MS - 60_000;
const LATELY = () => Date.now() - MAX_OFFLINE_MS / 2;

describe('a holder paused for less than a lease (D33.3)', () => {
  it('still counts, and is offered no new copy', async () => {
    const hs = humans(4);
    const o = owner({ providers: hs, holders: hs.slice(0, 2) });
    await o.sm.showHumans();
    o.inner.presence.accept(beacon(hs[0]!, { since: LATELY() }));
    o.inner.presence.accept(beacon(hs[3]!, { since: Date.now() - 1_000 }));
    expect(o.live()).toBe(2);
    for (let i = 0; i < 10; i++) expect(pubs(o.sm.selectProviders(10)).sort()).toEqual(pubs(hs.slice(1, 3)).sort());
  });

  it('does not let the publisher drop its own copy: a file this new is not counted on a paused holder', async () => {
    const hs = humans(RELEASE_AT);
    const o = owner({ providers: hs });
    await o.sm.showHumans();
    o.inner.presence.accept(beacon(hs[0]!, { since: Date.now() - 1_000 }));
    await o.inner.releasePublisherCopy(CID);
    expect(o.deleted).toEqual([]);
    o.inner.presence.accept(beacon(hs[0]!, { ts: Date.now() + 1_000 }));      // serving again
    await o.inner.releasePublisherCopy(CID);
    expect(o.deleted).toEqual([CID]);
  });

  it('excuses no check: a paused holder that cannot answer its root is dropped like any other (S3 roots: ARCHITECTURE §13)', async () => {
    const hs = humans(REDUNDANCY_TARGET);
    const o = owner({ providers: hs });
    await o.sm.showHumans();
    const h = hs[0]!;
    o.inner.presence.accept(beacon(h, { since: Date.now() - 60_000 }));
    expect(o.live()).toBe(REDUNDANCY_TARGET);
    o.store.fetchBlockFromProvider = async (addr: string) => {
      if (addr === `addr-${h.pub}`) throw new Error('503');
      return new Uint8Array([1]);
    };
    for (let i = 0; i < FAILURES_BEFORE_EVICTION; i++) await runSpotChecks(o.inner.spotCheckDeps);
    expect(o.tracked.confirmedProviders.has(h.pub)).toBe(false);
  });
});

describe('a holder paused longer than a lease', () => {
  it('is not counted and is replaced, but kept; resumed, it counts again without being sent the bytes, and repair sheds the newest', async () => {
    const holders = humans(REDUNDANCY_TARGET), spare = humans(8);
    const o = owner({ providers: [...holders, ...spare], holders });
    await o.sm.showHumans();
    const paused = holders.slice(0, 4);
    for (const h of paused) o.inner.presence.accept(beacon(h, { since: LONG_AGO() }));
    expect(o.live()).toBe(REDUNDANCY_TARGET - paused.length);
    await o.repair();
    const added = o.sent.splice(0).flat();
    expect(added).toHaveLength(paused.length);
    expect(added.every(p => spare.some(s => s.pub === p))).toBe(true);
    for (const h of paused) expect(o.tracked.confirmedProviders.has(h.pub)).toBe(true);   // kept: nothing is dropped
    for (const p of added) o.tracked.confirmedProviders.add(p);
    expect(o.live()).toBe(REDUNDANCY_TARGET);

    for (const h of paused) o.inner.presence.accept(beacon(h, { ts: Date.now() + 1_000 }));
    expect(o.live()).toBe(REDUNDANCY_TARGET + paused.length);
    await o.repair();
    expect(o.sent).toEqual([]);
    for (const h of holders) expect(o.tracked.confirmedProviders.has(h.pub)).toBe(true);   // the long-standing copies stay
    expect(o.live()).toBe(REDUNDANCY_TARGET + 1);                                          // the newest go, down to the hysteresis band
  });

  it('a whole file\'s holders pausing on one day cost one replacement each, once — what the same outage costs today', async () => {
    const holders = humans(REDUNDANCY_TARGET), spare = humans(3 * REDUNDANCY_TARGET);
    const o = owner({ providers: [...holders, ...spare], holders });
    await o.sm.showHumans();
    const day = LONG_AGO();
    for (const h of holders) o.inner.presence.accept(beacon(h, { since: day }));
    const sentTo = new Set<string>();
    for (let i = 0; i < 6; i++) {
      await o.repair();
      for (const p of o.sent.splice(0).flat()) { sentTo.add(p); o.tracked.confirmedProviders.add(p); }
    }
    expect(sentTo.size).toBe(REDUNDANCY_TARGET);
    expect(o.tracked.confirmedProviders.size).toBe(2 * REDUNDANCY_TARGET);
  });

  it('its capacity does not lower the number of copies', async () => {
    const [h, other] = humans(2);
    const o = owner({ providers: [h!, other!] });
    await o.sm.showHumans();
    vi.spyOn(o.inner.signals, 'concurrentReads').mockReturnValue(1_000);
    vi.spyOn(o.inner.calibration, 'capacityFor').mockImplementation(pub => pub === h!.pub ? 1_000_000 : 1);
    const before = o.inner.targetFor(CID, [h!.pub, other!.pub], Date.now());
    o.inner.presence.accept(beacon(h!, { since: LONG_AGO() }));
    expect(o.inner.targetFor(CID, [h!.pub, other!.pub], Date.now())).toBeGreaterThan(before);
  });
});

describe('who may say it, and whose clock', () => {
  it('a stranger cannot pause a holder', async () => {
    const [h, mallory] = humans(2);
    const o = owner({ providers: [h!, mallory!] });
    await o.sm.showHumans();
    o.inner.presence.accept(beacon(h!, { since: LONG_AGO(), signer: mallory!.keys }));
    expect(o.inner.presence.pauseStandingOf(h!.pub)).toBe('serving');
    expect(o.live()).toBe(2);
  });

  it('a copy of the beacon with its signed list left out, seen first, does not hide the pause', async () => {
    const [h] = humans(1);
    const o = owner({ providers: [h!] });
    await o.sm.showHumans();
    const env = beacon(h!, { since: LONG_AGO() });
    o.inner.presence.accept({ beacon: env.beacon, signature: env.signature });
    expect(o.inner.presence.pauseStandingOf(h!.pub)).toBe('serving');
    o.inner.presence.accept(env);
    expect(o.inner.presence.pauseStandingOf(h!.pub)).toBe('lapsed');
    expect(o.live()).toBe(0);
  });

  it('only the held beacon\'s own list, and only its first word, can pause it', async () => {
    const [h, k] = humans(2);
    const o = owner({ providers: [h!, k!] });
    await o.sm.showHumans();
    const ts = Date.now();
    o.inner.presence.accept(beacon(h!, { ts }));
    // Another beacon the holder signed at the same time, with another address: not the one held, so not its pause.
    o.inner.presence.accept(beacon(h!, { ts, addr: 'elsewhere', since: LONG_AGO() }));
    expect(o.inner.presence.pauseStandingOf(h!.pub)).toBe('serving');
    o.inner.presence.accept(beacon(k!, { ts, since: LATELY() }));
    o.inner.presence.accept(beacon(k!, { ts, since: LONG_AGO() }));   // a second list for the same beacon
    expect(o.inner.presence.pauseStandingOf(k!.pub)).toBe('paused');
  });

  it('the breakdown of why a holder does not count names the long-paused (SCREENING §2)', async () => {
    const hs = humans(3);
    const o = owner({ providers: hs });
    await o.sm.showHumans();
    o.inner.presence.accept(beacon(hs[0]!, { since: LONG_AGO() }));
    const log = vi.mocked(console.log);
    log.mockClear();
    o.inner.afterEvidence(CID, o.tracked, o.tracked.confirmedProviders.size, true);
    expect(log.mock.calls.map(c => String(c[0])).join('\n')).toContain('1 paused longer than a lease');
  });

  it('the length is the holder\'s own two times; the beacon\'s age is the owner\'s, and a stale one says nothing', async () => {
    const [h] = humans(1);
    const o = owner({ providers: [h!] });
    await o.sm.showHumans();
    const old = Date.now() - MAX_OFFLINE_MS - 1_000;
    o.inner.presence.accept(beacon(h!, { ts: old, since: old - 10 * MAX_OFFLINE_MS }));
    expect(o.inner.presence.pauseStandingOf(h!.pub)).toBe('serving');
    // A holder whose clock is half a lease slow: paused 0.6 of a lease by its own clock is that, not 1.1 leases.
    const its = Date.now() - MAX_OFFLINE_MS / 2;
    o.inner.presence.accept(beacon(h!, { ts: its, since: its - Math.floor(0.6 * MAX_OFFLINE_MS) }));
    expect(o.inner.presence.pauseStandingOf(h!.pub)).toBe('paused');
    o.inner.presence.accept(beacon(h!, { ts: its + 1, since: its - MAX_OFFLINE_MS }));
    expect(o.inner.presence.pauseStandingOf(h!.pub)).toBe('lapsed');
    o.inner.sweepObservations(Date.now() + 2 * MAX_OFFLINE_MS);   // the pause goes with its beacon
    expect(o.inner.presence.pauseStandingOf(h!.pub)).toBe('serving');
    expect(o.inner.presence.pauses.size).toBe(0);
  });
});

describe('saying it: the server sets it, the browser never does', () => {
  it('setPaused puts it in every beacon at once; a node that never calls it sends what it sent before', async () => {
    const app = await appKeyPair();
    const o = owner({ providers: humans(1), app });   // the server: it owns a file, so it re-announces
    const server = o.me;
    const posted: SignedPresence[] = [];
    o.sm.setPresenceTransport({ post: async (env: SignedPresence) => { posted.push(env); }, fetch: async () => [] } as never);

    await o.sm.broadcastStorageStats(server.pub, app);
    expect(Object.keys(posted[0]!).sort()).toEqual(['beacon', 'signature']);
    expect(Object.keys(posted[0]!.beacon).sort()).toEqual(['capacityGB', 'countryCode', 'pub', 'smokeAddr', 'storedBytes', 'ts']);

    const since = Date.now() - 5_000;
    o.sm.setPaused(since);
    await vi.waitFor(() => expect(posted.length).toBeGreaterThan(1));   // re-announced without waiting for the timer
    expect(pausedSinceOf(posted.at(-1)!, NET)).toBeDefined();
    await o.sm.broadcastStorageStats(server.pub, app);
    const said = posted.at(-1)!;
    expect(pausedSinceOf(said, NET)).toBe(since);
    const reader = owner({ providers: [server] });
    reader.inner.presence.accept(said);
    expect(reader.inner.presence.pauseStandingOf(server.pub)).toBe('paused');

    o.sm.setPaused(undefined);
    await o.sm.broadcastStorageStats(server.pub, app);
    expect(Object.keys(posted.at(-1)!).sort()).toEqual(['beacon', 'signature']);
    expect(() => o.sm.setPaused(Number.NaN)).toThrow();
    o.sm.setPaused(Date.now() + 86_400_000);   // never after now on its own clock: a later start would only cost it
    expect(o.sm.pausedAt()).toBeLessThanOrEqual(Date.now());
  });

  it('saying it again changes nothing: the earliest start stands and nothing more is posted until it ends', async () => {
    const app = await appKeyPair();
    const o = owner({ providers: humans(1), app });
    const posted: SignedPresence[] = [];
    o.sm.setPresenceTransport({ post: async (env: SignedPresence) => { posted.push(env); }, fetch: async () => [] } as never);
    const since = Date.now() - 60_000;
    o.sm.setPaused(since);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    for (let i = 0; i < 5; i++) { o.sm.setPaused(Date.now()); o.sm.setPaused(Date.now() + 86_400_000); o.sm.setPaused(since); }
    await new Promise(r => setTimeout(r, 20));
    expect(posted).toHaveLength(1);
    expect(o.sm.pausedAt()).toBe(since);
    o.sm.setPaused(since - 1_000);   // an earlier start only costs the holder: taken, and said
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(o.sm.pausedAt()).toBe(since - 1_000);
    o.sm.setPaused(undefined);
    await vi.waitFor(() => expect(posted).toHaveLength(3));
    o.sm.setPaused(undefined);
    await new Promise(r => setTimeout(r, 20));
    expect(posted).toHaveLength(3);
  });

  it('a server that is only full (its disk) is offered nothing new, and counts however long it lasts', async () => {
    const app = await appKeyPair();
    const o = owner({ providers: humans(1), app });
    const posted: SignedPresence[] = [];
    o.sm.setPresenceTransport({ post: async (env: SignedPresence) => { posted.push(env); }, fetch: async () => [] } as never);
    o.sm.setPaused('full');
    o.sm.setPaused('full');
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const reader = owner({ providers: [o.me] });
    await reader.sm.showHumans();
    const later = Date.now() + 3 * MAX_OFFLINE_MS;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    await o.sm.broadcastStorageStats(o.me.pub, app);
    reader.inner.presence.accept(posted.at(-1)!);
    expect(reader.inner.presence.pauseStandingOf(o.me.pub)).toBe('paused');
    vi.mocked(Date.now).mockRestore();
    // Its download limit used up as well, then not: each is said.
    const since = Date.now() - 1_000;
    o.sm.setPaused(since);
    expect(o.sm.pausedAt()).toBe(since);
    o.sm.setPaused('full');
    expect(o.sm.pausedAt()).toBe('full');
    await vi.waitFor(() => expect(posted.length).toBeGreaterThanOrEqual(4));
  });

  it('two beacons in one millisecond differ in time, and the pause fits beside a full list of groups', async () => {
    const app = await appKeyPair(), me = human(engineKeysFromAppPrivate(app.priv));
    const posted: SignedPresence[] = [];
    let paused: number | undefined = 1_000;
    const groups = Array.from({ length: MAX_BACKINGS }, () => signBacking(generateKeyPair(), NET, me.pub));
    const p = new ProviderPresence({
      ledger: { ...testLedger(), network: NET, storageProviders: new Map(), providerLedger: { get: () => undefined } },
      store: { isStarted: () => true, storageUsedBytes: async () => 0, getSmokeHostname: async () => 'a' }, net: { running: true },
      regionHint: () => undefined, selfAddrOf: () => undefined, post: async (e: SignedPresence) => { posted.push(e); },
      backingsOf: () => groups, paused: () => paused, usedBytes: async () => 0,
    } as never);
    const at = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(at);
    await p.broadcast(me.pub, app);
    paused = undefined;
    await p.broadcast(me.pub, app);
    expect(posted.map(e => e.beacon.ts)).toEqual([at, at + 1]);     // or a relay would keep the paused one
    expect(posted[0]!.backings).toHaveLength(MAX_BACKINGS);         // one more, and every reader drops the whole list
    expect(pausedSinceOf(posted[0]!, NET)).toBe(1_000);
    vi.mocked(Date.now).mockReturnValue(at - 3_600_000);            // a clock set back is followed, not run ahead of
    await p.broadcast(me.pub, app);
    expect(posted[2]!.beacon.ts).toBe(at - 3_600_000);
  });

  it('a device that stores for others offers to check them tomorrow, one signature a day; a paused one, or one without room, does not', async () => {
    const app = await appKeyPair(), me = engineKeysFromAppPrivate(app.priv), posted: SignedPresence[] = [];
    let paused: number | undefined, room = 5;
    const p = new ProviderPresence({
      ledger: { ...testLedger(), network: NET, storageProviders: { get: () => ({ capacityGB: room }) }, providerLedger: { get: () => undefined } },
      store: { isStarted: () => true, storageUsedBytes: async () => 0, getSmokeHostname: async () => 'a' }, net: { running: true },
      regionHint: () => undefined, selfAddrOf: () => undefined, post: async (e: SignedPresence) => { posted.push(e); }, backingsOf: () => [], paused: () => paused, usedBytes: async () => 0,
    } as never);
    const day = 20_000, at = day * STORAGE_EPOCH_MS + 5, now = vi.spyOn(Date, 'now').mockReturnValue(at);
    await p.broadcast(me.pub, app);
    now.mockReturnValue(at + 60_000);
    await p.broadcast(me.pub, app);
    now.mockReturnValue(at + STORAGE_EPOCH_MS);
    await p.broadcast(me.pub, app);
    expect(posted.map((e, i) => verify(e.checkMe!, checkMePayload(NET, day + (i < 2 ? 1 : 2), me.pub), me.pub))).toEqual([true, true, true]);
    expect(posted[1]!.checkMe).toBe(posted[0]!.checkMe);
    paused = 1_000;
    await p.broadcast(me.pub, app);
    paused = undefined; room = 0;
    await p.broadcast(me.pub, app);
    expect(posted.slice(3).map(e => e.checkMe)).toEqual([undefined, undefined]);
  });

  it('a clock stepped back, or a start before 1970, still lets the beacon go out with a pause readers read', async () => {
    const app = await appKeyPair();
    const o = owner({ providers: humans(1), app });
    const server = o.me;
    const posted: SignedPresence[] = [];
    o.sm.setPresenceTransport({ post: async (env: SignedPresence) => { posted.push(env); }, fetch: async () => [] } as never);
    const since = Date.now();
    o.sm.setPaused(since);
    const back = since - 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(back);
    await o.sm.broadcastStorageStats(server.pub, app);
    expect(pausedSinceOf(posted.at(-1)!, NET)).toBe(back);
    vi.mocked(Date.now).mockRestore();
    o.sm.setPaused(-1);
    await o.sm.broadcastStorageStats(server.pub, app);
    expect(pausedSinceOf(posted.at(-1)!, NET)).toBe(0);
  });
});
