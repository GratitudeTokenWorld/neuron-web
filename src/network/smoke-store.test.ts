import { describe, it, expect, vi } from 'vitest';
import { SmokeStore, stunServersFromBootstrap } from './smoke-store';
import { MAX_CLAIMANTS_PER_CID } from './storage/claims';
import { createBlockHandler } from './smoke/block-server';

const claimsOf = async (store: SmokeStore, cid: string) => (await store.getClaims(cid))?.claims;

describe('STUN comes from our own relays, never a third party', () => {
  it('derives stun:<host>:3478 per distinct relay host', () => {
    const servers = stunServersFromBootstrap([
      '/ip4/185.104.183.95/tcp/9090/ws/p2p/12D3KooWA',
      '/ip4/185.104.183.95/tcp/9091/p2p/12D3KooWA',
      '/dns4/relay.example.org/tcp/443/wss/p2p/12D3KooWB',
      '/ip6/2001:db8::1/tcp/9090/ws/p2p/12D3KooWC',
    ]);
    expect(servers).toEqual([{ urls: [
      'stun:185.104.183.95:3478',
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

describe('SmokeStore.sendStorageMessage — straight to the party, no topic (D8)', () => {
  /** A started store whose smoke Http reaches one peer's block server, or none. */
  function sender(fetch: (url: string, init: RequestInit) => Promise<Response>) {
    const store = new SmokeStore('ws://unused');
    Object.assign(store as unknown as Record<string, unknown>, { started: true, network: { Http: { fetch } } });
    return store;
  }

  it('reaches the peer\'s block server at its smoke address, and that server hands {kind, msg} on', async () => {
    const got: Array<[string, unknown]> = [];
    const peer = createBlockHandler({
      fs: {} as never, opfs: {} as never, onReadReceipt: () => undefined, onBlockPush: () => undefined,
      onStorageMessage: () => (k, m) => { got.push([k, m]); },
    });
    const urls: string[] = [];
    const store = sender(async (url, init) => { urls.push(url); return peer(new Request(url, init)); });
    expect(await store.sendStorageMessage('12D3KooWPeer', 'cache', { cid: 'c' })).toBe(true);
    expect(urls).toEqual(['http://12D3KooWPeer:5891/storage-msg']);
    expect(got).toEqual([['cache', { cid: 'c' }]]);
  });

  it('reports a refusal, a failed dial and a hung one as not delivered — never throws', async () => {
    expect(await sender(async () => new Response('no', { status: 403 })).sendStorageMessage('p', 'cache', {})).toBe(false);
    expect(await sender(async () => { throw new Error('dial failed'); }).sendStorageMessage('p', 'cache', {})).toBe(false);
    vi.useFakeTimers();
    try {
      const hung = sender(() => new Promise<Response>(() => {})).sendStorageMessage('p', 'cache', {}, 1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await hung).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});
