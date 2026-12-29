import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The owner goes away, a copy is lost, and the other holders have a stand-in replace it (watch.ts, stand-in.ts): complete
 * devices in one process — the real StorageManager, SmokeStore, block server, signalling and signatures. Faked: smoke's
 * WebRTC and its file system, the relays' answers, and the clock. The rules one by one: watch.test.ts.
 */

const net = vi.hoisted(() => ({
  /** Address → that device's block server. */
  servers: new Map<string, (req: Request) => Promise<Response>>(),
  off: new Set<string>(),
}));
vi.mock('../node/device', () => ({ getDeviceId: () => 'this-device', getRegionHint: () => undefined, deviceGroupKey: () => undefined }));
vi.mock('@sinclair/smoke', () => ({
  Network: class {
    Hub; Http; WebRtc = { terminate: async () => {} };
    constructor({ hub }: { hub: { address(): Promise<string>; receive(cb: () => void): void } }) {
      hub.receive(() => {});
      this.Hub = hub;
      this.Http = {
        listen: (_: unknown, serve: (req: Request) => Promise<Response>) => { void hub.address().then(a => net.servers.set(a, serve)); },
        fetch: async (url: string, init?: RequestInit) => {
          const to = new URL(url).hostname, serve = net.servers.get(to), me = await hub.address();
          if (!serve || net.off.has(to) || net.off.has(me)) throw new Error(`no way to ${to}`);
          return serve(new Request(url, init));
        },
      };
    }
    dispose() {}
  },
  FileSystem: {
    open: async () => {
      const files = new Map<string, Uint8Array>();
      const read = async (p: string) => { const f = files.get(p); if (!f) throw new Error(`ENOENT ${p}`); return f; };
      return {
        mkdir: async () => {}, dispose() {}, exists: async (p: string) => files.has(p), read,
        write: async (p: string, d: Uint8Array) => { files.set(p, d); }, delete: async (p: string) => { files.delete(p); },
        stat: async (p: string) => ({ type: 'file', size: (await read(p)).byteLength }),
        readable: (p: string, a?: number, b?: number) => new Response(files.get(p)!.slice(a, b)).body,
        readdir: async (dir: string) => [...files.keys()].filter(k => k.startsWith(`${dir}/`)).map(k => k.slice(dir.length + 1)),
      };
    },
  },
}));

import { SmokeStore } from '../smoke-store';
import { StorageManager } from '../storage-manager';
import { generateKeyPair as appKeyPair } from '../../core/crypto';
import { engineAccountId, engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { testLedger } from '../../ledger/test-ledger';
import { createOpenBlock } from '../../engine/core/block';
import { blockToBase64 } from '../../engine/core/block-codec';
import { AccountAccumulator } from '../../engine/core/accumulator';
import { deriveCommitment } from '../../engine/core/identity';
import { attestAt, TEST_ATTESTERS } from '../../engine/core/test-identity';
import { dayOf } from '../../engine/content/checker-draw';
import { mySeatsPayload, parseResult, signSeat, type CheckResult } from '../../engine/content/day-check';
import { verify } from '../../engine/core/keys';
import { sign } from '../../engine/core/keys';
import { presencePayload } from '../../engine/content/presence';
import { REDUNDANCY_TARGET } from '../../engine/content/custody';
import type { HolderList } from '../../engine/content/holder-list';
import type { FileIndexRecord } from '../node-records';
import type { GossipSubAdapter } from '../smoke-store';
import type { TrackedCid } from './types';
import { runShelfChecks, type ShelfCheckDeps } from './shelf-checks';
import { dayAskPayload, type DayShelfKeeper } from './day-shelf';
import type { DayChecker, DayCheckDeps } from './day-checks';
import { runTimedChecks, TIMED_SWEEPS, type TimedCheckDeps } from './timed-checks';
import { deletePayload } from './payloads';
import { signStorageMsg } from '../storage-signing';

const HOUR = 3_600_000;
const stops: Array<() => void> = [];
afterEach(() => { for (const s of stops.splice(0)) s(); net.servers.clear(); net.off.clear(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

type Inner = {
  files: { index: Map<string, FileIndexRecord> }; holderLists: { publishDue(): Promise<number> }; watch: { round(): Promise<number> };
  dayShelf: DayShelfKeeper; dayChecker: DayChecker; shelfCheckDeps: ShelfCheckDeps; timedCheckDeps: TimedCheckDeps; trackedCids: Map<string, TrackedCid>; standIn: { deps: { graceMs?: number } }; lastPresenceAsk: number; retryUnconfirmedDistributions(): Promise<void>;
};

async function world(size: number) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  for (const m of ['log', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  const topics = new Map<string, Set<EventListener>>();
  const relay = { lists: new Map<string, HolderList>(), withdrawnAt: undefined as number | undefined, answers: true };
  const people = await Promise.all(Array.from({ length: size }, async (_, i) => {
    const app = await appKeyPair(), keys = engineKeysFromAppPrivate(app.priv), pub = engineAccountId(app.priv), now = Date.now();
    const c = deriveCommitment(`nid-${pub}`, pub);
    const open = createOpenBlock({ accountId: pub, identityCommitment: c, attestations: attestAt(pub, c, now), timestamp: now }, keys.priv, new AccountAccumulator());
    return { app, keys, pub, addr: `addr${i}`, genesis: open, open: blockToBase64(open) };
  }));
  const beacon = (p: typeof people[number]) => {
    const b = { pub: p.pub, smokeAddr: p.addr, ts: Date.now() };
    return { beacon: b, signature: sign(presencePayload(b), p.keys.priv) };
  };
  const devices = await Promise.all(people.map(async p => {
    const mine = new Set<EventListener>();
    const adapter = {
      peerId: p.addr, networkId: 'testnet', subscribe: (t: string) => { topics.set(t, mine); }, unsubscribe() {}, removeEventListener() {},
      addEventListener: (_: string, l: EventListener) => { mine.add(l); },
      publish: (topic: string, data: Uint8Array) => {
        const to = [...topics.keys()].find(t => t === topic);
        if (!to || net.off.has(p.addr) || net.off.has(to.split('/').at(-1)!)) return;
        for (const l of topics.get(to)!) l({ detail: { topic, data, from: p.addr } } as unknown as Event);
      },
    } as unknown as GossipSubAdapter;
    const store = new SmokeStore('ws://unused');
    await store.start(adapter);
    return boot(p, store);
  }));
  /** The app started on this device: what it knew is on its disk. */
  async function boot(p: typeof people[number], store: SmokeStore, saved = new Map<string, unknown>(), index?: FileIndexRecord[]) {
    const ledger = testLedger();
    ledger.setDiscoveredProviders(people.map(o => ({
      pub: o.pub, deviceId: o === p ? 'this-device' : `dev-${o.pub}`, registeredAt: Date.now(), capacityGB: o === people[0] ? 0 : 10,
      lastActualStoredBytes: 0, avgLatencyMs: 0, spotCheckPassRate: 1, score: 1, discovered: true,
    })));
    expect(ledger.addBlock(p.genesis).success).toBe(true);
    if (p !== people[0]) expect(ledger.addBlock((await ledger.createStorageRegister(p.pub, 10, p.keys, 'this-device')).block!).success).toBe(true);
    const files = {
      running: true, isRunning: () => true, on() {}, saveTrackedCid: (t: { cid: string }) => { saved.set(t.cid, structuredClone(t)); }, deleteTrackedCid() {},
      loadTrackedCids: async () => [...saved.values()], loadFileIndex: async () => index ?? [], saveFileIndexRecord: async () => {}, deleteFileIndexRecord: async () => {}, publishFileAnnouncement() {},
    };
    const sm = new StorageManager(ledger, files as never, store, new Map([[p.pub, p.app]]));
    sm.setGenesisTransport(async pubs => [people.filter(o => pubs.includes(o.pub)).map(o => o.open)]);
    sm.setPresenceTransport({ post: async () => {}, fetch: async pubs => people.filter(o => pubs.includes(o.pub) && !net.off.has(o.addr)).map(beacon) });
    sm.setHolderListTransport(async l => { relay.lists.set(l.cid, l); return 2; });
    sm.setRelayWord(async cid => (relay.answers ? { withdrawnAt: relay.withdrawnAt, list: relay.lists.get(cid) } : undefined));
    (sm as unknown as Inner).standIn.deps.graceMs = 100;
    await sm.start();
    stops.push(() => sm.stop());
    return { ...p, sm, store, saved, inner: sm as unknown as Inner };
  }
  const [owner, ...others] = devices as [typeof devices[number], ...typeof devices];
  const cids: string[] = [];
  for (let i = 0; i < 3; i++) cids.push(await owner.store.store(new Uint8Array(50_000).map((_, j) => (j * (i + 3)) & 255)));
  const root = cids[0]!;
  const having = async () => {
    const out = [];
    for (const d of others) if (!net.off.has(d.addr) && (await Promise.all(cids.map(c => d.store.hasLocalBlock(c)))).every(Boolean)) out.push(d);
    return out;
  };
  owner.inner.files.index.set(root, { cid: root, sizeBytes: 150_000, timestamp: Date.now(), uploaderPub: owner.pub, public: true });
  const settle = () => new Promise(r => setTimeout(r, 30));
  const publish = async () => {
    await owner.sm.distributeContent(root, owner.pub, owner.app, cids.slice(1));
    await vi.waitFor(() => expect(owner.sm.holderCounts(root).live).toBe(REDUNDANCY_TARGET), { timeout: 20_000 });
    expect(await owner.inner.holderLists.publishDue()).toBe(1);
    await vi.waitFor(async () => { for (const d of await having()) expect((await d.store.getClaims(root))?.claims[0]?.list).toBeDefined(); }, { timeout: 10_000 });
  };
  const hours = async (n: number) => {
    for (let i = 0; i < n; i++) {
      vi.setSystemTime(Date.now() + HOUR);
      for (const d of others) if (!net.off.has(d.addr)) await d.inner.watch.round();
      await settle();
    }
  };
  const restart = async (d: typeof owner) => { d.sm.stop(); return boot(d, d.store, d.saved, [...d.inner.files.index.values()]); };
  return { relay, owner, others, restart, root, cids, having, publish, hours, settle };
}

describe('the timed check between complete devices', () => {
  it('the owner times each of its ten holders once a day; one that lost a part is seen to have less', async () => {
    const w = await world(12);
    await w.publish();
    const held = await w.having(), deps = w.owner.inner.timedCheckDeps, { results } = deps.memory;
    await held[0]!.store.deleteHeld(w.cids[1]!);
    for (let i = 0; i <= TIMED_SWEEPS; i++) {
      vi.setSystemTime(Date.now() + HOUR);
      await runTimedChecks({ ...deps, pauseStandingOf: () => 'serving' });
    }
    expect(new Set(results.map(r => r.pub))).toEqual(new Set(held.map(d => d.pub)));
    expect(results.length).toBeLessThanOrEqual(20);
    // The owner gave its own copy up when the ten were there: nothing to compare the pieces with.
    for (const r of results) {
      expect(r).toMatchObject({ honestWalk: true, compared: 0, wrong: 0, asked: 3, blocks: r.pub === held[0]!.pub ? 2 : 3 });
      expect(r.ms).toBeGreaterThan(0);
    }
  }, 120_000);
});

describe('a drawn person checks holders, between complete devices', () => {
  /** A world with a file on ten devices; `checker` is told by a relay that it is drawn for `holders()`. */
  async function drawn() {
    const kept = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); } });
    const w = await world(12);
    await w.publish();
    vi.setSystemTime((dayOf(Date.now()) + 1) * 24 * HOUR + HOUR);   // early in a day, so nothing here runs past it
    const held = await w.having(), checker = held[0]!, results: CheckResult[] = [], gave: string[] = [];
    const rest = held.slice(1, 4);
    const seat = (holder: string, to = checker.pub, day = dayOf(Date.now())) => signSeat({ network: 'testnet', day, holder, checker: to, person: to }, TEST_ATTESTERS[0]!);
    const relay = { seats: () => rest.map(h => seat(h.pub)) as unknown[] };
    checker.sm.setSeatsTransport({
      seats: async (ask) => { expect(verify(ask.sig, mySeatsPayload('testnet', ask.pub, ask.ts), checker.pub)).toBe(true); return [relay.seats(), 'junk', [null, { day: 1 }]]; },
      report: async (r) => { results.push(parseResult(structuredClone(r), 'testnet')!); },
    });
    const deps = (checker.inner.dayChecker as unknown as { deps: DayCheckDeps }).deps, number = deps.number;
    Object.assign(deps, { random: () => 0, number: (s: Parameters<typeof number>[0], me: string) => { gave.push(s.holder); return number(s, me); } });
    const lay = async () => { for (const d of held) await d.inner.dayShelf.round(); };
    return { ...w, held, rest, checker, results, gave, relay, seat, lay, deps };
  }

  it('each holder signs one shelf a day and is walked once, with proofs; a restart opens the same shelf again', async () => {
    const w = await drawn(), day = dayOf(Date.now());
    expect(await w.checker.inner.dayChecker.round()).toBe(0);            // no shelf laid yet: asked again later, no number given
    expect(w.gave).toEqual([]);
    await w.lay();
    const roots = w.rest.map(d => d.inner.dayShelf.signedOn(day)!);
    expect(roots.map(r => r.root)).toEqual(roots.map(r => ({ hash: r.root.hash, people: 1, bytes: 150_000 })));
    expect(new Set(roots.map(r => r.root.hash)).size).toBe(3);           // each hides the names in its own way
    const again = await w.restart(w.rest[0]!);
    await again.inner.dayShelf.round();
    expect(again.inner.dayShelf.signedOn(day)).toEqual(roots[0]);

    expect(await w.checker.inner.dayChecker.round()).toBe(3);
    expect(w.results.map(r => [r.holder, r.verdict, r.why])).toEqual(w.rest.map(h => [h.pub, 'pass', '']));
    expect(w.results.map(r => r.shelf)).toEqual(roots.map(r => r.root.hash));
    vi.setSystemTime(Date.now() + HOUR);
    expect(await w.checker.inner.dayChecker.round()).toBe(0);
    expect(w.gave).toHaveLength(3);
  }, 120_000);

  it('a holder that lost a part of what it signed for does not pass, and gets no second number, also not after the checker restarted', async () => {
    const w = await drawn(), [loser] = w.rest;
    await w.lay();
    await loser!.store.deleteHeld(w.cids[1]!);
    w.relay.seats = () => [w.seat(loser!.pub)];
    expect(await w.checker.inner.dayChecker.round()).toBe(1);
    expect(w.results.map(r => [r.verdict, r.why])).toEqual([['nothing', 'no answer']]);
    vi.setSystemTime(Date.now() + HOUR);
    await loser!.inner.dayShelf.round();
    expect(loser!.inner.dayShelf.signedOn(dayOf(Date.now()))!.root.bytes).toBe(150_000);   // no new shelf that day
    expect(await w.checker.inner.dayChecker.round()).toBe(0);
    vi.setSystemTime(Date.now() + 24 * HOUR);
    await loser!.inner.dayShelf.round();
    expect(loser!.inner.dayShelf.signedOn(dayOf(Date.now()))!.root.bytes).toBe(100_000);
    expect(await w.checker.inner.dayChecker.round()).toBe(1);
    expect(w.results.at(-1)!.verdict).toBe('pass');
  }, 120_000);

  it('is walked once for each person a day, whoever asks how often, and its proof names no file', async () => {
    const w = await drawn(), [h] = w.rest, shelf = h!.inner.dayShelf;
    await w.lay();
    const q = { seat: w.seat(h!.pub), to: h!.addr, ts: Date.now() }, ask = { ...q, sig: signStorageMsg(dayAskPayload(q), w.checker.app) };
    const [one, two] = [(await shelf.admit(ask))!, (await shelf.admit(ask))!], pi = w.deps.number(one.tell, w.checker.pub);
    const read = async (cid: string, a: number, b: number) => (await h!.store.localRange(cid, a, b)) as Uint8Array;
    const walked = (await one.walk(pi, read, () => false))!, text = new TextDecoder('latin1').decode(await walked.proof());
    expect(text).toContain('"block"');
    for (const name of [...w.cids, w.owner.pub]) expect(text).not.toContain(name);
    expect(await two.walk(pi, read, () => false)).toBeUndefined();
    expect(await shelf.admit(ask)).toBeUndefined();
  }, 120_000);

  it('a shelf that cannot be laid again after a restart is not tried hour after hour, and there is no second one that day', async () => {
    const w = await drawn(), [h] = w.rest;
    await w.lay();
    await h!.store.deleteHeld(w.cids[1]!);
    const again = await w.restart(h!), read = vi.spyOn(again.store.notes, 'read');
    await again.inner.dayShelf.round();
    expect(again.inner.dayShelf.signedOn(dayOf(Date.now()))).toBeUndefined();
    const n = read.mock.calls.length;
    await again.inner.dayShelf.round();
    expect(read.mock.calls.length).toBe(n);
  }, 120_000);

  it('answers nobody without a seat of a referee for that checker, this device and this day', async () => {
    const w = await drawn(), [h, other] = w.rest;
    await w.lay();
    const today = dayOf(Date.now()), admit = (seat: object, over: object = {}, by = w.checker) => {
      const q = { seat, to: h!.addr, ts: Date.now(), ...over } as Parameters<typeof dayAskPayload>[0];
      return h!.inner.dayShelf.admit({ ...q, sig: signStorageMsg(dayAskPayload(q), by.app) });
    };
    expect((await admit(w.seat(h!.pub)))?.who).toBe(w.checker.pub);
    const stranger = signSeat({ network: 'testnet', day: today, holder: h!.pub, checker: w.checker.pub, person: w.checker.pub }, { pub: other!.pub, priv: other!.keys.priv });
    for (const [i, bad] of [
      admit(stranger), admit(w.seat(other!.pub)), admit(w.seat(h!.pub, w.checker.pub, today - 1)), admit(w.seat(h!.pub), {}, other!),
      admit(w.seat(h!.pub), { to: other!.addr }), admit(w.seat(h!.pub), { ts: Date.now() - 2 * HOUR }), admit({ ...w.seat(h!.pub), person: other!.pub }),
      h!.inner.dayShelf.admit(null), h!.inner.dayShelf.admit({ seat: 5 }),
    ].entries()) expect(await bad, `${i}`).toBeUndefined();
  }, 120_000);
});

describe('ten complete devices hold a file whose owner is away', () => {
  it('a copy says it is gone: the first stand-in of the owner\'s list takes the file over; the owner, back, counts it without sending it again', async () => {
    const w = await world(15);
    await w.publish();
    const list = w.relay.lists.get(w.root)!, held = await w.having();
    expect(held.map(d => d.pub).sort()).toEqual(list.holders);
    expect(list.standIns).toHaveLength(4);

    net.off.add(w.owner.addr);
    const loser = held[3]!;
    for (const c of w.cids) await loser.store.deleteHeld(c);
    await w.hours(20);
    expect(await w.having()).toHaveLength(9);              // its owner was there today
    await w.hours(6);
    await vi.waitFor(async () => expect(await w.having()).toHaveLength(10), { timeout: 15_000 });
    const took = w.others.find(d => d.pub === list.standIns[0])!;
    expect((await w.having()).map(d => d.pub)).toContain(took.pub);
    await w.hours(30);
    expect(await w.having()).toHaveLength(10);             // and no second one
    expect(w.owner.sm.holderCounts(w.root).ever).toBe(10);

    net.off.delete(w.owner.addr);
    const owner = await w.restart(w.owner), now = () => [...owner.inner.trackedCids.get(w.root)!.confirmedProviders];
    await owner.inner.retryUnconfirmedDistributions();
    for (let i = 0; i < 3; i++) { await runShelfChecks(owner.inner.shelfCheckDeps); await w.settle(); }
    await vi.waitFor(() => { expect(now()).toContain(took.pub); expect(now()).not.toContain(loser.pub); }, { timeout: 20_000 });
    expect(now()).toHaveLength(10);
    expect(await w.having()).toHaveLength(10);
  }, 120_000);

  it('a file its owner deleted from elsewhere is not copied: the relays know, and every holder drops it; nor is one while a relay is silent', async () => {
    const w = await world(13);
    await w.publish();
    net.off.add(w.owner.addr);
    const loser = (await w.having())[0]!;
    for (const c of w.cids) await loser.store.deleteHeld(c);
    w.relay.answers = false;
    await w.hours(30);
    expect(await w.having()).toHaveLength(9);
    w.relay.answers = true;
    w.relay.withdrawnAt = Date.now();
    await w.hours(14);
    expect(await w.having()).toHaveLength(0);
  }, 120_000);

  it('the owner\'s delete reaches a stand-in that took the file over', async () => {
    const w = await world(13);
    await w.publish();
    net.off.add(w.owner.addr);
    const loser = (await w.having())[0]!;
    for (const c of w.cids) await loser.store.deleteHeld(c);
    await w.hours(26);
    const took = w.others.find(d => d.pub === w.relay.lists.get(w.root)!.standIns[0])!, ts = Date.now();
    await vi.waitFor(async () => expect((await w.having()).map(d => d.pub)).toContain(took.pub), { timeout: 15_000 });
    net.off.delete(w.owner.addr);
    await took.sm.onStorageMessage('delete', {
      cids: w.cids, ownerPub: w.owner.pub, timestamp: ts, signature: signStorageMsg(deletePayload('testnet', w.cids, w.owner.pub, ts), w.owner.app),
    });
    expect((await w.having()).map(d => d.pub)).not.toContain(took.pub);
  }, 120_000);
});
