import { describe, it, expect } from 'vitest';
import { SmokeStore, stunServersFromBootstrap } from './smoke-store';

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
    expect(await store.getCachedMeta('c')).toEqual({ uploaderPub: 'alice', publishedAt: 1_000 });
  });

  it('a later claim by another key never re-assigns the copy — not even a replace naming it as new content', async () => {
    const { store, files } = storeOverMemoryFs();
    files.set('/blocks/c', new Uint8Array([1]));
    await store.cache('c', 1_000, undefined, { uploaderPub: 'bob', publishedAt: 1_000 });
    await store.cache('c', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 5_000 });
    expect(await store.getCachedMeta('c')).toEqual({ uploaderPub: 'bob', publishedAt: 1_000 });
  });

  it('the same owner\'s newer publish raises the persisted time; an older one never lowers it', async () => {
    const { store, files } = storeOverMemoryFs();
    files.set('/blocks/c', new Uint8Array([1]));
    await store.cache('c', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 1_000 });
    await store.recordOwner('c', { uploaderPub: 'alice', publishedAt: 3_000 });
    await store.recordOwner('c', { uploaderPub: 'alice', publishedAt: 2_000 });
    expect(await store.getCachedMeta('c')).toEqual({ uploaderPub: 'alice', publishedAt: 3_000 });
  });

  it('a pushed block is marked held with no owner', async () => {
    const { store } = storeOverMemoryFs();
    await store.markCached('c');
    expect(await store.isCached('c')).toBe(true);
    expect(await store.getCachedMeta('c')).toBeNull();
  });

  it('a deleted copy takes its owner record with it', async () => {
    const { store, files } = storeOverMemoryFs();
    files.set('/blocks/c', new Uint8Array([1]));
    await store.cache('c', 1_000, undefined, { uploaderPub: 'alice', publishedAt: 1_000 });
    Object.assign(store as unknown as Record<string, unknown>, { opfs: { delete: async () => {} } });
    await store.deleteBlock('c');
    expect(await store.getCachedMeta('c')).toBeNull();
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
    expect(await store.getCachedMeta('c-alice')).toEqual({ uploaderPub: 'alice', publishedAt: 1_000 });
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
    expect(await store.getCachedMeta('content')).toEqual({ uploaderPub: 'alice', publishedAt: 3_000 });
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
