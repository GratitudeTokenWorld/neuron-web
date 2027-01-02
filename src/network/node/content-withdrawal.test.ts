/**
 * NeuronNode's own withdrawal paths — deleteContent on the owner's node and
 * the archive tombstone sweep — through the real SmokeStore (over an in-memory
 * smoke FS, as in smoke-store.test.ts) and the real StorageManager. Only the
 * transport and the archive query are faked.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';

const archive = vi.hoisted(() => ({ records: [] as unknown[], lists: [] as unknown[], answered: 1, page: undefined as undefined | ((q: FileQuery) => unknown[]) }));

vi.mock('../libp2p-network', async () => {
  const { EventEmitter } = await import('../../core/events');
  class Libp2pNetwork extends EventEmitter {
    running = false;
    getKnownRelays() { return []; }
    recordRelaySeen() {}
    markRelayFailed() {}
    setBlockFilter() {}
    deleteTrackedCid() {}
    saveTrackedCid() {}
    async deleteFileIndexRecord() {}
    async saveFileIndexRecord() {}
  }
  return { Libp2pNetwork, bakedBootstrapAddrs: () => [] };
});

vi.mock('../account-resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account-resolver')>()),
  fetchFileRecords: async (bases: string[], _network: string, query: FileQuery) => {
    if (bases.some(b => b.includes('hung'))) await new Promise(r => setTimeout(r, 5_000));
    return { records: archive.page?.(query) ?? archive.records, lists: archive.lists, answered: archive.answered, archiveTotals: [] };
  },
}));

import { generateKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { signStorageMsg } from '../storage-signing';
import { fileAnnouncePayload, fileRemovePayload, selectFileRecords, type FileQuery, type FileRecord } from '../../engine/content/file-index';
import { holderListPayload } from '../../engine/content/holder-list';
import { presencePayload } from '../../engine/content/presence';
import { NeuronStore } from '../p2p/store';
import { NeuronNode } from '../node';
import { Files } from '../../app/files';

let alice: KeyPair, mallory: KeyPair, alicePub: string, malloryPub: string;
beforeAll(async () => {
  [alice, mallory] = await Promise.all([generateKeyPair(), generateKeyPair()]);
  alicePub = engineAccountId(alice.priv);
  malloryPub = engineAccountId(mallory.priv);
});
afterEach(() => { archive.records = []; archive.lists = []; archive.answered = 1; archive.page = undefined; vi.restoreAllMocks(); vi.useRealTimers(); });

/** A node whose SmokeStore holds `present` as bytes already here (own uploads, or what a holder got). */
function node(present: string[]) {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const files = new Map<string, Uint8Array>();
  for (const c of present) files.set(`/blocks/${c}`, new Uint8Array([1]));
  const fs = {
    exists: async (p: string) => files.has(p),
    read: async (p: string) => { const f = files.get(p); if (!f) throw new Error(`ENOENT ${p}`); return f; },
    write: async (p: string, d: Uint8Array) => { files.set(p, d); },
    delete: async (p: string) => { files.delete(p); },
    readdir: async (dir: string) => [...files.keys()].filter(k => k.startsWith(`${dir}/`)).map(k => k.slice(dir.length + 1)),
  };
  const n = new NeuronNode('testnet');
  Object.assign(n.store as unknown as Record<string, unknown>, { fs, started: true });
  return { n, files };
}

const tombstone = (cid: string, signer: KeyPair, signerPub: string, timestamp: number): FileRecord => ({
  cid, uploaderPub: signerPub, sizeBytes: 1, timestamp, removed: true,
  signature: signStorageMsg(fileRemovePayload(cid, signerPub, timestamp), signer),
});

describe('owner\'s node: a deletion reaches the relays, whoever asked for it', () => {
  it('once', async () => {
    const { n } = node(['m1', 'c', 'm2']);
    const posted: Array<{ cid: string; removed?: boolean }> = [];
    (n.storage as unknown as { net: { publishFileAnnouncement(r: never): void } }).net.publishFileAnnouncement = r => { posted.push(r); };
    await n.deleteContent(['m1', 'c'], alicePub, alice);
    expect(posted.map(r => [r.cid, r.removed])).toEqual([['m1', true]]);
  });
});

describe('owner\'s node: what a deletion leaves written down', () => {
  it('names its owner and waits for an archive, with one time for the request and the record, before any byte goes', async () => {
    const { n, files } = node(['m1', 'c']);
    const inner = n.storage as unknown as { track(cid: string, e: unknown): void; net: { publishFileAnnouncement(r: never): void; saveFileIndexRecord(r: never): Promise<void> } };
    inner.track('m1', { ownerPub: alicePub, confirmedProviders: new Set(), additionalCids: ['c'], lastDistributed: 0, publishedAt: Date.now() + 60_000 });
    const posted: FileRecord[] = [], saved: unknown[] = [], bytes: boolean[] = [];
    inner.net.publishFileAnnouncement = r => { posted.push(r); };
    inner.net.saveFileIndexRecord = async r => { saved.push(r); bytes.push(files.has('/blocks/m1')); };
    const sent = vi.spyOn(n.storage as unknown as { deliver(kind: string, msg: { timestamp: number }, to: unknown): string[] }, 'deliver').mockReturnValue([]);
    await n.deleteContent(['m1', 'c'], alicePub, alice);
    const at = posted[0]!.upTo!;
    expect(saved).toEqual([{ cid: 'm1', uploaderPub: alicePub, sizeBytes: 0, timestamp: expect.any(Number), upTo: at, removed: true, untold: true }]);
    expect(posted[0]!.timestamp).toBeLessThanOrEqual(Date.now());
    expect([bytes, sent.mock.calls.map(c => c[1].timestamp), at > Date.now() + 50_000, n.storage.partsOf('m1')]).toEqual([[true], [at], true, undefined]);
  });

  it('bytes that do not go, for the disk fails or the app is closed, are cleared at the next sync: the deletion itself is done', async () => {
    const { n, files } = node(['m1', 'c', 'd']), here = () => ['m1', 'c', 'd'].filter(c => files.has(`/blocks/${c}`));
    n.localKeys.set(alicePub, alice);
    const inner = n.storage as unknown as { net: { publishFileAnnouncement(r: never): void; saveTrackedCid(t: { cid: string }): void } }, listed: string[] = [];
    inner.net.publishFileAnnouncement = () => {};
    inner.net.saveTrackedCid = t => { listed.push(`${t.cid} ${here().length}`); };
    n.storage.getFileIndex().set('m1', { cid: 'm1', sizeBytes: 1, timestamp: 1_000, uploaderPub: alicePub });
    vi.spyOn(n.store, 'deleteBlock').mockRejectedValueOnce(new Error('EIO'));
    await n.deleteContent(['m1', 'c', 'd'], alicePub, alice);
    // Written down while all of it was still there; one block that fails holds up no other.
    expect([listed, here(), n.storage.getFileIndex().has('m1'), n.storage.partsOf('m1')]).toEqual([['m1 3'], ['m1'], false, ['c', 'd']]);
    await n.syncOwnFiles();
    expect([here(), n.storage.partsOf('m1')]).toEqual([[], undefined]);
  });

  /** The browser's own store over a database that takes a record only while `takes()`. */
  function fullDisk(takes: (here: number) => boolean) {
    const { n, files } = node(['m1', 'c']), disk = new Map<string, Record<string, unknown>>(), posted: Array<Record<string, unknown>> = [];
    n.localKeys.set(alicePub, alice);
    const live = { cid: 'm1', sizeBytes: 1, timestamp: 1_000, uploaderPub: alicePub };
    disk.set('m1', live);
    n.storage.getFileIndex().set('m1', live);
    const inner = n.storage as unknown as { track(cid: string, e: unknown): void; net: Record<string, unknown>; files: { reannounce(): Promise<void> }; commits: { schedule(p: string): void } };
    inner.track('m1', { ownerPub: alicePub, confirmedProviders: new Set(), additionalCids: ['c'], lastDistributed: 0 });
    const store = new NeuronStore('testnet');
    store.db = {
      getAll: async () => [...disk.values()],
      put: async (_table: string, r: { cid: string }) => { if (!takes(files.size)) throw new Error('QuotaExceededError'); disk.set(r.cid, r); },
    } as never;
    Object.assign(inner.net, {
      isRunning: () => true, loadFileIndex: () => store.loadFileIndex(),
      publishFileAnnouncement: (r: Record<string, unknown>) => { posted.push(r); },
      saveFileIndexRecord: (r: never) => store.saveFileIndexRecord(r),
    });
    const schedule = vi.spyOn(inner.commits, 'schedule').mockImplementation(() => {});
    return { n, files, disk, posted, schedule, api: new Files(n), reannounce: () => inner.files.reannounce(), at: () => n.storage.getFileIndex().has('m1') };
  }

  it('a disk too full to take the record takes it once the bytes are gone: the deletion is done', async () => {
    const d = fullDisk(here => here === 0);
    await d.api.remove('m1');
    expect([d.files.size, d.disk.get('m1')?.removed, d.at(), d.n.storage.partsOf('m1'), d.posted.map(r => r.removed)]).toEqual([0, true, false, undefined, [true]]);
  });

  it('a disk that never takes it: the bytes go, the relays hear it, the fee follows, and the file can be deleted again', async () => {
    let takes = false;
    const d = fullDisk(() => takes);
    await expect(d.api.remove('m1')).rejects.toThrow('Quota');
    expect([d.files.size, d.at(), d.posted.map(r => r.removed), d.schedule.mock.calls]).toEqual([0, false, [true], [[alicePub]]]);
    await d.reannounce();                                              // the disk still says that it is there
    expect(d.posted.filter(r => !r.removed)).toEqual([]);
    await expect(d.api.remove('m1')).rejects.toThrow('Quota');         // and not that it is none of this account's
    takes = true;
    await d.api.remove('m1');
    expect(d.disk.get('m1')).toMatchObject({ removed: true, untold: true });
    await expect(d.api.remove('m1')).rejects.toThrow('not one of this account');
  });

  it('or it is written down with the next announcements, unless the file was published again', async () => {
    for (const again of [false, true]) {
      let takes = false;
      const d = fullDisk(() => takes);
      await expect(d.api.remove('m1')).rejects.toThrow('Quota');
      takes = true;
      if (again) await d.n.storage.announceFile('m1', 1, 'a/b', alicePub, alice);
      await d.reannounce();
      expect([d.disk.get('m1')?.removed, d.at()]).toEqual(again ? [undefined, true] : [true, false]);
    }
  });

  it('an app closed while the record is being written finds the rest of its work at the next start', async () => {
    const d = fullDisk(() => true), listed: string[] = [];
    Object.assign((d.n.storage as unknown as { net: object }).net, { saveFileIndexRecord: () => new Promise(() => {}), saveTrackedCid: (t: { cid: string }) => { listed.push(t.cid); } });
    void d.n.deleteContent(['m1', 'c'], alicePub, alice);
    await new Promise(r => setTimeout(r));
    expect([listed, d.posted.length, d.files.size]).toEqual([['m1'], 1, 2]);
  });

  it('closed on a full disk before the bytes are gone: the file is still on the list after the restart, and the rest goes at the sync that hears of the deletion', async () => {
    const d = fullDisk(() => false), rows = new Map<string, Record<string, unknown>>();
    const old = { cid: 'm1', ownerPub: alicePub, confirmedProviders: [], additionalCids: ['c'], lastDistributed: 0 };
    rows.set('m1', old);                                       // from before the disk was full
    /** The browser's store: it takes nothing more, and lets go of what it is told to. */
    const store = () => {
      const s = new NeuronStore('testnet');
      s.db = { getAll: async () => [...rows.values()], put: async () => { throw new Error('QuotaExceededError'); }, delete: async (_: string, k: string) => { rows.delete(k); } } as never;
      return { saveTrackedCid: (r: never) => s.saveTrackedCid(r), loadTrackedCids: () => s.loadTrackedCids(), deleteTrackedCid: (c: string) => s.deleteTrackedCid(c) };
    };
    Object.assign((d.n.storage as unknown as { net: object }).net, store());
    vi.spyOn(d.n.store, 'deleteBlock').mockImplementation(() => new Promise(() => {}));   // the tab closes here
    void d.n.deleteContent(['m1', 'c'], alicePub, alice);
    await new Promise(r => setTimeout(r));
    expect([d.files.size, d.posted.map(r => r.removed), [...rows.values()]]).toEqual([2, [true], [old]]);

    const { n, files } = node(['m1', 'c']);
    n.localKeys.set(alicePub, alice);
    Object.assign((n.storage as unknown as { net: object }).net, store(), { publishFileAnnouncement: () => {}, saveFileIndexRecord: async () => { throw new Error('QuotaExceededError'); } });
    n.storage.getFileIndex().set('m1', { cid: 'm1', sizeBytes: 1, timestamp: 1_000, uploaderPub: alicePub });
    const after = n.storage as unknown as { track(cid: string, t: unknown): void; net: { loadTrackedCids(): Promise<(typeof old)[]> } };
    for (const r of await after.net.loadTrackedCids()) after.track(r.cid, { ...r, confirmedProviders: new Set(r.confirmedProviders) });   // as at each start
    expect(n.storage.partsOf('m1')).toEqual(['c']);
    archive.records = [tombstone('m1', alice, alicePub, 2_000)];
    await n.syncOwnFiles();
    expect(files.size).toBe(0);
    Object.assign((n.storage as unknown as { net: object }).net, { saveFileIndexRecord: async () => {} });
    await n.syncOwnFiles();
    expect([n.storage.partsOf('m1'), rows.size]).toEqual([undefined, 0]);
  });

  it('a part stored here within the hour may be in a file just being published: it goes at a later sync, not never', async () => {
    const { n, files } = node(['m1', 'c']);
    n.localKeys.set(alicePub, alice);
    (n.storage as unknown as { net: { publishFileAnnouncement(r: never): void } }).net.publishFileAnnouncement = () => {};
    const lately = vi.spyOn(n.store, 'storedLately').mockReturnValue(true);
    vi.spyOn(n.store, 'deleteBlock').mockRejectedValueOnce(new Error('EIO')).mockRejectedValueOnce(new Error('EIO'));
    await n.deleteContent(['m1', 'c'], alicePub, alice);
    await n.syncOwnFiles();
    expect([files.has('/blocks/m1'), files.has('/blocks/c')]).toEqual([false, true]);
    lately.mockReturnValue(false);
    await n.syncOwnFiles();
    expect([files.has('/blocks/c'), n.storage.partsOf('m1')]).toEqual([false, undefined]);
  });
});

describe('owner\'s node: what its other devices did', () => {
  it('a deletion that two hundred later ones pushed off the page is asked for by the file\'s name', async () => {
    const { n } = node([]);
    n.localKeys.set(alicePub, alice);
    n.storage.getFileIndex().set('first', { cid: 'first', sizeBytes: 1, timestamp: 1_000, uploaderPub: alicePub });
    const all = Array.from({ length: 201 }, (_, i) => tombstone(i === 0 ? 'first' : `later${i}`, alice, alicePub, 2_000 + i));
    archive.page = q => selectFileRecords(all, q);
    await n.syncOwnFiles();
    expect(n.storage.getFileIndex().has('first')).toBe(false);
  });

  it('a sync nobody waits for that fails ends nothing: a server stops at an error nobody caught', async () => {
    const { n } = node([]), failed = Promise.reject<number>(new Error('the disk')), caught = vi.spyOn(failed, 'catch');
    const sync = vi.spyOn(n, 'syncOwnFiles').mockReturnValue(failed);
    (n as unknown as { syncOwnFilesSoon(): void }).syncOwnFilesSoon();
    const were = [sync.mock.calls.length, caught.mock.calls.length];
    await failed.catch(() => {});
    expect(were).toEqual([1, 1]);
  });
});

describe('holder: the archive withdrawal sweep is gated like a gossip delete', () => {
  it('a tombstone by a key that cached-meta names, for an inner CID of an own tracked upload, deletes nothing', async () => {
    const { n, files } = node(['meta', 'content']);
    (n.storage as unknown as { track(cid: string, e: unknown): void }).track('meta', {
      ownerPub: alicePub, confirmedProviders: new Set(), additionalCids: ['content'], lastDistributed: 0, publishedAt: 1_000,
    });
    // A claim recorded before this node tracked the file (delete-replace.test.ts → same shape).
    await n.store.markCached('content');
    await n.store.recordOwner('content', { uploaderPub: malloryPub, publishedAt: 1 });
    archive.records = [tombstone('content', mallory, malloryPub, 2)];
    expect(await n.sweepWithdrawnContent()).toBe(0);
    expect(files.has('/blocks/content')).toBe(true);
  });

  it('a tombstone the owner signed before re-publishing the same bytes spares the re-published copy', async () => {
    const { n, files } = node(['file']);
    await n.store.markCached('file');
    await n.store.recordOwner('file', { uploaderPub: alicePub, publishedAt: 3_000 });
    archive.records = [tombstone('file', alice, alicePub, 2_000)];
    expect(await n.sweepWithdrawnContent()).toBe(0);
    expect(files.has('/blocks/file')).toBe(true);
  });

  it('the owner\'s newer tombstone still drops the copy', async () => {
    const { n, files } = node(['file']);
    await n.store.markCached('file');
    await n.store.recordOwner('file', { uploaderPub: alicePub, publishedAt: 1_000 });
    archive.records = [tombstone('file', alice, alicePub, 2_000)];
    expect(await n.sweepWithdrawnContent()).toBe(1);
    expect(files.has('/blocks/file')).toBe(false);
    expect(await n.store.listCached()).toEqual([]);
  });
});

describe('reader: learnSourcesFor takes every uploader of a CID, and their lists (D32 (a))', () => {
  it('asks for both uploaders and both lists\' holders; a withdrawn uploader and a forged list bring nothing', async () => {
    const { n } = node([]);
    vi.spyOn(n as unknown as { relayResolveBases(): string[] }, 'relayResolveBases').mockReturnValue(['http://a', 'http://b']);
    const id = (i: number) => '02' + String(i).repeat(64);
    const t0 = Date.now() - 10_000;
    const announce = (keys: KeyPair, pub: string) => {
      const r = { cid: 'file', sizeBytes: 1, uploaderPub: pub, timestamp: t0 };
      return { ...r, signature: signStorageMsg(fileAnnouncePayload(r), keys) };
    };
    const list = (keys: KeyPair, pub: string, holder: string) => {
      const l = { cid: 'file', owner: pub, timestamp: t0 + 1_000, holders: [holder], standIns: [], parts: '0'.repeat(64) };
      return { ...l, signature: signStorageMsg(holderListPayload(l, 'testnet'), keys) };
    };
    const learn = vi.spyOn(n.storage, 'learnSources');
    const asked = vi.fn(async (_pubs: readonly string[]) => [] as unknown[]);
    n.storage.setPresenceTransport({ post: async () => {}, fetch: asked });

    archive.records = [announce(alice, alicePub), announce(mallory, malloryPub)];
    archive.lists = [list(alice, alicePub, id(1)), list(mallory, malloryPub, id(2)), list(mallory, alicePub, id(3))];
    await n.learnSourcesFor('file');
    expect([...learn.mock.calls[0]![1]].sort()).toEqual([alicePub, malloryPub].sort());
    expect([...asked.mock.calls[0]![0]].sort()).toEqual([alicePub, malloryPub, id(1), id(2)].sort());
    expect(asked).toHaveBeenCalledTimes(1);

    archive.records = [announce(alice, alicePub), tombstone('file', alice, alicePub, t0 + 500), announce(mallory, malloryPub)];
    await n.learnSourcesFor('file');
    expect([...asked.mock.calls[1]![0]].sort()).toEqual([malloryPub, id(2)].sort());
  });

  it('a hung relay does not withhold the lists and addresses another one gave', async () => {
    const { n } = node([]);
    vi.spyOn(n as unknown as { relayResolveBases(): string[] }, 'relayResolveBases').mockReturnValue(['http://hung', 'http://ok']);
    const now = Date.now(), r = { cid: 'file', sizeBytes: 1, uploaderPub: alicePub, timestamp: now - 9 };
    const l = { cid: 'file', owner: alicePub, timestamp: now - 8, holders: [malloryPub], standIns: [], parts: '0'.repeat(64) };
    archive.records = [{ ...r, signature: signStorageMsg(fileAnnouncePayload(r), alice) }];
    archive.lists = [{ ...l, signature: signStorageMsg(holderListPayload(l, 'testnet'), alice) }];
    const b = { pub: malloryPub, smokeAddr: 'addr-holder', ts: now };
    const env = { beacon: b, signature: signStorageMsg(presencePayload(b), mallory) };
    // The presence ask hangs on the same relay; the other's beacons come at once.
    n.storage.setPresenceTransport({ post: async () => {}, fetch: async (_p, onBeacons) => {
      onBeacons?.([env]);
      await new Promise(res => setTimeout(res, 5_000));
      return [env];
    } });
    vi.spyOn(n.store, 'getSmokeHostname').mockResolvedValue('addr-self');
    const t0 = performance.now();
    await n.learnSourcesFor('file');
    expect(performance.now() - t0).toBeLessThan(2_000);
    const obs = (n.storage as unknown as { readObserver(): { listedFor(root: string): { addrs: string[] } } }).readObserver();
    expect(obs.listedFor('file').addrs).toEqual(['addr-holder']);
  });
});

describe('holder: what the relays say of a file whose owner is away', () => {
  const list = (over: object = {}) => {
    const l = { cid: 'file', owner: alicePub, timestamp: Date.now(), holders: [malloryPub], standIns: [], parts: '0'.repeat(64), ...over };
    return { ...l, signature: signStorageMsg(holderListPayload(l, 'testnet'), alice) };
  };
  const wordOf = (bases: string[], answered: number) => {
    const { n } = node([]);
    vi.spyOn(n as unknown as { relayResolveBases(): string[] }, 'relayResolveBases').mockReturnValue(bases);
    archive.answered = answered;
    return (n as unknown as { relayWordOn(c: string, o: string): Promise<unknown> }).relayWordOn('file', alicePub);
  };

  it('counts only when every relay answered, and as many as an account needs', async () => {
    expect(await wordOf(['http://a', 'http://b'], 2)).toEqual({});
    expect(await wordOf(['http://a', 'http://b'], 1)).toBeUndefined();
    expect(await wordOf(['http://a', 'http://b', 'http://c'], 2)).toBeUndefined();
    expect(await wordOf(['http://a'], 1)).toBeUndefined();
  });

  it('gives the owner\'s own newest withdrawal, or its newest list; never another key\'s', async () => {
    const t = Date.now() - 5_000, a = { cid: 'file', sizeBytes: 1, uploaderPub: alicePub, timestamp: t };
    const announced = { ...a, signature: signStorageMsg(fileAnnouncePayload(a), alice) }, l = list();
    archive.records = [announced, tombstone('file', mallory, malloryPub, t + 9)];
    archive.lists = [l, { ...list({ timestamp: l.timestamp + 5 }), signature: '0'.repeat(128) }];
    expect(await wordOf(['http://a', 'http://b'], 2)).toEqual({ list: l });
    archive.records = [announced, tombstone('file', alice, alicePub, t + 9)];
    expect(await wordOf(['http://a', 'http://b'], 2)).toEqual({ withdrawnAt: t + 9 });
  });
});

describe('prepareRead', () => {
  it('asks for a file that is not here, or only its manifest is; not for one that is, nor for a lone block', async () => {
    const { n } = node(['here']);
    const learn = vi.spyOn(n, 'learnSourcesFor').mockResolvedValue();
    const avail = vi.spyOn(n.store, 'checkAvailability');
    await n.prepareRead('absent');
    expect(learn).toHaveBeenCalledTimes(1);
    for (const [answer, asks] of [
      [{ available: false, isStream: true, meta: {} }, 2], [{ available: true, isStream: true, meta: {} }, 2], [{ available: false, isStream: false }, 2],
    ] as const) {
      avail.mockResolvedValue(answer as never);
      await n.prepareRead('here');
      expect(learn).toHaveBeenCalledTimes(asks);
    }
  });
});
