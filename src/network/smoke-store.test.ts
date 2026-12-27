import { describe, it, expect, vi, afterEach } from 'vitest';
import { SmokeStore, stunServersFromBootstrap } from './smoke-store';
import { MAX_CLAIMANTS_PER_CID } from './storage/claims';
import { parseStorageSignal, MAX_STORAGE_MSG_BYTES } from './smoke/storage-channel';
import { DIAL_TIMEOUT_MS } from './smoke/dial-health';
import { PROBE_BYTES } from './smoke/peer-fetch';
import { createBlockHandler } from './smoke/block-server';
import { computeCID } from './smoke/cid';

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
  };
  const store = new SmokeStore('ws://unused');
  Object.assign(store as unknown as Record<string, unknown>, { fs, started: true });
  return { store, files };
}

describe('SmokeStore — who a held copy is held FOR', () => {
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
      opfs: {} as never, onReadReceipt: () => undefined, onBlockPush: () => undefined,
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
      opfs: {} as never, onReadReceipt: () => undefined, onBlockPush: () => undefined,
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
