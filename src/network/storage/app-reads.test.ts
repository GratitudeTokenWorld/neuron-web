import { piecesRootOf } from '../smoke/pieces';
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { encodeFileManifest } from '../smoke/manifest-codec';

vi.mock('../node/device', () => ({ getDeviceId: () => 'this-device', getRegionHint: () => undefined, deviceGroupKey: () => undefined }));

import { SmokeStore, type ReadObserver } from '../smoke-store';
import { StorageManager } from '../storage-manager';
import { answerProviderProof } from './provider-proof';
import { computeCID } from '../smoke/cid';
import { OPFS_WRITE_THRESHOLD, STREAM_CHUNK_SIZE } from '../smoke/manifest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId, engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { testLedger } from '../../ledger/test-ledger';
import type { EngineLedger } from '../../ledger/engine-ledger';
import { deriveCommitment } from '../../engine/core/identity';
import { attestAt } from '../../engine/core/test-identity';
import type { StorageProviderState } from '../../engine/content/provider-ledger';
import type { TrackedCid } from './types';
import { presencePayload } from '../../engine/content/presence';
import { holderListPayload, verifiedHolderLists, type HolderList } from '../../engine/content/holder-list';
import { fileAnnouncePayload } from '../../engine/content/file-index';
import { signStorageMsg, verifyStorageMsg } from '../storage-signing';

/**
 * Every app read (the paths the UI and the API use) reports the same way: a block a registered holder served says that
 * holder is alive, if it proved the address; reading your own copy, or from yourself, says nothing; a failed or forged
 * read says nothing and re-places the file. Nothing is paid for a read (DECISIONS 2026-12-27).
 *
 * Real SmokeStores (in-memory FS, no OPFS) on a fake smoke transport, real StorageManager, real ledgers.
 */

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const MiB = 1024 * 1024;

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

/** A peer on the fake smoke transport: the blocks it serves. */
interface Peer {
  blocks: Map<string, Uint8Array>;
  /** Serve bytes that do not hash to the CID. */
  corrupt?: boolean;
  /** Answer probes, then send one byte a second for ever. */
  trickle?: boolean;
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
    fetch: async (url: string, init?: { headers?: { Range?: string } }) => {
      const m = /^http:\/\/([^:/]+):\d+\/(block\/(.+)|provider\/(.+))$/.exec(url);
      const p = m ? peers.get(m[1]!) : undefined;
      if (!m || !p) throw new Error(`unreachable ${url}`);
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
    readdir: async (dir: string) => [...files.keys()].filter(p => p.startsWith(`${dir}/`)).map(p => p.slice(dir.length + 1)),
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
  const seen: string[] = [], record = ledger.providerLedger.liveness.record.bind(ledger.providerLedger.liveness);
  vi.spyOn(ledger.providerLedger.liveness, 'record').mockImplementation((pub, ok, ...rest) => { if (ok) seen.push(pub); return record(pub, ok, ...rest); });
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
  return { store, files, sm, ledger, events, seen };
}

/** What a read says of its server is noted unawaited, off the read path: let it land. */
const settle = () => new Promise(r => setTimeout(r, 20));

async function drain(stream: ReadableStream<Uint8Array>): Promise<number> {
  const r = stream.getReader();
  let n = 0;
  for (;;) { const { done, value } = await r.read(); if (done) return n; n += value.byteLength; }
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

describe('every app read path reports', () => {
  it('a file read from a provider says it is alive, once per block; a repeat read is a local hit and says nothing', async () => {
    quiet();
    const p = peer('prov-a');
    const f = await publicFile(p, bytesOf(300_000, 1));
    const { store, events, seen } = readerDevice([R], [{ pub: P.pub, addr: 'prov-a' }]);

    const first = await store.retrieveAuto(f.root);
    await settle();
    expect(first?.data.byteLength).toBe(300_000);
    expect(events.blocks.map(b => b.servedBy)).toEqual(['prov-a', 'prov-a']);
    expect(seen).toEqual([P.pub, P.pub]);
    expect(events.files).toEqual([f.root]);                     // demand: one read of the file

    // Read again: served from our own copy, so nobody served it.
    const again = await store.retrieveAuto(f.root);
    await settle();
    expect(again?.data.byteLength).toBe(300_000);
    expect(events.blocks.slice(2).map(b => b.servedBy)).toEqual([undefined, undefined]);
    expect(seen).toHaveLength(2);
    expect(events.files).toEqual([f.root, f.root]);             // still demand
  });

  it('a private file (retrieveAuto with keys) and the API\'s JSON/text reads report the same way', async () => {
    quiet();
    const p = peer('prov-b');
    // The publisher's store makes the encrypted blocks; the provider serves them.
    const { store: pub, files } = memoryStore();
    const { cid: root } = await pub.storeWithMeta(bytesOf(50_000, 2), { mimeType: 'image/png', name: 'x.png' }, R.keys);
    for (const [path, data] of files) if (path.startsWith('/blocks/')) p.blocks.set(path.slice('/blocks/'.length), data);
    const jsonCid = await pub.storeJSON({ hello: 'world' }, R.keys);
    p.blocks.set(jsonCid, files.get(`/blocks/${jsonCid}`)!);

    // The owner reads its own released file back on a new device.
    const { store, events, seen } = readerDevice([R], [{ pub: P.pub, addr: 'prov-b' }]);
    const r = await store.retrieveAuto(root, R.keys);
    expect(r?.wasEncrypted).toBe(true);
    expect(await store.retrieveJSON(jsonCid, R.keys)).toEqual({ hello: 'world' });
    await settle();
    expect(events.blocks.map(b => b.servedBy)).toEqual(['prov-b', 'prov-b', 'prov-b']);
    expect(seen).toEqual([P.pub, P.pub, P.pub]);
    expect(events.files).toEqual([root, jsonCid]);
  });

  it('a stream stays a stream: a chunk is fetched only when pulled, each reported under its file; demand counts the stream once', async () => {
    quiet();
    const p = peer('prov-c');
    const chunks = [0, 1, 2, 3].map(i => bytesOf(256 * 1024, 10 + i));
    const f = await chunkedFile(p, chunks);
    const { store, events, seen } = readerDevice([R], [{ pub: P.pub, addr: 'prov-c' }]);

    const s = await store.retrieveStream(f.root);
    const reader = s!.stream.getReader();
    await reader.read();
    // Only the manifest and the first chunk have been fetched — nothing is buffered ahead.
    expect([...p.servedCount.keys()]).toEqual([f.root, f.chunkCids[0]]);
    for (;;) { const { done } = await reader.read(); if (done) break; }
    await settle();
    expect(events.blocks.map(b => b.root)).toEqual(Array(5).fill(f.root));
    expect(events.files).toEqual([f.root]);
    expect(seen).toHaveLength(5);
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

  it('an availability check hears from the server of the manifest but is no demand', async () => {
    quiet();
    const p = peer('prov-e');
    const f = await publicFile(p, bytesOf(10_000, 3));
    const { store, events, seen } = readerDevice([R], [{ pub: P.pub, addr: 'prov-e' }]);
    const avail = await store.checkAvailability(f.root, R.keys);
    await settle();
    expect(avail.meta).toBeDefined();
    expect(avail.available).toBe(false);                        // content not HERE yet
    expect(events.files).toEqual([]);
    expect(events.failed).toEqual([]);                          // not here is not a failure
    expect(seen).toEqual([P.pub]);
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

describe('what says nothing of a holder', () => {
  it('self-serve: a provider whose key is on this device says nothing of it: this device is no witness of itself', async () => {
    quiet();
    const p = peer('self');
    const f = await publicFile(p, bytesOf(100_000, 5));
    // The provider's own account, on a second device, alongside another account.
    const { store, events, seen } = readerDevice([R, P], [{ pub: P.pub, addr: 'self' }]);
    expect((await store.retrieveAuto(f.root))?.data.byteLength).toBe(100_000);
    await settle();
    expect(events.blocks.map(b => b.servedBy)).toEqual(['self', 'self']);
    expect(seen).toEqual([]);
  });

  it('reading your own cached copy says nothing', async () => {
    quiet();
    const p = peer('prov-g');
    const f = await publicFile(p, bytesOf(20_000, 6));
    const { store, files, events, seen } = readerDevice([R], [{ pub: P.pub, addr: 'prov-g' }]);
    for (const cid of [f.root, f.content]) files.set(`/blocks/${cid}`, p.blocks.get(cid)!);
    await store.retrieveAuto(f.root);
    await settle();
    expect(p.servedCount.size).toBe(0);
    expect(events.blocks.every(b => b.servedBy === undefined)).toBe(true);
    expect(seen).toEqual([]);
  });

  it('a mesh peer that is not a registered provider is noted nowhere', async () => {
    quiet();
    const p = peer('cache-peer');
    const f = await publicFile(p, bytesOf(20_000, 7));
    const { store, events, seen } = readerDevice([R], []);
    store.addPeerFallback('cache-peer');
    await store.retrieveAuto(f.root);
    await settle();
    expect(events.blocks.map(b => b.servedBy)).toEqual(['cache-peer', 'cache-peer']);
    expect(seen).toEqual([]);
  });

  it('bad bytes: the forging server is not heard as alive, the read fails, and the owner re-places the file at once', async () => {
    quiet();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const bad = peer('forger', { corrupt: true });
    const f = await publicFile(bad, bytesOf(20_000, 8));
    const { store, sm, events, seen } = readerDevice([R], [{ pub: P.pub, addr: 'forger' }]);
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
    expect(seen).toEqual([]);
  });

  it('a forging server racing an honest one: the read succeeds and only the honest server is heard', async () => {
    quiet();
    const bad = peer('forger-2', { corrupt: true });
    const good = peer('honest');
    const f = await publicFile(good, bytesOf(30_000, 9));
    for (const [c, d] of good.blocks) bad.blocks.set(c, d);
    const { store, events, seen } = readerDevice([R], [{ pub: P.pub, addr: 'forger-2' }, { pub: R2.pub, addr: 'honest' }]);
    expect((await store.retrieveAuto(f.root))?.data.byteLength).toBe(30_000);
    await settle();
    expect(events.blocks.map(b => b.servedBy)).toEqual(['honest', 'honest']);
    expect(seen).toEqual([R2.pub, R2.pub]);
  });

  it('a manifest naming one chunk 100 times fetches it once', async () => {
    quiet();
    const p = peer('prov-h');
    const chunk = bytesOf(64 * 1024, 11);
    const f = await chunkedFile(p, [chunk], Array(100).fill(0));
    const { store } = readerDevice([R], [{ pub: P.pub, addr: 'prov-h' }]);
    const s = await store.retrieveStream(f.root);
    expect(await drain(s!.stream)).toBe(100 * 64 * 1024);
    await settle();
    expect(p.servedCount.get(f.chunkCids[0]!)).toBe(1);
  });
});

describe('a read speaks for the provider that proves the address, not the one that claims it (ARCHITECTURE §13 S35)', () => {
  // Any registered provider can sign a presence beacon naming ANOTHER peer's smoke address (beacons are public).
  it('an honest provider is heard when another key claims its address', async () => {
    quiet();
    const honest = peer('honest-h', { account: R2 });
    const f = await publicFile(honest, bytesOf(20_000, 13));
    // The impostor's record is learned first — discovery order is the archive's.
    const { store, seen } = readerDevice([R], [{ pub: R3.pub, addr: 'honest-h' }, { pub: R2.pub, addr: 'honest-h' }]);
    await store.retrieveAuto(f.root);
    await settle();
    expect(seen).toEqual([R2.pub, R2.pub]);
  });

  it('an impostor nobody can see through is not heard as alive when the honest key is unknown to the reader', async () => {
    quiet();
    const honest = peer('honest-only', { account: R2 });
    const f = await publicFile(honest, bytesOf(20_000, 14));
    const { store, seen } = readerDevice([R], [{ pub: R3.pub, addr: 'honest-only' }]);
    await store.retrieveAuto(f.root);
    await settle();
    expect(seen).toEqual([]);
  });

  it('reading many blocks from one address asks for its proof once', async () => {
    quiet();
    const p = peer('prov-once', { account: R2 });
    const asked = vi.spyOn(network.Http, 'fetch');
    const { store } = readerDevice([R], [{ pub: R2.pub, addr: 'prov-once' }]);
    for (const seed of [21, 22, 23]) await store.retrieveAuto((await publicFile(p, bytesOf(9_000, seed))).root);
    await settle();
    expect(asked.mock.calls.filter(c => c[0].includes('/provider/'))).toHaveLength(1);
  });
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
