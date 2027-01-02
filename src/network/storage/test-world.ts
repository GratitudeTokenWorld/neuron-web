/**
 * Test-only: complete devices in one process — the real StorageManager, SmokeStore, block server, signalling and signatures. Faked: smoke's
 * WebRTC (unless `net.real`) and its file system, the relays' answers, and the clock. Import it before anything of `src/network`.
 */

import { afterEach, expect, vi } from 'vitest';

const net = vi.hoisted(() => ({
  /** Address → that device's block server. */
  servers: new Map<string, (req: Request) => Promise<Response>>(),
  off: new Set<string>(),
  /** Set before {@link world}, after installRtcGlobals: devices reach each other over smoke's own WebRTC connections. */
  real: false,
  /** Address → ends that device's connections, when they are real. */
  hangUp: new Map<string, () => void>(),
}));
vi.mock('../node/device', () => ({ getDeviceId: () => 'this-device', getRegionHint: () => undefined, deviceGroupKey: () => undefined }));
vi.mock('@sinclair/smoke', async load => { const smoke = await load<typeof import('@sinclair/smoke')>(); return {
  Network: class {
    Hub; Http; WebRtc = { terminate: async () => {} };
    constructor({ hub }: { hub: { address(): Promise<string>; receive(cb: () => void): void } }) {
      if (net.real) {
        const real = new smoke.Network({ hub: hub as never });
        void hub.address().then(a => net.hangUp.set(a, () => real.dispose()));
        return real as never;
      }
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
}; });

import { SmokeStore } from '../smoke-store';
import { encodeFileManifest } from '../smoke/manifest-codec';
import { piecesRootOf } from '../smoke/pieces';
import { StorageManager } from '../storage-manager';
import { generateKeyPair as appKeyPair } from '../../core/crypto';
import { engineAccountId, engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { testLedger } from '../../ledger/test-ledger';
import { createOpenBlock } from '../../engine/core/block';
import { blockToBase64 } from '../../engine/core/block-codec';
import { AccountAccumulator } from '../../engine/core/accumulator';
import { deriveCommitment } from '../../engine/core/identity';
import { attestAt } from '../../engine/core/test-identity';
import { sign } from '../../engine/core/keys';
import { presencePayload } from '../../engine/content/presence';
import { REDUNDANCY_TARGET } from '../../engine/content/custody';
import type { HolderList } from '../../engine/content/holder-list';
import type { FileIndexRecord } from '../node-records';
import type { GossipSubAdapter } from '../smoke-store';
import type { TrackedCid } from './types';
import { type ShelfCheckDeps } from './shelf-checks';
import type { DayShelfKeeper } from './day-shelf';
import type { FillerKeeper } from './filler-keeper';
import type { DayChecker } from './day-checks';
import type { OwnCheck } from './own-check';
import type { OwnerLines } from './owner-lines';
import { type TimedCheckDeps } from './timed-checks';

export { net };
export const HOUR = 3_600_000;
const stops: Array<() => void> = [];
afterEach(() => { for (const s of stops.splice(0)) s(); for (const end of net.hangUp.values()) end(); net.hangUp.clear(); net.servers.clear(); net.off.clear(); net.real = false; vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

export type Inner = {
  files: { index: Map<string, FileIndexRecord> }; holderLists: { publishDue(): Promise<number> }; watch: { round(): Promise<number> };
  intakes: { given: Map<string, { bytes: number }> }; dayShelf: DayShelfKeeper; freeShelf: DayShelfKeeper; dayChecker: DayChecker; ownerLines: OwnerLines; ownCheck: OwnCheck; freeCheck: OwnCheck; filler: FillerKeeper; fillerCheck: OwnCheck; shelfCheckDeps: ShelfCheckDeps; timedCheckDeps: TimedCheckDeps; trackedCids: Map<string, TrackedCid>; standIn: { deps: { graceMs?: number } }; lastPresenceAsk: number; presence: { accept(raw: unknown): boolean }; retryUnconfirmedDistributions(): Promise<void>;
};

export type World = Awaited<ReturnType<typeof world>>;
export async function world(size: number, partBytes = 75_000) {
  // Always eight in the evening: a test that goes on to the next day must not come 25 hours later because it was started at midnight.
  vi.useFakeTimers({ toFake: ['Date'], now: Math.floor(Date.now() / (24 * HOUR)) * 24 * HOUR + 20 * HOUR });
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
  const chunks = [];
  for (let i = 0; i < 2; i++) {
    const part = new Uint8Array(partBytes).map((_, j) => (j * (i + 3)) & 255), cid = await owner.store.store(part);
    chunks.push({ cid, size: part.length, pieces: await piecesRootOf(part) });
  }
  const manifest = encodeFileManifest({ mimeType: 'video/mp4', size: 2 * partBytes, encrypted: false, timestamp: 1, streamChunks: chunks });
  const root = await owner.store.store(manifest), bytes = 2 * partBytes + manifest.length;
  cids.push(root, ...chunks.map(c => c.cid));
  const having = async () => {
    const out = [];
    for (const d of others) if (!net.off.has(d.addr) && (await Promise.all(cids.map(c => d.store.hasLocalBlock(c)))).every(Boolean)) out.push(d);
    return out;
  };
  owner.inner.files.index.set(root, { cid: root, sizeBytes: 2 * partBytes, timestamp: Date.now(), uploaderPub: owner.pub, public: true });
  const settle = () => new Promise(r => setTimeout(r, 30));
  const publish = async () => {
    await owner.sm.distributeContent(root, owner.pub, owner.app, cids.slice(1));
    await vi.waitFor(() => expect(owner.sm.holderCounts(root).live).toBe(REDUNDANCY_TARGET), { timeout: 20_000 });
    expect(await owner.inner.holderLists.publishDue()).toBe(1);
    // Whom it names: one asked beside them, whose answer came after the tenth, may have the file and is on no list.
    const { holders } = relay.lists.get(root)!;
    await vi.waitFor(async () => { for (const d of others.filter(o => holders.includes(o.pub))) expect((await d.store.getClaims(root))?.claims[0]?.list).toBeDefined(); }, { timeout: 40_000 });
  };
  const hours = async (n: number) => {
    for (let i = 0; i < n; i++) {
      vi.setSystemTime(Date.now() + HOUR);
      for (const d of others) if (!net.off.has(d.addr)) await d.inner.watch.round();
      await settle();
    }
  };
  const restart = async (d: typeof owner, index = [...d.inner.files.index.values()]) => { d.sm.stop(); return boot(d, d.store, d.saved, index); };
  return { relay, people, owner, others, restart, root, cids, bytes, having, publish, hours, settle };
}

