import { describe, it, expect, vi, afterEach } from 'vitest';
import { PeerRefusal, SmokeStore, stunServersFromBootstrap } from './smoke-store';
import { MAX_CLAIMANTS_PER_CID } from './storage/claims';
import { parseStorageSignal, MAX_STORAGE_MSG_BYTES } from './smoke/storage-channel';
import { DIAL_TIMEOUT_MS } from './smoke/dial-health';
import { PROBE_BYTES } from './smoke/peer-fetch';
import { BUSY_TRIES } from './smoke/slice-source';
import { createBlockHandler } from './smoke/block-server';
import { computeCID } from './smoke/cid';
import { BlockRefusedError, type LocalBlocks } from './smoke/local-blocks';

const claimsOf = async (store: SmokeStore, cid: string) => (await store.getClaims(cid))?.claims;

describe('STUN comes from our own relays, never a third party', () => {
  it('derives stun:<host>:3478 per distinct relay host', () => {
    const servers = stunServersFromBootstrap([
      '/ip4/185.104.183.235/tcp/9090/ws/p2p/12D3KooWA',
      '/ip4/185.104.183.235/tcp/9091/p2p/12D3KooWA',
      '/dns4/relay.example.org/tcp/443/wss/p2p/12D3KooWB',
      '/ip6/2001:db8::1/tcp/9090/ws/p2p/12D3KooWC',
    ]);
    expect(servers).toEqual([{ urls: [
      'stun:185.104.183.235:3478',
      'stun:relay.example.org:3478',
      'stun:[2001:db8::1]:3478',
    ] }]);
  });

  it('yields nothing rather than a public fallback when no relay is baked', () => {
    expect(stunServersFromBootstrap([])).toEqual([]);
    expect(stunServersFromBootstrap(['/p2p/12D3KooWA', 'garbage'])).toEqual([]);
  });
});

/** The smoke FS as SmokeStore uses it, in memory; OPFS stays unopened (every call a miss). */
function storeOverMemoryFs() {
  const files = new Map<string, Uint8Array>();
  const fs = {
    exists: async (p: string) => files.has(p),
    read: async (p: string) => { const f = files.get(p); if (!f) throw new Error(`ENOENT ${p}`); return f; },
    write: async (p: string, d: Uint8Array) => { files.set(p, d); },
    delete: async (p: string) => { files.delete(p); },
    readdir: async (dir: string) => [...files.keys()].filter(p => p.startsWith(`${dir}/`)).map(p => p.slice(dir.length + 1)),
  };
  const store = new SmokeStore('ws://unused');
  Object.assign(store as unknown as Record<string, unknown>, { fs, started: true });
  return { store, files };
}

describe('SmokeStore — who a held copy is held FOR', () => {
  it('an own upload of 4 MB or more, not chunked, is kept in the smoke FS as before, never OPFS', async () => {
    const { store, files } = storeOverMemoryFs();
    Object.assign(store as unknown as Record<string, unknown>, { writes: { write: async (p: string, d: Uint8Array) => { files.set(p, d); } } });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const cid = await store.store(new Uint8Array(4 * 1024 * 1024 + 7));
    expect(files.has(`/blocks/${cid}`)).toBe(true);
    vi.restoreAllMocks();
  });

  it('caching bytes already here records the signed owner and the publish time it signed', async () => {
    const { store, files } = storeOverMemoryFs();
    files.set('/blocks/c', new Uint8Array([1]));
    await store.cache('c', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 1_000 });
    expect(await store.isCached('c')).toBe(true);
    expect(await claimsOf(store, 'c')).toEqual([{ uploaderPub: 'alice', publishedAt: 1_000 }]);
  });

  it('a later claim by another key joins the claimant set — it neither re-assigns the copy nor is refused (D18)', async () => {
    const { store, files } = storeOverMemoryFs();
    files.set('/blocks/c', new Uint8Array([1]));
    await store.cache('c', 1_000, undefined, { uploaderPub: 'bob', publishedAt: 1_000 });
    await store.cache('c', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 5_000 });
    expect(await claimsOf(store, 'c')).toEqual([
      { uploaderPub: 'bob', publishedAt: 1_000 }, { uploaderPub: 'alice', publishedAt: 5_000 },
    ]);
  });

  it('a claimant\'s release removes only its own claim; the bytes are the caller\'s to delete only with the last', async () => {
    const { store, files } = storeOverMemoryFs();
    files.set('/blocks/c', new Uint8Array([1]));
    await store.cache('c', 1_000, undefined, { uploaderPub: 'bob', publishedAt: 1_000 });
    await store.recordOwner('c', { uploaderPub: 'alice', publishedAt: 2_000 });
    expect(await store.releaseClaim('c', 'mallory')).toBe(false);          // not a claimant: nothing changes
    expect(await store.releaseClaim('c', 'bob')).toBe(false);              // alice still claims it
    expect(await claimsOf(store, 'c')).toEqual([{ uploaderPub: 'alice', publishedAt: 2_000 }]);
    expect(await store.releaseClaim('c', 'alice')).toBe(true);
    expect(await store.getClaims('c')).toBeNull();                         // gone at once: a list on its way finds no claim to join
  });

  it('the set is capped: past MAX_CLAIMANTS_PER_CID a newcomer without an attested open is not recorded', async () => {
    const { store, files } = storeOverMemoryFs();
    files.set('/blocks/c', new Uint8Array([1]));
    for (let i = 0; i < MAX_CLAIMANTS_PER_CID; i++) {
      expect(await store.recordOwner('c', { uploaderPub: `k${i}`, publishedAt: i })).toBe('added');
    }
    expect(await store.recordOwner('c', { uploaderPub: 'late', publishedAt: 99 })).toBe('full');
    expect(await claimsOf(store, 'c')).toHaveLength(MAX_CLAIMANTS_PER_CID);
    expect(await store.recordOwner('c', { uploaderPub: 'human', publishedAt: 99, attested: true })).toBe('displaced');
    expect((await store.getClaims('c'))?.pinned).toBe(true);
  });

  it('the same owner\'s newer publish raises the persisted time; an older one never lowers it', async () => {
    const { store, files } = storeOverMemoryFs();
    files.set('/blocks/c', new Uint8Array([1]));
    await store.cache('c', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 1_000 });
    await store.recordOwner('c', { uploaderPub: 'alice', publishedAt: 3_000 });
    await store.recordOwner('c', { uploaderPub: 'alice', publishedAt: 2_000 });
    expect(await claimsOf(store, 'c')).toEqual([{ uploaderPub: 'alice', publishedAt: 3_000 }]);
  });

  it('a pushed block is marked held with no owner', async () => {
    const { store } = storeOverMemoryFs();
    await store.markCached('c');
    expect(await store.isCached('c')).toBe(true);
    expect(await store.getClaims('c')).toBeNull();
  });

  it('a deleted copy takes its owner record with it', async () => {
    const { store, files } = storeOverMemoryFs();
    files.set('/blocks/c', new Uint8Array([1]));
    await store.cache('c', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 1_000 });
    Object.assign(store as unknown as Record<string, unknown>, { opfs: { delete: async () => {} } });
    await store.deleteBlock('c');
    expect(await store.getClaims('c')).toBeNull();
    expect([...files.keys()]).toEqual([]);
  });
});

describe('SmokeStore — a root\'s delete cascades only to copies held for the root\'s own owner', () => {
  it('deleteBlock leaves a CID its cache group lists but that is held for another owner', async () => {
    // The archive withdrawal sweep (node/withdrawal-sweep.ts) deletes through this cascade.
    const { store, files } = storeOverMemoryFs();
    for (const c of ['m-bob', 'c-bob', 'c-alice']) files.set(`/blocks/${c}`, new Uint8Array([1]));
    await store.cache('c-alice', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 1_000 });
    await store.cache('m-bob', 1_000, undefined, { uploaderPub: 'bob', publishedAt: 2_000 });
    await store.cache('c-bob', 1_000, undefined, { uploaderPub: 'bob', publishedAt: 2_000 });
    await store.saveCacheGroup('m-bob', ['c-bob', 'c-alice']);   // a group written before the intake filtered it
    await store.deleteBlock('m-bob');
    expect(await store.isCached('m-bob')).toBe(false);
    expect(await store.isCached('c-bob')).toBe(false);
    expect(await store.isCached('c-alice')).toBe(true);
    expect(await claimsOf(store, 'c-alice')).toEqual([{ uploaderPub: 'alice', publishedAt: 1_000 }]);
  });

  it('deleteBlock leaves a member another key also claims, even when the root\'s owner claims it too (D18)', async () => {
    const { store, files } = storeOverMemoryFs();
    for (const c of ['m-bob', 'shared']) files.set(`/blocks/${c}`, new Uint8Array([1]));
    await store.cache('m-bob', 1_000, undefined, { uploaderPub: 'bob', publishedAt: 2_000 });
    await store.cache('shared', 1_000, undefined, { uploaderPub: 'bob', publishedAt: 2_000 });
    await store.recordOwner('shared', { uploaderPub: 'alice', publishedAt: 1_000 });   // identical bytes, her own file
    await store.saveCacheGroup('m-bob', ['shared']);
    await store.deleteBlock('m-bob');
    expect(await store.isCached('m-bob')).toBe(false);
    expect(await store.isCached('shared')).toBe(true);
  });

  it('a second claimant\'s cache group is merged into the root\'s, never replacing the first\'s', async () => {
    const { store } = storeOverMemoryFs();
    await store.saveCacheGroup('root', ['a', 'b']);
    await store.saveCacheGroup('root', ['b', 'c']);
    expect((await store.cascadeOf('root')).sort()).toEqual(['a', 'b', 'c']);
  });

  it('deleteBlock spares a member its owner published again after the root — it belongs to a newer file', async () => {
    // F1 = [m1, content] deleted while this holder was offline; F2 = [m2, content]
    // re-published after; the sweep then meets F1's tombstone (no time of its own).
    const { store, files } = storeOverMemoryFs();
    for (const c of ['m1', 'm2', 'content', 'chunk']) files.set(`/blocks/${c}`, new Uint8Array([1]));
    await store.cache('m1', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 1_000 });
    await store.cache('chunk', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 1_000 });
    await store.cache('content', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 1_000 });
    await store.saveCacheGroup('m1', ['content', 'chunk']);
    await store.cache('m2', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 3_000 });
    await store.recordOwner('content', { uploaderPub: 'alice', publishedAt: 3_000 });
    await store.saveCacheGroup('m2', ['content']);
    Object.assign(store as unknown as Record<string, unknown>, { opfs: { delete: async () => {} } });
    await store.deleteBlock('m1');
    expect(await store.isCached('m1')).toBe(false);
    expect(await store.isCached('chunk')).toBe(false);                // published with the root: still reached
    expect(await store.isCached('content')).toBe(true);
    expect(await claimsOf(store, 'content')).toEqual([{ uploaderPub: 'alice', publishedAt: 3_000 }]);
  });

  it('deleteHeld removes one CID and its own index files; cascadeOf names what a root reaches', async () => {
    const { store, files } = storeOverMemoryFs();
    for (const c of ['root', 'sub']) files.set(`/blocks/${c}`, new Uint8Array([1]));
    await store.cache('root', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 1_000 });
    await store.cache('sub', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 1_000 });
    await store.saveCacheGroup('root', ['sub']);
    expect(await store.cascadeOf('root')).toEqual(['sub']);
    await store.deleteHeld('root');
    expect(await store.isCached('root')).toBe(false);
    expect(await store.isCached('sub')).toBe(true);
    expect(await store.cascadeOf('root')).toEqual([]);
  });
});

describe('SmokeStore — a browser with no more room', () => {
  it('says so once a write fails for that reason, and for no other', async () => {
    for (const [error, full] of [[new DOMException('The quota has been exceeded.', 'QuotaExceededError'), 1], [new Error('the file is locked'), 0]] as const) {
      const { store } = storeOverMemoryFs();
      Object.assign(store as unknown as Record<string, unknown>, { writes: { write: async (p: string) => { if (p.startsWith('/blocks/')) throw error; } } });
      store.onDiskFull = vi.fn();
      await expect(store.store(new Uint8Array(9))).rejects.toBe(error);
      expect(store.onDiskFull).toHaveBeenCalledTimes(full);
    }
  });

  it('filler gives way to a file, and only when the disk is full', async () => {
    for (const [error, asked] of [[new DOMException('The quota has been exceeded.', 'QuotaExceededError'), 1], [new Error('the file is locked'), 0]] as const) {
      const { store } = storeOverMemoryFs();
      let full = true;
      Object.assign(store as unknown as Record<string, unknown>, { writes: { write: async (p: string) => { if (p.startsWith('/blocks/') && full) throw error; } } });
      store.giveWay = vi.fn(async () => { full = false; return true; });
      await (asked ? store.store(new Uint8Array(9)) : expect(store.store(new Uint8Array(9))).rejects.toBe(error));
      expect(store.giveWay).toHaveBeenCalledTimes(asked);
    }
  });
});

describe('SmokeStore.sendStorageMessage — to the party, on the signalling channel (D8)', () => {
  function sender(started = true) {
    const sent: Array<{ to: string; data: unknown }> = [];
    const store = new SmokeStore('ws://unused');
    Object.assign(store as unknown as Record<string, unknown>, { started, hub: { send: (m: { to: string; data: unknown }) => sent.push(m) } });
    return { store, sent };
  }

  it('addresses the one peer, as a storage signal the peer\'s channel parses back', async () => {
    const { store, sent } = sender();
    expect(await store.sendStorageMessage('12D3KooWPeer', 'cache', { cid: 'c' })).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('12D3KooWPeer');
    expect(parseStorageSignal(sent[0].data)).toEqual({ kind: 'cache', msg: { cid: 'c' } });
  });

  it('sends nothing past the size cap, or before the store started', async () => {
    const big = sender();
    expect(await big.store.sendStorageMessage('p', 'cache', { pad: 'x'.repeat(MAX_STORAGE_MSG_BYTES) })).toBe(false);
    expect(big.sent).toEqual([]);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const idle = sender(false);
    expect(await idle.store.sendStorageMessage('p', 'cache', {})).toBe(false);
    expect(idle.sent).toEqual([]);
  });
});

/** A started store whose smoke network is `http` + a terminate spy — no WebRTC. */
function storeWith(fetch: (url: string, init?: RequestInit) => Promise<Response>) {
  const store = new SmokeStore('ws://unused');
  const terminate = vi.fn(async (_peer: string) => {});
  const fake = store as unknown as { network: unknown; started: boolean };
  fake.network = { Http: { fetch }, WebRtc: { terminate } };
  fake.started = true;
  return { store, terminate };
}

describe('SmokeStore — what it hands smoke', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('pushes a body smoke can send: a Uint8Array of exactly the block, never an ArrayBuffer', async () => {
    // smoke's fetch throws "Unknown body type" on an ArrayBuffer after the
    // headers went out; the peer then waits for a body and every push timed
    // out ("A timeout occured reading the http response signal", T9 2026-12-20).
    const bodies: unknown[] = [];
    const { store } = storeWith(async (_url, init) => { bodies.push(init?.body); return new Response('OK'); });
    const backing = new Uint8Array([9, 9, 1, 2, 3, 9]);
    await store.pushBlock('peer', 'bafkcid', backing.subarray(2, 5));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toBeInstanceOf(Uint8Array);
    expect([...(bodies[0] as Uint8Array)]).toEqual([1, 2, 3]);
  });

  it('drops a connection that never opens across two dial windows, and only that', async () => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dead = async (url: string): Promise<Response> => {
      throw new Error(`Connection to '${new URL(url).hostname}:5891' timed out`);
    };
    const { store, terminate } = storeWith(dead);
    const probe = () => store.fetchBlockFromProvider('deadpeer', 'bafkcid').catch(() => {});
    await probe();
    await probe();                               // same window: one negotiation
    expect(terminate).not.toHaveBeenCalled();
    vi.setSystemTime(DIAL_TIMEOUT_MS);
    await probe();                               // a window later, still nothing
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledWith('deadpeer');
  });

  it('never drops a connection whose channel opened, however its request ended', async () => {
    vi.useFakeTimers({ now: 0 });
    const { store, terminate } = storeWith(async () => { throw new Error('A timeout occured reading the http response signal'); });
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(i * DIAL_TIMEOUT_MS);
      await store.fetchBlockFromProvider('slowpeer', 'bafkcid').catch(() => {});
    }
    expect(terminate).not.toHaveBeenCalled();
  });
});

describe('SmokeStore.fetchRangeTimed — a calibration throughput sample (D11 large-file half)', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** A provider that takes `dialMs` to answer at all, then streams `size` bytes in 64 KiB frames, `msPerFrame` apart. */
  function slowPeer(opts: { size: number; dialMs: number; msPerFrame: number; honourRange?: boolean }) {
    const asked: Array<string | null> = [];
    const fetch = async (_url: string, init?: RequestInit): Promise<Response> => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? null;
      asked.push(range);
      await new Promise(r => setTimeout(r, opts.dialMs));
      const m = range && opts.honourRange !== false ? /^bytes=0-(\d+)$/.exec(range) : null;
      const n = m ? Math.min(Number(m[1]) + 1, opts.size) : opts.size;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          if (sent >= n) { c.close(); return; }
          await new Promise(r => setTimeout(r, opts.msPerFrame));
          const k = Math.min(65_536, n - sent);
          sent += k;
          c.enqueue(new Uint8Array(k));
        },
      });
      return new Response(body, { status: m ? 206 : 200, headers: m ? { 'Content-Range': `bytes 0-${n - 1}/${opts.size}` } : {} });
    };
    return { asked, ...storeWith(fetch) };
  }

  it('times from the first byte back: a 300 ms dial is not in the sample', async () => {
    const { store, asked } = slowPeer({ size: 8 * 1024 * 1024, dialMs: 300, msPerFrame: 5 });
    const t0 = performance.now();
    const s = await store.fetchRangeTimed('peer', 'bafkcid', 1024 * 1024);
    const wall = performance.now() - t0;
    expect(asked).toEqual(['bytes=0-1048575']);
    expect(s).toMatchObject({ bytes: 1024 * 1024, total: 8 * 1024 * 1024 });
    // 16 frames × 5 ms ≈ 80 ms of body; the whole call took the dial on top.
    expect(wall).toBeGreaterThanOrEqual(300);
    expect(s.bodyMs).toBeLessThan(wall - 250);
    expect(s.bodyMs).toBeGreaterThanOrEqual(16 * 4);
  });

  it('reads no more than it asked for from a provider that ignores Range', async () => {
    const { store } = slowPeer({ size: 8 * 1024 * 1024, dialMs: 0, msPerFrame: 0, honourRange: false });
    const s = await store.fetchRangeTimed('peer', 'bafkcid', 256 * 1024);
    expect(s.bytes).toBe(256 * 1024);
    expect(s.total).toBeUndefined();
  });

  it('reports a block smaller than the sample as what it is, with its size', async () => {
    const { store } = slowPeer({ size: 100_000, dialMs: 0, msPerFrame: 0 });
    expect(await store.fetchRangeTimed('peer', 'bafkcid', 1024 * 1024)).toMatchObject({ bytes: 100_000, total: 100_000 });
  });

  it('is not an app read: nothing reaches the read observer — no receipt, no credit, no demand, no repair', async () => {
    const { store } = slowPeer({ size: 2 * 1024 * 1024, dialMs: 0, msPerFrame: 0 });
    const obs = { sourcesFor: vi.fn(() => []), blockRead: vi.fn(), fileRead: vi.fn(), readFailed: vi.fn() };
    store.readObserver = obs;
    await store.fetchRangeTimed('peer', 'bafkcid', 1024 * 1024);
    expect(obs.blockRead).not.toHaveBeenCalled();
    expect(obs.fileRead).not.toHaveBeenCalled();
    expect(obs.sourcesFor).not.toHaveBeenCalled();
    expect(obs.readFailed).not.toHaveBeenCalled();
  });

  it('a provider that never finishes is a failed sample, not a slow one that hangs the walk', async () => {
    const { store } = slowPeer({ size: 8 * 1024 * 1024, dialMs: 0, msPerFrame: 1_000 });
    await expect(store.fetchRangeTimed('peer', 'bafkcid', 1024 * 1024, 50)).rejects.toThrow(/timeout/);
  });
});

describe('SmokeStore reads a block once, however many peers have it (sim/popular-file.ts)', () => {
  /** Eight peers holding the block, each the REAL block handler; counts the body bytes they send. */
  async function eightHolders(size: number) {
    const block = new Uint8Array(size).map((_, i) => i * 31);
    const cid = await computeCID(block);
    const sent = new Map<string, number>();
    const serve = createBlockHandler({
      fs: { exists: async (p: string) => p === `/blocks/${cid}`, read: async () => block } as never,
      opfs: {} as never, onBlockPush: () => undefined,
    });
    const { store } = storeWith(async (url, init) => {
      const res = await serve(new Request(url, init));
      const body = await res.arrayBuffer();
      const host = new URL(url).hostname;
      sent.set(host, (sent.get(host) ?? 0) + body.byteLength);
      return new Response(body, res);
    });
    const { files, store: over } = storeOverMemoryFs();
    Object.assign(store as unknown as Record<string, unknown>, {
      fs: (over as unknown as { fs: unknown }).fs, writes: { write: async (p: string, d: Uint8Array) => { files.set(p, d); } },
      opfs: { read: async () => undefined, exists: async () => false, write: async () => {} },
    });
    const total = () => [...sent.values()].reduce((a, b) => a + b, 0);
    return { store, cid, block, total, holders: Array.from({ length: 8 }, (_, i) => `h${i}`) };
  }

  it('a 1 MB block costs one download plus eight probes, not eight downloads', async () => {
    const { store, cid, block, total, holders } = await eightHolders(1_000_000);
    const read = await store.retrieveWithSource(cid, 5_000, holders);
    expect(read.data).toEqual(block);
    expect(holders).toContain(read.servedBy);
    expect(total()).toBe(1_000_000 + 8 * PROBE_BYTES);
  });

  it('a holder taking a copy costs its sources one download too', async () => {
    const { store, cid, total, holders } = await eightHolders(1_000_000);
    await store.cache(cid, 5_000, holders[0], undefined, holders.slice(1));
    expect(total()).toBe(1_000_000 + 8 * PROBE_BYTES);
  });

  it('a block no larger than the probe arrives in that one round trip', async () => {
    const { store, cid, block, total, holders } = await eightHolders(PROBE_BYTES);
    expect((await store.retrieveWithSource(cid, 5_000, holders)).data).toEqual(block);
    expect(total()).toBeLessThanOrEqual(8 * PROBE_BYTES);
  });
});

describe('SmokeStore — a read ends at the last byte the peer declared, not when the channel closes', () => {
  /** One holder, the REAL block handler, whose channel close never arrives (Chromium reports it ~200 ms late). */
  async function lateClose(size: number) {
    const block = new Uint8Array(size).map((_, i) => i * 7);
    const cid = await computeCID(block);
    const serve = createBlockHandler({
      fs: { exists: async (p: string) => p === `/blocks/${cid}`, read: async () => block } as never,
      opfs: {} as never, onBlockPush: () => undefined,
    });
    const { store } = storeWith(async (url, init) => {
      const res = await serve(new Request(url, init));
      const bytes = new Uint8Array(await res.arrayBuffer());
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (sent < bytes.byteLength) { c.enqueue(bytes.subarray(sent, sent + 65_536)); sent += 65_536; return; }
          return new Promise(() => {});
        },
      });
      return new Response(body, res);
    });
    const { files, store: over } = storeOverMemoryFs();
    Object.assign(store as unknown as Record<string, unknown>, {
      fs: (over as unknown as { fs: unknown }).fs, writes: { write: async (p: string, d: Uint8Array) => { files.set(p, d); } },
      opfs: { read: async () => undefined, exists: async () => false, write: async () => {} },
    });
    return { store, cid, block };
  }

  it('a probe and a whole 1 MB block both finish without the close', async () => {
    const { store, cid, block } = await lateClose(1_000_000);
    expect((await store.retrieveWithSource(cid, 1_000, ['h0'])).data).toEqual(block);
  });

  it('the spot-check read also ends at the declared length, inside its timeout', async () => {
    const { store, cid, block } = await lateClose(300_000);
    expect(await store.fetchBlockFromProvider('h0', cid, 1_000)).toEqual(block);
  });

  it('only "not found" is a refusal: a server that cannot read its disk now has lost nothing', async () => {
    for (const [status, refused] of [[404, true], [503, false], [500, false]] as const) {
      const { store } = storeWith(async () => new Response('x', { status }));
      const e = await store.fetchBlockFromProvider('h0', 'bafkcid', 1_000).catch((err: unknown) => err);
      expect([status, e instanceof Error, e instanceof PeerRefusal]).toEqual([status, true, refused]);
    }
  });

  it('a busy storer is asked again for a slice, nobody else is, not after the read has ended, and for one of a file\'s slices only', async () => {
    vi.useFakeTimers();
    try {
      const asked: string[] = [], { store } = storeWith(async (url: string) => { asked.push(new URL(url).hostname); return new Response('Busy', { status: 503 }); });
      const files = storeOverMemoryFs();
      Object.assign(store as unknown as Record<string, unknown>, { fs: (files.store as unknown as { fs: unknown }).fs });
      const patience = { left: BUSY_TRIES }, of = { list: 'L', part: 0, number: 1, patience };
      const slice = async (ms: number, p = of) => { asked.length = 0; const r = store.cache('bafkcid', ms, 'storer', undefined, ['other'], p).catch((e: Error) => e); await vi.advanceTimersByTimeAsync(120_000); expect(await r).toBeInstanceOf(Error); return ['storer', 'other'].map(h => asked.filter(a => a === h).length); };
      const [storer, other] = await slice(600_000);
      expect(storer).toBeGreaterThan(BUSY_TRIES);
      expect(other).toBeLessThanOrEqual(2);
      const next = await slice(600_000);
      expect(next[0]).toBeLessThanOrEqual(2);                                  // its patience is used up
      const short = await slice(1_000, { ...of, patience: { left: BUSY_TRIES } });
      expect(short[0]).toBeLessThanOrEqual(3);
    } finally { vi.useRealTimers(); }
  });

  it('a check that times out cuts the peer off, instead of reading on behind its back', async () => {
    let cut = 0;
    const { store } = storeWith(async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}), cancel() { cut++; } })));
    await expect(store.fetchBlockFromProvider('h0', 'bafkcid', 30)).rejects.toThrow('timeout after 30ms');
    await expect(store.fetchRangeFromProvider('h0', 'bafkcid', 0, 16, 30)).rejects.toThrow('timeout after 30ms');
    expect(cut).toBe(2);
  });

  it('a range answer longer than asked is refused', async () => {
    const { store } = storeWith(async () => new Response(new Uint8Array(100), { status: 206 }));
    await expect(store.fetchRangeFromProvider('h0', 'bafkcid', 0, 16, 1_000)).rejects.toThrow('sent over 16 bytes');
  });

  it('a damaged own copy in the small store is gone once a good one is put in its place', async () => {
    const { store, files } = storeOverMemoryFs();
    files.set('/blocks/part', new Uint8Array(3));
    const large = new Map<string, Uint8Array>();
    Object.assign(store as unknown as Record<string, unknown>, {
      opfs: { write: async (c: string, d: Uint8Array) => { large.set(c, d); }, delete: async (c: string) => { large.delete(c); } },
    });
    await store.replaceBlock('part', new Uint8Array([7]));
    expect(files.has('/blocks/part')).toBe(false);
    expect(large.get('part')).toEqual(new Uint8Array([7]));
  });

  it('a 0-byte block is read: the 416 `bytes */0` every server gives its Range is the empty body, still hash-checked', async () => {
    const { store, cid } = await lateClose(0);
    expect((await store.retrieveWithSource(cid, 1_000, ['h0'])).data).toEqual(new Uint8Array(0));
    const { store: liar, cid: other } = await lateClose(1);  // a block that is not empty: its CID refuses the empty body
    (liar as unknown as { network: { Http: { fetch: unknown } } }).network.Http.fetch =
      async () => new Response('', { status: 416, headers: { 'Content-Range': 'bytes */0' } });
    await expect(liar.retrieveWithSource(other, 1_000, ['h0'])).rejects.toThrow(/do not match the CID/);
    expect(await store.fetchBlockFromProvider('h0', cid, 1_000)).toEqual(new Uint8Array(0));
  });
});

describe('SmokeStore — blocks and records given, off a browser', () => {
  afterEach(() => vi.restoreAllMocks());

  /** Blocks in memory that keep their own count, and records in memory: what a server injects. */
  function injected() {
    const held = new Map<string, Uint8Array>();
    const blocks = {
      open: vi.fn(async () => {}),
      has: async (c: string) => held.has(c),
      size: async (c: string) => held.get(c)?.byteLength,
      read: async (c: string) => held.get(c) ?? null,
      write: vi.fn(async (c: string, d: Uint8Array) => { held.set(c, d); }),
      delete: vi.fn(async (c: string) => { held.delete(c); }),
      clear: vi.fn(async () => held.clear()),
      bytesUsed: vi.fn(async () => 1234),
      lease: vi.fn(async (_f: string, cids: readonly string[]) => cids.filter(c => !held.has(c))),
      lapseAll: vi.fn(async () => {}),
    } satisfies LocalBlocks;
    const files = new Map<string, Uint8Array>();
    const records = {
      mkdir: vi.fn(async () => {}),
      exists: async (p: string) => files.has(p),
      read: async (p: string) => files.get(p) ?? new Uint8Array(0),
      write: async (p: string, d: Uint8Array) => { files.set(p, d); },
      delete: async (p: string) => { files.delete(p); },
      readdir: vi.fn(async (dir: string) => [...files.keys()].filter(p => p.startsWith(`${dir}/`)).map(p => p.slice(dir.length + 1))),
      dispose: () => {},
    };
    return { held, blocks, files, records };
  }
  const gossip = { peerId: 'me', networkId: 'testnet', publish: () => {}, subscribe: () => {}, addEventListener: () => {}, removeEventListener: () => {} };

  it('no hub is guessed off a page: start without one and without gossip refuses', async () => {
    await expect(new SmokeStore().start()).rejects.toThrow(/no signalling hub given/);
    expect(() => new SmokeStore({ records: injected().records })).toThrow(/records given without blocks/);
  });

  it('starts on the given records and blocks, never IndexedDB, and every block call goes to them', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // smoke builds a loopback pair at construction; nothing here dials.
    vi.stubGlobal('RTCPeerConnection', class extends EventTarget { close() {} });
    const { held, blocks, files, records } = injected();
    const store = new SmokeStore({ blocks, records });
    await store.start(gossip);
    try {
      expect(blocks.open).toHaveBeenCalledTimes(1);
      expect(records.mkdir).toHaveBeenCalledWith('/cached-meta');
      records.readdir.mockClear();   // start() lists /cached once, to check it against the disk
      const cid = await store.store(new TextEncoder().encode('kept here'));
      expect(blocks.write.mock.calls[0]?.[0]).toBe(cid);
      expect(await store.retrieve(cid)).toEqual(new TextEncoder().encode('kept here'));
      expect(await store.hasLocalBlock(cid)).toBe(true);
      // The count is the backend's: no folder walked.
      expect(await store.storageUsedBytes()).toBe(1234);
      expect(records.readdir).not.toHaveBeenCalled();
      expect(await store.noteLease(cid, [cid, 'bafkreimissing'])).toEqual(['bafkreimissing']);
      await store.noteLapsed();
      expect(blocks.lapseAll).toHaveBeenCalledTimes(1);
      await store.markCached(cid);
      await store.deleteHeld(cid);
      expect(blocks.delete).toHaveBeenCalledWith(cid);
      expect([held.has(cid), files.has(`/cached/${cid}`)]).toEqual([false, false]);
      const filler = { list: async () => ['a', 'b'], drop: vi.fn(async () => {}) };
      Object.assign(store, { filler });
      await store.clearAllContent();
      expect(blocks.clear).toHaveBeenCalledTimes(1);
      expect(filler.drop.mock.calls).toEqual([['a'], ['b']]);
    } finally { await store.stop(); vi.unstubAllGlobals(); }
  });

  it('a loss the blocks report reaches whoever the storage manager set, even one found before it was set', () => {
    const { blocks } = injected();
    const store = new SmokeStore({ blocks });
    const heard: string[][] = [];
    store.onCustodyLost = (f) => heard.push(f);
    (blocks as LocalBlocks).onCustodyLost?.(['root']);
    expect(heard).toEqual([['root']]);
  });

  it('a browser store leases nothing and has nothing to lapse', async () => {
    const store = new SmokeStore('ws://unused');
    Object.assign(store as unknown as Record<string, unknown>, { started: true });
    expect(await store.noteLease('root', ['root'])).toEqual([]);
    await store.noteLapsed();
  });

  /** A store over injected blocks and records, as if started, whose peers answer from `serve`. */
  async function servedBy(block: Uint8Array) {
    const cid = await computeCID(block);
    const serve = createBlockHandler({
      fs: { exists: async (p: string) => p === `/blocks/${cid}`, read: async () => block } as never,
      opfs: {} as never, onBlockPush: () => undefined,
    });
    const t = injected();
    const store = new SmokeStore({ blocks: t.blocks, records: t.records });
    Object.assign(store as unknown as Record<string, unknown>, {
      fs: t.records, started: true,
      network: { Http: { fetch: (url: string, init?: RequestInit) => serve(new Request(url, init)) }, WebRtc: { terminate: async () => {} } },
    });
    return { ...t, store, cid };
  }
  const quiet = () => { for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => {}); };

  it('cache() of bytes not here writes them to the blocks before filing the CID as cached; a refused write files nothing', async () => {
    quiet();
    const block = new Uint8Array(3000).map((_, i) => i);
    const t = await servedBy(block);
    await t.store.cache(t.cid, 5_000, 'h0');
    expect([t.held.get(t.cid), t.files.has(`/cached/${t.cid}`)]).toEqual([block, true]);
    const u = await servedBy(block);
    u.blocks.write.mockRejectedValueOnce(new BlockRefusedError(507, 'no room left'));
    await expect(u.store.cache(u.cid, 5_000, 'h0')).rejects.toThrow('no room left');
    expect(u.files.has(`/cached/${u.cid}`)).toBe(false);
  });

  it('a read this server refuses to keep (full) still returns the verified bytes and blames no peer; so does any other write that fails', async () => {
    quiet();
    const block = new Uint8Array(3000).map((_, i) => i * 3);
    const t = await servedBy(block);
    t.blocks.write.mockRejectedValueOnce(new BlockRefusedError(507, 'no room left'));
    const failed = vi.fn();
    const read = await t.store.retrieveWithSource(t.cid, 5_000, ['h0'], { addrs: ['h0'], failed });
    expect([read.data, read.servedBy, failed.mock.calls]).toEqual([block, 'h0', []]);
    const u = await servedBy(block);
    u.blocks.write.mockRejectedValueOnce(new Error('quota'));
    expect((await u.store.retrieveWithSource(u.cid, 1_000, ['h0'])).data).toEqual(block);
  });

  describe('in a browser, a file only opened', () => {
    /** The browser's blocks have no leases; `room`: what its disk takes before it refuses. */
    async function reader(room = Infinity) {
      quiet();
      const t = await servedBy(new Uint8Array(3000).map((_, i) => i * 7));
      const used = () => [...t.held.values()].reduce((n, d) => n + d.byteLength, 0);
      Object.assign(t.blocks, { lease: undefined, bytesUsed: async () => used() });
      t.blocks.write.mockImplementation(async (c: string, d: Uint8Array) => {
        if (used() + d.byteLength > room) throw new Error('QuotaExceededError');
        t.held.set(c, d);
      });
      const open = () => t.store.retrieveWithSource(t.cid, 5_000, ['h0']);
      return { ...t, open };
    }

    it('takes nothing of the space the device offers, and "clear" removes it', async () => {
      const t = await reader();
      await t.open();
      expect([t.held.has(t.cid), await t.store.storageUsedBytes()]).toEqual([true, 0]);
      await t.store.clearCached();
      expect([t.held.has(t.cid), [...t.files.keys()]]).toEqual([false, []]);
    });

    it('counts from the moment it is held for somebody, and is not cleared as something read', async () => {
      const t = await reader();
      await t.open();
      await t.store.cache(t.cid, 1_000, undefined, { uploaderPub: 'alice', publishedAt: 1 });
      expect([await t.store.storageUsedBytes(), [...t.files.keys()].some(p => p.startsWith('/reads/'))]).toEqual([3000, false]);
    });

    it('gives way to an upload when the browser is full, and a full browser still opens files', async () => {
      const t = await reader(4000);
      await t.open();
      const own = await t.store.store(new Uint8Array(2000));
      expect([t.held.has(own), t.held.has(t.cid), await t.store.storageUsedBytes()]).toEqual([true, false, 2000]);
      expect((await t.open()).data.byteLength).toBe(3000);
      expect([[...t.held.keys()], [...t.files.keys()].some(p => p.startsWith('/reads/'))]).toEqual([[own], false]);
    });

    it('of this account itself is no mere copy: it counts, and no other read pushes it out', async () => {
      const t = await reader();
      t.store.isOwnBlock = () => true;
      await t.open();
      expect([await t.store.storageUsedBytes(), [...t.files.keys()].some(p => p.startsWith('/reads/'))]).toEqual([3000, false]);
    });
  });

  it('getBlock reads the given blocks only; store() writes an own upload as its own', async () => {
    const t = injected();
    const store = new SmokeStore({ blocks: t.blocks, records: t.records });
    Object.assign(store as unknown as Record<string, unknown>, { fs: t.records, started: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const cid = await store.store(new TextEncoder().encode('mine'));
    expect((t.blocks.write.mock.calls as unknown[][]).map(c => [c[0], c[3]])).toEqual([[cid, true]]);
    expect(await store.getBlock(cid)).toEqual(new TextEncoder().encode('mine'));
    expect(await store.getBlock('bafkreiabsent')).toBeNull();
  });

  it('a block gone takes every cached file that reaches it: itself, and each root listing it; others are not told', async () => {
    const t = injected();
    const store = new SmokeStore({ blocks: t.blocks, records: t.records });
    Object.assign(store as unknown as Record<string, unknown>, { fs: t.records, started: true });
    const heard: string[][] = [];
    store.onCustodyLost = f => heard.push(f);
    for (const p of ['/cached/root', '/cached/member', '/cached/lone']) t.files.set(p, new Uint8Array(0));
    t.files.set('/listed-by/member', new TextEncoder().encode(JSON.stringify(['root', 'own-upload'])));
    (t.blocks as LocalBlocks).onBlocksGone!(['member', 'not-cached']);
    await vi.waitFor(() => expect(heard).toEqual([['member', 'root']]));
  });

  describe('a file whose custody was lost', () => {
    const owner = { uploaderPub: 'alice', publishedAt: 1_000 };
    /** Root `r` listing `a` and `g`, all filed for alice; `g`'s bytes are gone, `r` and `a` are here. */
    async function lostFile(counted: string[] = []) {
      const t = injected();
      Object.assign(t.blocks, { counted: (c: string) => counted.includes(c) });
      const store = new SmokeStore({ blocks: t.blocks, records: t.records });
      Object.assign(store as unknown as Record<string, unknown>, { fs: t.records, started: true });
      for (const c of ['r', 'a', 'g']) { await store.markCached(c); await store.recordOwner(c, owner); }
      await store.saveCacheGroup('r', ['a', 'g']);
      t.held.set('r', new Uint8Array([1])); t.held.set('a', new Uint8Array([2]));
      return { ...t, store };
    }

    it('keeps what is left and every record; its root goes, so no check or probe is answered for it', async () => {
      const t = await lostFile();
      await t.store.dropLost('r');
      expect([t.held.has('r'), t.held.has('a')]).toEqual([false, true]);
      // A withdrawal still reaches it all: markers, claims and the root's group stay.
      expect((await t.store.listCached()).sort()).toEqual(['a', 'g', 'r']);
      expect(await t.store.cascadeOf('r', 'alice')).toEqual(['a', 'g']);
      // Filed is not held: a repair fetches what is gone and reuses what is here.
      expect(await Promise.all(['r', 'a', 'g'].map(c => t.store.isCached(c)))).toEqual([false, true, false]);
      await t.store.cache('a', 1_000, undefined, owner);   // no peer to fetch from: it must be here
      await expect(t.store.cache('r', 1_000, undefined, owner)).rejects.toThrow(/not found locally/);
    });

    it('a root a file held whole counts stays', async () => {
      const t = await lostFile(['r']);
      await t.store.dropLost('r');
      expect([t.held.has('r'), t.held.has('a')]).toEqual([true, true]);
    });

    it('its records go with its last block, and a lone block\'s with it', async () => {
      const t = await lostFile();
      await t.store.dropLost('r');
      t.held.delete('a');
      await t.store.dropLost('r');
      expect([...t.files.keys()]).toEqual([]);
      const u = await lostFile();
      await u.store.dropLost('a');
      expect([u.held.has('a'), await u.store.getClaims('a'), u.held.has('r')]).toEqual([false, null, true]);
    });
  });

  it('a server\'s start reports a CID filed as cached whose bytes are gone (lost before a kill); an outage reports nothing', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('RTCPeerConnection', class extends EventTarget { close() {} });
    try {
      for (const outage of [false, true]) {
        const t = injected();
        t.held.set('kept', new Uint8Array(1));
        for (const p of ['/cached/gone', '/cached/kept']) t.files.set(p, new Uint8Array(0));
        // An outage met part-way: what was found missing before it is not reported either.
        if (outage) t.blocks.has = async (c: string) => { if (c === 'gone') return false; throw new Error('disk not there'); };
        const store = new SmokeStore({ blocks: t.blocks, records: t.records });
        const heard: string[][] = [];
        store.onCustodyLost = f => heard.push(f);
        await store.start(gossip);
        await store.stop();
        expect(heard).toEqual(outage ? [] : [['gone']]);
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it('a chunked own upload writes every block as its own, chunks and manifest', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const t = injected();
    const store = new SmokeStore({ blocks: t.blocks, records: t.records });
    Object.assign(store as unknown as Record<string, unknown>, { fs: t.records, started: true });
    await store.storeWithMetaPublic(new Uint8Array(8 * 1024 * 1024 + 1), { name: 'big', mimeType: 'application/octet-stream' });
    expect((t.blocks.write.mock.calls as unknown[][]).map(c => c[3])).toEqual([true, true, true]);
  });

  it('a streamed chunk fetched from a peer is kept here; a server refusing it still streams it', async () => {
    quiet();
    for (const refuse of [false, true]) {
      const t = injected();
      const store = new SmokeStore({ blocks: t.blocks, records: t.records });
      Object.assign(store as unknown as Record<string, unknown>, { fs: t.records, started: true });
      const data = new Uint8Array(8 * 1024 * 1024 + 1);
      data[3] = 7; data[data.length - 1] = 9;
      const { cid } = await store.storeWithMetaPublic(data, { name: 'big', mimeType: 'application/octet-stream' });
      const chunkCids = [...t.held.keys()].filter(c => c !== cid);
      const remote = new Map(chunkCids.map(c => [c, t.held.get(c)!]));
      for (const c of chunkCids) t.held.delete(c);
      const serve = createBlockHandler({
        fs: { exists: async (p: string) => remote.has(p.slice('/blocks/'.length)), read: async (p: string) => remote.get(p.slice('/blocks/'.length))! } as never,
        opfs: {} as never, onBlockPush: () => undefined,
      });
      Object.assign(store as unknown as Record<string, unknown>, {
        network: { Http: { fetch: (url: string, init?: RequestInit) => serve(new Request(url, init)) }, WebRtc: { terminate: async () => {} } },
      });
      store.addPeerFallback('h0');
      t.blocks.write.mockClear();
      if (refuse) t.blocks.write.mockRejectedValue(new BlockRefusedError(507, 'no room left'));
      const got = await store.retrieveStream(cid);
      const out = new Uint8Array(await new Response(got!.stream).arrayBuffer());
      // By hash: toEqual on 8 MB lists every byte, and ran out of a 2 GB heap on Linux.
      expect([out.byteLength, await computeCID(out)]).toEqual([data.byteLength, await computeCID(data)]);
      // Each fetched chunk is offered to the blocks.
      expect([...new Set(t.blocks.write.mock.calls.map(c => c[0]))].sort()).toEqual([...chunkCids].sort());
      expect(chunkCids.every(c => t.held.has(c))).toBe(!refuse);
    }
  }, 120_000);
});
