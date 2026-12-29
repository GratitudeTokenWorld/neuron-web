import { piecesRootOf } from '../smoke/pieces';
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { encodeFileManifest } from '../smoke/manifest-codec';

vi.mock('../node/device', () => ({ getDeviceId: () => 'this-device', getRegionHint: () => undefined, deviceGroupKey: () => undefined }));

import { SmokeStore, type ReadObserver } from '../smoke-store';
import { StorageManager } from '../storage-manager';
import { ReadEconomy } from './economy';
import { answerProviderProof } from './provider-proof';
import { computeCID } from '../smoke/cid';
import { OPFS_WRITE_THRESHOLD, STREAM_CHUNK_SIZE } from '../smoke/manifest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId, engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { testLedger } from '../../ledger/test-ledger';
import type { EngineLedger } from '../../ledger/engine-ledger';
import { deriveCommitment } from '../../engine/core/identity';
import { attestAt } from '../../engine/core/test-identity';
import { STORAGE_EPOCH_MS, type StorageProviderState } from '../../engine/content/provider-ledger';
import {
  settlementPeriodMs, periodIndexAt, GB_BYTES, MINT_MILLI_PER_GB_SERVED, MIN_SETTLE_BYTES,
} from '../../engine/content/storage-settlement';
import type { TrackedCid } from './types';
import { presencePayload } from '../../engine/content/presence';
import { holderListPayload, verifiedHolderLists, type HolderList } from '../../engine/content/holder-list';
import { fileAnnouncePayload } from '../../engine/content/file-index';
import { signStorageMsg, verifyStorageMsg } from '../storage-signing';

/**
 * PROPOSALS D10: an app read — the paths the UI and the API use — reaches the
 * read economy exactly as `StorageManager.retrieve` once did: a served block
 * credits its registered server once per file per cache window, through a
 * reader-signed receipt sent to that server only; reading your own copy, or
 * from yourself, mints nothing; a failed or forged read credits nothing and
 * re-places the file; and real volume settles once per real period (R0).
 *
 * Real SmokeStores (in-memory FS, no OPFS) on a fake smoke transport, real
 * StorageManager/ReadEconomy, real ledgers. Only the wire is faked.
 */

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const MiB = 1024 * 1024;
const PERIOD = settlementPeriodMs(STORAGE_EPOCH_MS);

interface Acct { keys: KeyPair; pub: string }
const accounts = new Map<string, Acct>();
async function acct(): Promise<Acct> {
  const keys = await appKeyPair();
  const a = { keys, pub: engineAccountId(keys.priv) };
  accounts.set(a.pub, a);
  return a;
}

/** Random bytes, each block its own buffer (so a served copy is a view, not a copy). */
function bytesOf(n: number, seed: number): Uint8Array {
  const b = new Uint8Array(n);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < n; i += 4) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; b[i] = x & 0xff; b[i + 1] = (x >>> 8) & 0xff; }
  return b;
}

/** A peer on the fake smoke transport: the blocks it serves, and where receipts sent to it go. */
interface Peer {
  blocks: Map<string, Uint8Array>;
  /** Serve bytes that do not hash to the CID. */
  corrupt?: boolean;
  /** Answer probes, then send one byte a second for ever. */
  trickle?: boolean;
  onReceipt?: (env: unknown) => unknown;
  servedCount: Map<string, number>;
  /** The account really running there: what it proves when asked (S35). */
  account?: Acct;
}

const peers = new Map<string, Peer>();
function peer(addr: string, opts: Partial<Peer> = {}): Peer {
  const p: Peer = { blocks: new Map(), servedCount: new Map(), ...opts };
  peers.set(addr, p);
  return p;
}

/** smoke's `Network.Http.fetch`, routed to the in-memory peers by host. */
const network = {
  Http: {
    fetch: async (url: string, init?: { method?: string; body?: string; headers?: { Range?: string } }) => {
      const m = /^http:\/\/([^:/]+):\d+\/(block\/(.+)|receipt|provider\/(.+))$/.exec(url);
      const p = m ? peers.get(m[1]!) : undefined;
      if (!m || !p) throw new Error(`unreachable ${url}`);
      if (m[2] === 'receipt') {
        const reply = p.onReceipt?.(JSON.parse(init?.body ?? 'null'));
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(reply ?? {}) };
      }
      if (m[4]) {
        const answer = answerProviderProof(m[4], m[1]!, new Map(p.account ? [[p.account.pub, p.account.keys]] : []), () => true);
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(answer) };
      }
      const cid = m[3]!;
      const data = p.blocks.get(cid);
      if (!data) return new Response(null, { status: 404 });
      const out = p.corrupt ? Uint8Array.from(data, (v, i) => (i === 0 ? v ^ 0xff : v)) : data;
      // As block-server.ts answers: a probe gets its range, and counts as served only if that was the whole block.
      const last = /^bytes=0-(\d+)$/.exec(init?.headers?.Range ?? '');
      const n = last ? Math.min(Number(last[1]) + 1, out.byteLength) : out.byteLength;
      if (n === out.byteLength) p.servedCount.set(cid, (p.servedCount.get(cid) ?? 0) + 1);
      if (p.trickle && !last) {
        let timer: ReturnType<typeof setInterval>;
        return new Response(new ReadableStream<Uint8Array>({
          start(c) { timer = setInterval(() => c.enqueue(new Uint8Array(1)), 1_000); }, cancel() { clearInterval(timer); },
        }), { status: 200 });
      }
      return new Response(out.slice(0, n), last
        ? { status: 206, headers: { 'Content-Range': `bytes 0-${n - 1}/${out.byteLength}` } } : { status: 200 });
    },
  },
};

/** A started SmokeStore over an in-memory FS (OPFS unavailable: every call a miss, as in Node). */
function memoryStore(): { store: SmokeStore; files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  const fs = {
    exists: async (p: string) => files.has(p),
    read: async (p: string) => { const f = files.get(p); if (!f) throw new Error(`ENOENT ${p}`); return f; },
    write: async (p: string, d: Uint8Array) => { files.set(p, d); },
    delete: async (p: string) => { files.delete(p); },
  };
  const store = new SmokeStore('ws://unused');
  Object.assign(store as unknown as Record<string, unknown>, { fs, started: true, network });
  return { store, files };
}

/** Put a block on a peer; its CID. */
async function serve(p: Peer, bytes: Uint8Array): Promise<string> {
  const cid = await computeCID(bytes);
  p.blocks.set(cid, bytes);
  return cid;
}

/** A public small file on a peer: manifest + content. */
async function publicFile(p: Peer, bytes: Uint8Array): Promise<{ root: string; content: string }> {
  const content = await serve(p, bytes);
  const manifest = encodeFileManifest({
    mimeType: 'application/octet-stream', size: bytes.byteLength, encrypted: false, timestamp: 1, contentCid: content, contentPieces: await piecesRootOf(bytes),
  });
  return { root: await serve(p, manifest), content };
}

/** A public chunked (streamed) file on a peer, with the chunk list as given. */
async function chunkedFile(p: Peer, chunks: Uint8Array[], order?: number[]): Promise<{ root: string; chunkCids: string[] }> {
  const cids = await Promise.all(chunks.map(c => serve(p, c)));
  const listed = await Promise.all((order ?? cids.map((_, i) => i)).map(async i => ({ cid: cids[i]!, size: chunks[i]!.byteLength, pieces: await piecesRootOf(chunks[i]!) })));
  const size = listed.reduce((s, c) => s + c.size, 0);
  const manifest = encodeFileManifest({ mimeType: 'video/mp4', size, encrypted: false, timestamp: 1, streamChunks: listed });
  return { root: await serve(p, manifest), chunkCids: cids };
}

/** A registered provider as a reader learns it from the archives (discovered, not a held chain). */
function discovered(pub: string, smokeAddr: string): StorageProviderState {
  return {
    pub, deviceId: `dev-${pub.slice(0, 6)}`, registeredAt: Date.now(), capacityGB: 100,
    lastActualStoredBytes: 0, smokeAddr, avgLatencyMs: 0, spotCheckPassRate: 1, score: 1, discovered: true,
  };
}

/** A reading device: its own store, ledger and StorageManager, with the read observer wired as `start()` wires it. */
function readerDevice(local: Acct[], known: Array<{ pub: string; addr: string }>, ledger: EngineLedger = testLedger()) {
  const { store, files } = memoryStore();
  ledger.setDiscoveredProviders(known.map(k => discovered(k.pub, k.addr)));
  const localKeys = new Map(local.map(a => [a.pub, a.keys]));
  const sm = new StorageManager(ledger, { saveTrackedCid: () => {} } as never, store, localKeys);
  const obs = (sm as unknown as { readObserver(): ReadObserver }).readObserver();
  const events = { blocks: [] as Array<{ root: string; cid: string; servedBy?: string }>, files: [] as string[], failed: [] as string[] };
  store.readObserver = {
    sourcesFor: (root, cid) => obs.sourcesFor(root, cid),
    blockRead: (r) => { events.blocks.push({ root: r.root, cid: r.cid, servedBy: r.servedBy }); obs.blockRead(r); },
    fileRead: (root, ms, bytes) => { events.files.push(root); obs.fileRead(root, ms, bytes); },
    readFailed: (root) => { events.failed.push(root); obs.readFailed(root); },
    listedFor: (root) => obs.listedFor!(root),
    listedFailed: (root, addr) => obs.listedFailed!(root, addr),
    listedServed: (root, addr) => obs.listedServed!(root, addr),
  };
  for (const k of known) {
    store.addPeerFallback(k.addr);
    const p = peers.get(k.addr);
    if (p) p.account ??= accounts.get(k.pub);
  }
  return { store, files, sm, ledger, events };
}

/** A provider's receiving side: its real ReadEconomy, on its own ledger. */
function providerEconomy(p: Acct, ledger: EngineLedger, own: Peer): ReadEconomy {
  const e = new ReadEconomy({
    localKeys: new Map([[p.pub, p.keys]]),
    ledger,
    store: { sendReadReceipt: async () => undefined },
    providerBySmokeAddr: () => undefined,
  });
  own.onReceipt = (env) => e.acceptReadReceipt(env);
  own.account = p;
  return e;
}

/** Receipts a peer was sent, by reader, newest last. */
function receiptsTo(p: Peer): Array<{ reader: string; provider: string; bytesTotal: number; readsTotal: number }> {
  const got: Array<{ reader: string; provider: string; bytesTotal: number; readsTotal: number }> = [];
  const inner = p.onReceipt;
  p.onReceipt = (env) => { got.push((env as { receipt: typeof got[number] }).receipt); return inner?.(env); };
  return got;
}

/** Receipts are sent unawaited, off the read path: let them land. */
const settle = () => new Promise(r => setTimeout(r, 20));

async function drain(stream: ReadableStream<Uint8Array>): Promise<number> {
  const r = stream.getReader();
  let n = 0;
  for (;;) { const { done, value } = await r.read(); if (done) return n; n += value.byteLength; }
}

async function openAccount(ledger: EngineLedger, a: Acct, name: string): Promise<void> {
  const nullifier = `nid-${name}`;
  await ledger.openAccount(a.pub, engineKeysFromAppPrivate(a.keys.priv), {
    nullifier, attestations: attestAt(a.pub, deriveCommitment(nullifier, a.pub)),
  });
}

let P: Acct, R: Acct, R2: Acct, R3: Acct;
beforeAll(async () => { [P, R, R2, R3] = await Promise.all([acct(), acct(), acct(), acct()]); }, 60_000);

function quiet(): void {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
}
const logged = (re: RegExp) => [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.warn).mock.calls]
  .map(c => c.map(String).join(' ')).filter(l => re.test(l));

describe('D10 — every app read path reports to the read economy', () => {
  it('a file read from a provider credits it once per block; a repeat read in the window is a local hit and credits nothing', async () => {
    quiet();
    const p = peer('prov-a');
    const got = receiptsTo(p);
    const f = await publicFile(p, bytesOf(300_000, 1));
    const { store, events } = readerDevice([R], [{ pub: P.pub, addr: 'prov-a' }]);

    const first = await store.retrieveAuto(f.root);
    await settle();
    expect(first?.data.byteLength).toBe(300_000);
    // Both blocks came from the provider and each is credited once, in one
    // cumulative receipt per read, signed by the reader, sent to that peer only.
    expect(events.blocks.map(b => b.servedBy)).toEqual(['prov-a', 'prov-a']);
    expect(got).toHaveLength(2);
    expect(got.every(r => r.reader === R.pub && r.provider === P.pub)).toBe(true);
    const manifestBytes = p.blocks.get(f.root)!.byteLength;
    expect(got.at(-1)!.bytesTotal).toBe(300_000 + manifestBytes);
    expect(got.at(-1)!.readsTotal).toBe(2);
    expect(events.files).toEqual([f.root]);                     // demand: one read of the file

    // Read again, same window: served from our own copy — no server, no receipt.
    const again = await store.retrieveAuto(f.root);
    await settle();
    expect(again?.data.byteLength).toBe(300_000);
    expect(events.blocks.slice(2).map(b => b.servedBy)).toEqual([undefined, undefined]);
    expect(got).toHaveLength(2);
    expect(events.files).toEqual([f.root, f.root]);             // still demand
  });

  it('a private file (retrieveAuto with keys) and the API\'s JSON/text reads report the same way', async () => {
    quiet();
    const p = peer('prov-b');
    const got = receiptsTo(p);
    // The publisher's store makes the encrypted blocks; the provider serves them.
    const { store: pub, files } = memoryStore();
    const { cid: root } = await pub.storeWithMeta(bytesOf(50_000, 2), { mimeType: 'image/png', name: 'x.png' }, R.keys);
    for (const [path, data] of files) if (path.startsWith('/blocks/')) p.blocks.set(path.slice('/blocks/'.length), data);
    const jsonCid = await pub.storeJSON({ hello: 'world' }, R.keys);
    p.blocks.set(jsonCid, files.get(`/blocks/${jsonCid}`)!);

    // The owner reads its own released file back on a new device.
    const { store, events } = readerDevice([R], [{ pub: P.pub, addr: 'prov-b' }]);
    const r = await store.retrieveAuto(root, R.keys);
    expect(r?.wasEncrypted).toBe(true);
    expect(await store.retrieveJSON(jsonCid, R.keys)).toEqual({ hello: 'world' });
    await settle();
    expect(events.blocks.map(b => b.servedBy)).toEqual(['prov-b', 'prov-b', 'prov-b']);
    expect(got).toHaveLength(3);
    expect(events.files).toEqual([root, jsonCid]);
  });

  it('a stream stays a stream: a chunk is fetched only when pulled, each reported under its file; demand counts the stream once', async () => {
    quiet();
    const p = peer('prov-c');
    const got = receiptsTo(p);
    const chunks = [0, 1, 2, 3].map(i => bytesOf(256 * 1024, 10 + i));
    const f = await chunkedFile(p, chunks);
    const { store, events } = readerDevice([R], [{ pub: P.pub, addr: 'prov-c' }]);

    const s = await store.retrieveStream(f.root);
    const reader = s!.stream.getReader();
    await reader.read();
    // Only the manifest and the first chunk have been fetched — nothing is buffered ahead.
    expect([...p.servedCount.keys()]).toEqual([f.root, f.chunkCids[0]]);
    for (;;) { const { done } = await reader.read(); if (done) break; }
    await settle();
    expect(events.blocks.map(b => b.root)).toEqual(Array(5).fill(f.root));
    expect(events.files).toEqual([f.root]);
    expect(got.at(-1)!.bytesTotal).toBe(4 * 256 * 1024 + p.blocks.get(f.root)!.byteLength);
  });

  it('a seek is not a new read: the range reader counts demand only from byte 0', async () => {
    quiet();
    const p = peer('prov-d');
    const chunks = [0, 1].map(i => bytesOf(STREAM_CHUNK_SIZE, 20 + i));
    const f = await chunkedFile(p, chunks);
    const { store, events } = readerDevice([R], [{ pub: P.pub, addr: 'prov-d' }]);
    // The streaming Service Worker's ranges (stream-sw.ts → getChunkBytes): play, then two seeks.
    await store.getChunkBytes(f.root, 0, 1000);
    await store.getChunkBytes(f.root, 9 * MiB, 10 * MiB);
    await store.getChunkBytes(f.root, 1 * MiB, 2 * MiB);
    expect(events.files).toEqual([f.root]);
    expect(events.blocks.map(b => [b.root, b.cid])).toEqual([
      [f.root, f.root], [f.root, f.chunkCids[0]],
      [f.root, f.root], [f.root, f.chunkCids[1]],
      [f.root, f.root], [f.root, f.chunkCids[0]],
    ]);
  });

  it('an availability check earns for the manifest it fetched but is no demand', async () => {
    quiet();
    const p = peer('prov-e');
    const got = receiptsTo(p);
    const f = await publicFile(p, bytesOf(10_000, 3));
    const { store, events } = readerDevice([R], [{ pub: P.pub, addr: 'prov-e' }]);
    const avail = await store.checkAvailability(f.root, R.keys);
    await settle();
    expect(avail.meta).toBeDefined();
    expect(avail.available).toBe(false);                        // content not HERE yet
    expect(events.files).toEqual([]);
    expect(events.failed).toEqual([]);                          // not here is not a failure
    expect(got).toHaveLength(1);
  });

  it('a read asks the file\'s known holders first', async () => {
    quiet();
    const p = peer('prov-f');
    const f = await publicFile(p, bytesOf(1_000, 4));
    // Known to the reader only as a holder of THIS file (routing), not as a fallback.
    const { store, sm } = readerDevice([R], []);
    (sm as unknown as { ledger: EngineLedger }).ledger.setDiscoveredProviders([discovered(P.pub, 'prov-f')]);
    vi.spyOn(sm, 'getCidSmokeAddrs').mockImplementation((cid) => (cid === f.root ? ['prov-f'] : []));
    expect((await store.retrieveAuto(f.root))?.data.byteLength).toBe(1_000);
  });
});

describe('D10 — what must not mint', () => {
  it('self-serve: a provider whose key is on this device is never credited — not even by another local account', async () => {
    quiet();
    const p = peer('self');
    const got = receiptsTo(p);
    const f = await publicFile(p, bytesOf(100_000, 5));
    // The provider's own account, on a second device, alongside another account.
    const { store, events } = readerDevice([R, P], [{ pub: P.pub, addr: 'self' }]);
    expect((await store.retrieveAuto(f.root))?.data.byteLength).toBe(100_000);
    await settle();
    expect(events.blocks.map(b => b.servedBy)).toEqual(['self', 'self']);
    expect(got).toEqual([]);
  });

  it('reading your own cached copy credits nothing', async () => {
    quiet();
    const p = peer('prov-g');
    const got = receiptsTo(p);
    const f = await publicFile(p, bytesOf(20_000, 6));
    const { store, files, events } = readerDevice([R], [{ pub: P.pub, addr: 'prov-g' }]);
    for (const cid of [f.root, f.content]) files.set(`/blocks/${cid}`, p.blocks.get(cid)!);
    await store.retrieveAuto(f.root);
    await settle();
    expect(p.servedCount.size).toBe(0);
    expect(events.blocks.every(b => b.servedBy === undefined)).toBe(true);
    expect(got).toEqual([]);
  });

  it('a mesh peer that is not a registered provider serves for free', async () => {
    quiet();
    const p = peer('cache-peer');
    const got = receiptsTo(p);
    const f = await publicFile(p, bytesOf(20_000, 7));
    const { store, events } = readerDevice([R], []);
    store.addPeerFallback('cache-peer');
    await store.retrieveAuto(f.root);
    await settle();
    expect(events.blocks.map(b => b.servedBy)).toEqual(['cache-peer', 'cache-peer']);
    expect(got).toEqual([]);
  });

  it('bad bytes: the forging server is not credited, the read fails, and the owner re-places the file at once', async () => {
    quiet();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const bad = peer('forger', { corrupt: true });
    const got = receiptsTo(bad);
    const f = await publicFile(bad, bytesOf(20_000, 8));
    const { store, sm, events } = readerDevice([R], [{ pub: P.pub, addr: 'forger' }]);
    // This device owns the file and tracks it.
    (sm as unknown as { track(cid: string, e: TrackedCid): void }).track(f.root, {
      ownerPub: R.pub, confirmedProviders: new Set([P.pub]), additionalCids: [f.content], lastDistributed: Date.now(),
    });
    const repair = vi.spyOn(sm as unknown as { retryUnconfirmedDistributions(): Promise<void> }, 'retryUnconfirmedDistributions')
      .mockResolvedValue(undefined);

    expect(await store.retrieveAuto(f.root)).toBeUndefined();
    expect(await store.retrieveAuto(f.root)).toBeUndefined();   // the user tries again
    expect(events.blocks).toEqual([]);
    expect(events.failed).toHaveLength(2);
    expect(new Set(events.failed)).toEqual(new Set([f.root]));
    expect(logged(/Read failed for .* repairing now/)).not.toHaveLength(0);
    // However many attempts failed, ONE repair pass runs.
    vi.advanceTimersByTime(1_000);
    expect(repair).toHaveBeenCalledTimes(1);
    expect(got).toEqual([]);
  });

  it('a forging server racing an honest one: the read succeeds and only the honest server is credited', async () => {
    quiet();
    const bad = peer('forger-2', { corrupt: true });
    const good = peer('honest');
    const gotBad = receiptsTo(bad);
    const gotGood = receiptsTo(good);
    const f = await publicFile(good, bytesOf(30_000, 9));
    for (const [c, d] of good.blocks) bad.blocks.set(c, d);
    const { store, events } = readerDevice([R], [{ pub: P.pub, addr: 'forger-2' }, { pub: R2.pub, addr: 'honest' }]);
    expect((await store.retrieveAuto(f.root))?.data.byteLength).toBe(30_000);
    await settle();
    expect(events.blocks.map(b => b.servedBy)).toEqual(['honest', 'honest']);
    expect(gotBad).toEqual([]);
    expect(gotGood.at(-1)!.provider).toBe(R2.pub);
  });

  it('a manifest naming one chunk 100 times pays for that chunk once', async () => {
    quiet();
    const p = peer('prov-h');
    const got = receiptsTo(p);
    const chunk = bytesOf(64 * 1024, 11);
    const f = await chunkedFile(p, [chunk], Array(100).fill(0));
    const { store } = readerDevice([R], [{ pub: P.pub, addr: 'prov-h' }]);
    const s = await store.retrieveStream(f.root);
    expect(await drain(s!.stream)).toBe(100 * 64 * 1024);
    await settle();
    expect(p.servedCount.get(f.chunkCids[0]!)).toBe(1);
    expect(got.at(-1)!.bytesTotal).toBe(64 * 1024 + p.blocks.get(f.root)!.byteLength);
  });

  it('re-fetching a block the reader could not keep earns NOTHING after the first read in the window (#69 exactly)', async () => {
    // Blocks ≥ OPFS_WRITE_THRESHOLD go to OPFS; where OPFS is unavailable the
    // copy is not kept and every read refetches (also a colluder clearing its
    // cache). DECISIONS 2026-12-20: one paid read per file per reader per
    // window — the 11 re-fetches are served but credit nothing (the former
    // geometric ½ taper paid up to 2× the file here).
    quiet();
    const p = peer('prov-i');
    const got = receiptsTo(p);
    const big = bytesOf(OPFS_WRITE_THRESHOLD, 12);
    const cid = await serve(p, big);
    const { store } = readerDevice([R], [{ pub: P.pub, addr: 'prov-i' }]);
    for (let i = 0; i < 12; i++) await store.retrieve(cid);
    await settle();
    expect(p.servedCount.get(cid)).toBe(12);
    // Denominated independently of read-credit.ts: the file's own byte length.
    expect(got.length).toBeGreaterThan(0);
    expect(Math.max(...got.map(r => r.bytesTotal))).toBe(big.byteLength);
  });
});

describe('D10 — credit goes to the provider that proves the address, not the one that claims it (ARCHITECTURE §13 S35)', () => {
  // Any registered provider can sign a presence beacon naming ANOTHER peer's smoke address (beacons are public).
  it('an honest provider keeps its credit when another key claims its address', async () => {
    quiet();
    const honest = peer('honest-h');
    const econ = providerEconomy(R2, testLedger(), honest);
    const got = receiptsTo(honest);
    const f = await publicFile(honest, bytesOf(20_000, 13));
    // The impostor's record is learned first — discovery order is the archive's.
    const { store } = readerDevice([R], [{ pub: R3.pub, addr: 'honest-h' }, { pub: R2.pub, addr: 'honest-h' }]);
    await store.retrieveAuto(f.root);
    await settle();
    expect(got.length).toBeGreaterThan(0);
    expect(got.every(r => r.provider === R2.pub)).toBe(true);
    expect(econ.pendingCount(R2.pub)).toBe(1);
  });

  it('an impostor nobody can see through earns no credit and no liveness when the honest key is unknown to the reader', async () => {
    quiet();
    const honest = peer('honest-only', { account: R2 });
    const got = receiptsTo(honest);
    const f = await publicFile(honest, bytesOf(20_000, 14));
    const { store, ledger } = readerDevice([R], [{ pub: R3.pub, addr: 'honest-only' }]);
    const seen = vi.spyOn(ledger.providerLedger.liveness, 'record');
    await store.retrieveAuto(f.root);
    await settle();
    expect(got).toEqual([]);
    expect(seen.mock.calls.filter(c => c[0] === R3.pub)).toEqual([]);
  });

  it('reading many blocks from one address asks for its proof once', async () => {
    quiet();
    const p = peer('prov-once');
    providerEconomy(R2, testLedger(), p);
    const asked = vi.spyOn(network.Http, 'fetch');
    const { store } = readerDevice([R], [{ pub: R2.pub, addr: 'prov-once' }]);
    for (const seed of [21, 22, 23]) await store.retrieveAuto((await publicFile(p, bytesOf(9_000, seed))).root);
    await settle();
    expect(asked.mock.calls.filter(c => c[0].includes('/provider/'))).toHaveLength(1);
  });
});

describe('D10 + R0 — real reads settle once per real period, for exactly what was read', () => {
  /** Pin the clock near the end of the current period, past every account's slot. */
  function endOfPeriod(): number {
    const p = periodIndexAt(Date.now(), PERIOD);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime((p + 1) * PERIOD - 1);
    return p;
  }

  it('three readers stream from one provider; it settles once, a stranger agrees, the readers\' chains record nothing, and the next period pays only the delta', async () => {
    quiet();
    const provLedger = testLedger();
    await openAccount(provLedger, P, 'provider');
    expect((await provLedger.createStorageRegister(P.pub, 100, engineKeysFromAppPrivate(P.keys.priv), 'dev-p')).error).toBeUndefined();
    const own = peer('prov-r0');
    const econ = providerEconomy(P, provLedger, own);
    const got = receiptsTo(own);

    // One reader is a full account on its own ledger; reading must not touch its chain.
    const r1Ledger = testLedger();
    await openAccount(r1Ledger, R, 'reader-1');
    const r1Head = r1Ledger.getAccountHead(R.pub)!.hash;
    const readers = [
      readerDevice([R], [{ pub: P.pub, addr: 'prov-r0' }], r1Ledger),
      readerDevice([R2], [{ pub: P.pub, addr: 'prov-r0' }]),
      readerDevice([R3], [{ pub: P.pub, addr: 'prov-r0' }]),
    ];

    // Enough volume to be worth a settlement: 3 × 24 MiB > MIN_SETTLE_BYTES.
    const fileA = await chunkedFile(own, Array.from({ length: 8 }, (_, i) => bytesOf(3 * MiB, 100 + i)));
    const manifestA = own.blocks.get(fileA.root)!.byteLength;
    for (const r of readers) {
      expect(await drain((await r.store.retrieveStream(fileA.root))!.stream)).toBe(24 * MiB);
      expect(await drain((await r.store.retrieveStream(fileA.root))!.stream)).toBe(24 * MiB);  // re-read: local
    }
    await settle();
    expect(got).toHaveLength(3 * 9);                             // one receipt per served block, none for re-reads
    const perReader = 24 * MiB + manifestA;
    expect(3 * perReader).toBeGreaterThan(MIN_SETTLE_BYTES);
    expect(econ.pendingCount(P.pub)).toBe(3);

    const period = endOfPeriod();
    const before = provLedger.getAccountChain(P.pub).length;
    await econ.settleIfDue();
    await econ.settleIfDue();                                     // same period: nothing more
    const chain = provLedger.getAccountChain(P.pub);
    expect(chain.length).toBe(before + 1);
    const block = chain.at(-1)!;
    expect(block.type).toBe('storage-settle');
    expect(block.storage?.periodIndex).toBe(period);
    // Through the rate, never a magic number (DECISIONS → D7).
    expect(Number(block.amount)).toBe(Math.floor(3 * perReader * MINT_MILLI_PER_GB_SERVED / GB_BYTES));
    expect(econ.pendingCount(P.pub)).toBe(0);

    // A node that saw none of it accepts the chain and derives the same balance.
    const stranger = testLedger();
    for (const b of chain) expect(stranger.addBlock(b).success).toBe(true);
    expect(stranger.getAccountBalance(P.pub)).toBe(provLedger.getAccountBalance(P.pub));
    // Reading is free to the reader: its chain is where it was.
    expect(r1Ledger.getAccountHead(R.pub)!.hash).toBe(r1Head);
    expect(r1Ledger.getAccountChain(R.pub)).toHaveLength(1);

    // Next period, a second file: only the delta is paid, again exactly once.
    // (Only Date is faked, so the receipts' timers still run.)
    vi.setSystemTime((period + 2) * PERIOD - 1);
    const fileB = await chunkedFile(own, Array.from({ length: 8 }, (_, i) => bytesOf(3 * MiB, 200 + i)));
    const manifestB = own.blocks.get(fileB.root)!.byteLength;
    for (const r of readers) await drain((await r.store.retrieveStream(fileB.root))!.stream);
    await settle();
    await econ.settleIfDue();
    await econ.settleIfDue();
    const chain2 = provLedger.getAccountChain(P.pub);
    expect(chain2.length).toBe(before + 2);
    expect(Number(chain2.at(-1)!.amount)).toBe(Math.floor(3 * (24 * MiB + manifestB) * MINT_MILLI_PER_GB_SERVED / GB_BYTES));
    const stranger2 = testLedger();
    for (const b of chain2) expect(stranger2.addBlock(b).success).toBe(true);
  }, 120_000);
});

describe('D32 (a) — a reader finds a file\'s holders from the list its owner signed (S63)', () => {
  const id = (n: number) => '02' + n.toString(16).padStart(64, 'a');
  let H: Acct[];
  beforeAll(async () => { H = await Promise.all(Array.from({ length: 10 }, () => acct())); }, 60_000);

  const beacon = (a: Acct, smokeAddr: string, signer = a) => {
    const b = { pub: a.pub, smokeAddr, ts: Date.now() };
    return { beacon: b, signature: signStorageMsg(presencePayload(b), signer.keys) };
  };
  /** The owner's list as a reader has it after the relays' answer: verified beside the owner's record. */
  async function listed(owner: Acct, cid: string, holders: string[], standIns: string[] = []): Promise<HolderList[]> {
    const l = { cid, owner: owner.pub, timestamp: Date.now(), holders: [...holders].sort(), standIns, parts: '0'.repeat(64) };
    const rec = { cid, sizeBytes: 1, uploaderPub: owner.pub, timestamp: l.timestamp - 1 };
    const lists = await verifiedHolderLists(
      [{ ...l, signature: signStorageMsg(holderListPayload(l, 'testnet'), owner.keys) }],
      [{ ...rec, signature: signStorageMsg(fileAnnouncePayload(rec), owner.keys) }], cid, 'testnet',
      (p, pub, sig) => verifyStorageMsg(sig, p, pub));
    expect(lists).toHaveLength(1);
    return lists;
  }
  /** A reader that knows 40 providers (the last 8 heard from have no copy), none of them a holder. */
  function stranger(tag: string, beacons: unknown[] = []) {
    const known = Array.from({ length: 40 }, (_, i) => ({ pub: id(i), addr: `${tag}-other-${i}` }));
    const asked = new Map<string, number>();
    for (const k of known) peer(k.addr);
    const r = readerDevice([R], known);
    r.sm.setPresenceTransport({
      post: async () => {},
      fetch: async (pubs) => (beacons as ReturnType<typeof beacon>[]).filter(b => pubs.includes(b.beacon.pub)),
    });
    const http = (r.store as unknown as { network: typeof network }).network.Http;
    Object.assign(r.store as unknown as Record<string, unknown>, { network: { Http: { fetch: (url: string, init?: object) => {
      const m = /^http:\/\/([^:/]+):\d+\/block\//.exec(url);
      if (m) asked.set(m[1]!, (asked.get(m[1]!) ?? 0) + 1);
      return http.fetch(url, init);
    } } } });
    return { ...r, asked };
  }

  it('without the list the read fails among 40 providers; with it a listed holder serves', async () => {
    quiet();
    const p = peer('find-h0');
    const f = await publicFile(p, bytesOf(100_000, 70));
    for (const h of [1, 2]) peers.set(`find-h${h}`, { ...p, servedCount: new Map() });
    const s = stranger('find', H.slice(0, 3).map((h, i) => beacon(h, `find-h${i}`)));
    await expect(s.store.retrieve(f.root)).rejects.toThrow();

    await s.sm.learnSources(f.root, [], await listed(P, f.root, H.slice(0, 3).map(h => h.pub)));
    const got = await s.store.retrieveAuto(f.root);
    expect(got?.data).toEqual(bytesOf(100_000, 70));
    for (const b of s.events.blocks) expect(b.servedBy).toMatch(/^find-h/);
  });

  it('with its holders gone, a stand-in that took the file over is found; with three there, stand-ins are left alone', async () => {
    quiet();
    const took = peer('stood-h3'), f = await publicFile(took, bytesOf(50_000, 75));
    const s = stranger('stood', [beacon(H[3]!, 'stood-h3')]);
    await s.sm.learnSources(f.root, [], await listed(P, f.root, H.slice(0, 3).map(h => h.pub), [H[3]!.pub]));
    expect((await s.store.retrieveAuto(f.root))?.data).toEqual(bytesOf(50_000, 75));

    const all = stranger('there', H.slice(0, 4).map((h, i) => beacon(h, `there-h${i}`)));
    for (let i = 0; i < 4; i++) peer(`there-h${i}`, { blocks: took.blocks });
    await all.sm.learnSources(f.root, [], await listed(P, f.root, H.slice(0, 3).map(h => h.pub), [H[3]!.pub]));
    expect((all.sm as unknown as { readObserver(): { listedFor(root: string): { addrs: string[] } } }).readObserver().listedFor(f.root).addrs)
      .not.toContain('there-h3');
  });

  it('a wholly false list costs probes, not the read: today\'s sources still serve it', async () => {
    quiet();
    const s = stranger('lie', H.map((h, i) => beacon(h, `lie-h${i}`)));
    const real = peers.get('lie-other-39')!;
    const f = await publicFile(real, bytesOf(100_000, 71));
    H.forEach((_, i) => peer(`lie-h${i}`, i % 2 ? { blocks: real.blocks, corrupt: true } : {}));   // 404, or wrong bytes
    await s.sm.learnSources(f.root, [], await listed(P, f.root, H.map(h => h.pub)));
    expect((await s.store.retrieveAuto(f.root))?.data).toEqual(bytesOf(100_000, 71));
    expect(s.events.blocks.map(b => b.servedBy)).toEqual(['lie-other-39', 'lie-other-39']);
  });

  it('a holder that no longer has the file is probed once, not once per chunk', async () => {
    quiet();
    const good = peer('chunk-h0');
    const f = await chunkedFile(good, Array.from({ length: 20 }, (_, i) => bytesOf(2_000, 80 + i)));
    peer('chunk-h1');
    const s = stranger('chunk', [beacon(H[0]!, 'chunk-h0'), beacon(H[1]!, 'chunk-h1')]);
    await s.sm.learnSources(f.root, [], await listed(P, f.root, [H[0]!.pub, H[1]!.pub]));
    await drain((await s.store.retrieveStream(f.root))!.stream);
    expect(s.asked.get('chunk-h1')).toBe(1);
    expect(s.asked.get('chunk-h0')).toBe(21);
  });

  it('listed holders that trickle delay a file once, not once per chunk', async () => {
    quiet();
    const s = stranger('drip', H.map((h, i) => beacon(h, `drip-h${i}`)));
    const real = peers.get('drip-other-39')!;
    const f = await chunkedFile(real, Array.from({ length: 4 }, (_, i) => bytesOf(40_000, 110 + i)));
    H.forEach((_, i) => peer(`drip-h${i}`, { blocks: real.blocks, trickle: true }));
    await s.sm.learnSources(f.root, [], await listed(P, f.root, H.map(h => h.pub)));
    const t0 = Date.now();
    await drain((await s.store.retrieveStream(f.root))!.stream);
    expect(Date.now() - t0).toBeLessThan(5_000);
  }, 60_000);

  it('many keys naming one victim cost it one request per file, and it joins no other read', async () => {
    quiet();
    const s = stranger('aim', H.map(h => beacon(h, 'aim-victim')));
    peer('aim-victim');
    const f = await publicFile(peers.get('aim-other-39')!, bytesOf(5_000, 72));
    const other = await publicFile(peers.get('aim-other-39')!, bytesOf(5_000, 73));
    await s.sm.learnSources(f.root, [], await listed(P, f.root, H.map(h => h.pub)));
    await s.store.retrieveAuto(f.root);
    await s.store.retrieveAuto(other.root);
    expect(s.asked.get('aim-victim')).toBe(1);
    expect(s.store.getAllPeerFallbacks()).not.toContain('aim-victim');
  });

  it('a listed key is dialled only at an address it signed itself: none without a beacon, none from a forged one', async () => {
    quiet();
    const s = stranger('forge', [beacon(H[0]!, 'forge-victim', H[1]!)]);
    peer('forge-victim');
    const f = await publicFile(peers.get('forge-other-39')!, bytesOf(5_000, 74));
    await s.sm.learnSources(f.root, [], await listed(P, f.root, [H[0]!.pub, H[2]!.pub]));
    await s.store.retrieveAuto(f.root);
    expect(s.asked.has('forge-victim')).toBe(false);
  });
});
