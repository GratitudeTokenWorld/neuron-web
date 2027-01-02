import { beforeEach, describe, expect, it, vi } from 'vitest';
import { world, type World } from '../network/storage/test-world';
import { NeuronNode } from '../network/node';
import { NeuronChainAPI } from '../api/neuronchain-api';
import { NeuronError } from './errors';

/** The file operations through the public class, between complete devices (network/storage/test-world.ts). */
const TEN = 10;
const bytes = (n: number, seed = 7) => new Uint8Array(n).map((_, i) => (i * seed) & 255);

let w: World, api: NeuronChainAPI, sm: World['owner']['sm'], store: World['owner']['store'], owner: string;
beforeEach(async () => {
  w = await world(12);
  ({ sm, store, pub: owner } = w.owner);
  const node = Object.create(NeuronNode.prototype) as NeuronNode;
  const { ledger, localKeys } = sm as unknown as { ledger: NeuronNode['ledger']; localKeys: NeuronNode['localKeys'] };
  Object.assign(node, { store, storage: sm, ledger, localKeys, net: { on() {} }, on() {}, prepareRead: async () => {} });
  api = new NeuronChainAPI(node);
}, 60_000);

/** The devices that hold every block of `cids`. */
const holding = async (cids: string[]) => {
  let n = 0;
  for (const d of w.others) if ((await Promise.all(cids.map(c => d.store.hasLocalBlock(c)))).every(Boolean)) n++;
  return n;
};
const code = async (p: Promise<unknown> | (() => unknown)) => {
  try { await (typeof p === 'function' ? p() : p); } catch (e) { return e instanceof NeuronError ? e.code : `not a NeuronError: ${String(e)}`; }
  return 'nothing thrown';
};

describe('publishFile', () => {
  it('stores it, gives ten devices every block, and enters it in the owner\'s record with a commit on the way', async () => {
    const schedule = vi.spyOn((sm as unknown as { commits: { schedule(p: string): void } }).commits, 'schedule');
    const f = await api.publishFile(bytes(20_000), { owner, mimeType: 'image/png', name: 'a.png', visibility: 'public' });
    expect(f).toMatchObject({ owner, size: 20_000, mimeType: 'image/png', name: 'a.png', visibility: 'public', sentTo: TEN });
    expect(f.warning).toBeUndefined();
    expect(sm.getFileIndex().get(f.cid)).toMatchObject({ uploaderPub: owner, sizeBytes: 20_000, public: true });
    expect(schedule).toHaveBeenCalledWith(owner);
    expect(await api.waitUntilSafe(f.cid, 20_000)).toMatchObject({ safe: true });
    await vi.waitFor(async () => expect(await holding([f.cid, ...sm.partsOf(f.cid)!])).toBe(TEN), { timeout: 20_000 });
    expect(new TextDecoder().decode((await store.retrieveAuto(f.cid))!.data)).toBe(new TextDecoder().decode(bytes(20_000)));
  }, 60_000);

  it('is private when nothing is said, and refuses a word that is neither: it never publishes openly by mistake', async () => {
    const f = await api.publishFile(bytes(500), { owner, mimeType: 'text/plain' });
    expect(f.visibility).toBe('private');
    expect(sm.getFileIndex().get(f.cid)!.public).toBeUndefined();
    expect(await store.retrieveAuto(f.cid)).toBeUndefined();                       // without the key
    expect((await store.retrieveAuto(f.cid, w.owner.app))!.wasEncrypted).toBe(true);
    const before = sm.getFileIndex().size;
    for (const v of ['Public', 'open', '', null, true]) expect(await code(api.publishFile(bytes(5), { owner, mimeType: 'a/b', visibility: v as never })), String(v)).toBe('INVALID_INPUT');
    expect(sm.getFileIndex().size).toBe(before);
  }, 60_000);

  it('says what is missing by its code: no key here, not started, no bytes', async () => {
    expect(await code(api.publishFile(bytes(5), { owner: w.others[0]!.pub, mimeType: 'a/b' }))).toBe('UNKNOWN_ACCOUNT');
    expect(await code(api.publishFile('text' as never, { owner, mimeType: 'a/b' }))).toBe('INVALID_INPUT');
    vi.spyOn(store, 'isStarted').mockReturnValue(false);
    expect(await code(api.publishFile(bytes(5), { owner, mimeType: 'a/b' }))).toBe('NOT_STARTED');
  });

  it('with no device to take it, it is stored and recorded here, and says so', async () => {
    vi.spyOn(sm, 'distributeContent').mockResolvedValue({ providers: [], error: 'No storage providers' });
    const f = await api.publishFile(bytes(50), { owner, mimeType: 'a/b' });
    expect(f).toMatchObject({ sentTo: 0, warning: 'No storage providers' });
    expect(sm.getFileIndex().has(f.cid)).toBe(true);
  });
});

describe('when space is short', () => {
  const GB = 1024 ** 3;
  /** What the devices last said they keep, of the 10 GB each offers. */
  const filled = (share: number, n = w.others.length) => {
    const { ledger } = sm as unknown as { ledger: NeuronNode['ledger'] };
    for (const d of w.others.slice(0, n)) ledger.getStorageProviders().find(p => p.pub === d.pub)!.lastActualStoredBytes = share * 10 * GB;
  };

  it('a new file is refused before anything is stored, recorded or sent', async () => {
    const f = await api.publishFile(bytes(900), { owner, mimeType: 'a/b' });
    filled(0.95);
    const put = vi.spyOn(store, 'storeWithMeta'), send = vi.spyOn(sm, 'distributeContent'), before = sm.getFileIndex().size;
    expect(api.getStorageSpace()).toEqual({ state: 'full', middle: 0.95, people: w.others.length });
    expect(await code(api.publishFile(bytes(900, 9), { owner, mimeType: 'a/b' }))).toBe('NO_PROVIDERS');
    expect(await code(api.replaceFile(f.cid, bytes(901, 9)))).toBe('NO_PROVIDERS');
    expect(api.estimatePublish(900, owner)).toMatchObject({ canPlace: false, refused: true });
    expect([put.mock.calls.length, send.mock.calls.length, sm.getFileIndex().size, sm.getFileIndex().has(f.cid)]).toEqual([0, 0, before, true]);
    expect((await api.replaceFile(f.cid, bytes(900, 9))).sentTo).toBeGreaterThan(0);   // no larger than the one it replaces
  }, 60_000);

  it('a lost copy is made again all the same', async () => {
    const f = await api.publishFile(bytes(900), { owner, mimeType: 'a/b' });
    filled(0.95);
    await api.redistributeFile(f.cid);
    await vi.waitFor(async () => expect(await holding([f.cid])).toBeGreaterThanOrEqual(TEN), { timeout: 20_000 });
  }, 60_000);

  it('at 85 % what is free stays open, and more is for those who keep as much for others as they have kept', async () => {
    expect(api.getStorageSpace().state).toBe('unknown');               // nobody asked yet: not "open", not "full"
    await sm.askRoomFor(owner, 1);
    filled(0.85);
    expect(api.getStorageSpace().state).toBe('short');
    expect(api.estimatePublish(GB / 2, owner).refused).toBeUndefined();
    expect(api.estimatePublish(Math.round(1.2 * GB), owner)).toMatchObject({ refused: true });
    const { proofs } = sm as unknown as { proofs: { humanOf(p: string): string | undefined } }, real = proofs.humanOf.bind(proofs);
    vi.spyOn(proofs, 'humanOf').mockImplementation(p => real(p === w.others[0]!.pub || p === w.others[1]!.pub ? owner : p));   // two devices of the owner's own person keep 17 GB
    expect(api.estimatePublish(Math.round(1.4 * GB), owner).refused).toBeUndefined();
    expect(api.estimatePublish(Math.round(1.8 * GB), owner).refused).toBe(true);
  });

  it('half with room is enough', async () => { await sm.askRoomFor(owner, 1); filled(1, 5); expect(api.getStorageSpace().state).toBe('open'); });
});

describe('replaceFile and removeFile', () => {
  it('only the new version is in the record and at the holders; name, type and visibility stay', async () => {
    const a = await api.publishFile(bytes(9_000), { owner, mimeType: 'image/png', name: 'a.png', visibility: 'public' }), old = [a.cid, ...sm.partsOf(a.cid)!];
    await vi.waitFor(async () => expect(await holding(old)).toBe(TEN), { timeout: 20_000 });
    const sent: Array<[string, string]> = [], send = store.sendStorageMessage.bind(store), before = new Set((await Promise.all(w.others.map(async d => (await d.store.hasLocalBlock(a.cid) ? d.addr : '')))).filter(Boolean));
    store.sendStorageMessage = (to, kind, msg) => { sent.push([to, kind]); return send(to, kind, msg as never); };
    const b = await api.replaceFile(a.cid, bytes(9_000, 11));
    // Who kept the old one is told that it goes, and is not made to fetch the new one unless chosen for it.
    expect(new Set(sent.filter(s => s[1] === 'delete').map(s => s[0]))).toEqual(new Set([...before]));
    expect([b.sentTo, sent.filter(s => s[1] === 'cache').length, sent.filter(s => !['delete', 'cache'].includes(s[1]))]).toEqual([TEN, TEN, []]);
    expect(b).toMatchObject({ mimeType: 'image/png', name: 'a.png', visibility: 'public' });
    expect(api.listMyFiles(owner).map(f => f.cid)).toEqual(expect.arrayContaining([b.cid]));
    expect(sm.getFileIndex().has(a.cid)).toBe(false);
    await vi.waitFor(async () => {
      expect(await holding([b.cid, ...sm.partsOf(b.cid)!])).toBe(TEN);
      for (const c of old) expect(await holding([c]), c).toBe(0);
    }, { timeout: 20_000 });
  }, 60_000);

  it('wherever a replacement stops, one of the two versions is whole and listed', async () => {
    const node = (api as unknown as { node: NeuronNode }).node;
    for (const [step, stop] of [
      ['giving the new one out', () => vi.spyOn(node, 'distributeContent').mockRejectedValueOnce(new Error('stopped'))],
      ['recording it', () => vi.spyOn(sm, 'announceFile').mockRejectedValueOnce(new Error('stopped'))],
      ['deleting the old one', () => vi.spyOn(node, 'deleteContent').mockRejectedValueOnce(new Error('stopped'))],
    ] as const) {
      const old = await api.publishFile(bytes(900, step.length), { owner, mimeType: 'a/b' }), known = new Set(sm.getFileIndex().keys());
      const spy = stop();
      const replaced = api.replaceFile(old.cid, bytes(800, step.length));
      // Once the new one is out and recorded it is not said to have failed: the caller would publish it again.
      if (step === 'deleting the old one') expect((await replaced).warning).toMatch(/old version.*stopped/);
      else await expect(replaced, step).rejects.toThrow('stopped');
      spy.mockRestore();
      expect(sm.getFileIndex().has(old.cid), step).toBe(true);
      for (const c of [old.cid, ...sm.partsOf(old.cid)!]) expect(await store.hasLocalBlock(c) || await holding([c]) > 0, step).toBe(true);
      expect([...sm.getFileIndex().keys()].filter(c => !known.has(c)).length, step).toBe(step === 'deleting the old one' ? 1 : 0);
    }
  }, 60_000);

  it('is one storage commit, of what is stored in the end: a commit burns three days of what it adds', async () => {
    const { ledger, commits } = sm as unknown as { ledger: NeuronNode['ledger']; commits: { commitIfChanged(p: string): Promise<unknown> } };
    const stated = () => ledger.getAccountChain(owner).filter(b => b.type === 'storage-commit').map(b => b.storedBytes);
    const a = await api.publishFile(bytes(9_000), { owner, mimeType: 'a/b' });
    await commits.commitIfChanged(owner);
    const first = stated(), asked = vi.spyOn(commits, 'commitIfChanged');
    await api.replaceFile(a.cid, bytes(12_000));
    await vi.waitFor(() => expect(asked).toHaveBeenCalled(), { timeout: 15_000, interval: 100 });
    await asked.mock.results[0]!.value;
    expect(stated()).toEqual([...first, first[0]! + 30_000]);          // ten copies of 3,000 B more, and not first of both
  }, 60_000);

  it('the same content under another name: the old one goes, and the new one is whole at its holders', async () => {
    const a = await api.publishFile(bytes(9_000), { owner, mimeType: 'a/b', name: 'a', visibility: 'public' }), parts = sm.partsOf(a.cid)!;
    await vi.waitFor(async () => expect(await holding([a.cid, ...parts])).toBe(TEN), { timeout: 20_000 });
    const b = await api.replaceFile(a.cid, bytes(9_000), { name: 'b' });
    expect([b.cid === a.cid, sm.partsOf(b.cid)]).toEqual([false, parts]);
    await vi.waitFor(async () => {
      // The owner's next rounds: one who let the shared block go with the old file is asked again.
      vi.setSystemTime(Date.now() + 60_000);
      await w.owner.inner.retryUnconfirmedDistributions();
      expect([await holding([b.cid, ...parts]) >= TEN, await holding([a.cid])]).toEqual([true, 0]);
    }, { timeout: 30_000, interval: 300 });
  }, 60_000);

  it('a private file stays private when it is replaced', async () => {
    const a = await api.publishFile(bytes(900), { owner, mimeType: 'text/plain' });
    expect((await api.replaceFile(a.cid, bytes(800))).visibility).toBe('private');
  });

  it('every block of a removed file goes from the holders and from here, its record too', async () => {
    const f = await api.publishFile(bytes(9_000), { owner, mimeType: 'a/b' }), all = [f.cid, ...sm.partsOf(f.cid)!];
    expect(all.length).toBeGreaterThan(1);
    await vi.waitFor(async () => expect(await holding(all)).toBe(TEN), { timeout: 20_000 });
    await api.removeFile(f.cid);
    expect(sm.getFileIndex().has(f.cid)).toBe(false);
    for (const c of all) expect(await store.hasLocalBlock(c)).toBe(false);
    await vi.waitFor(async () => { for (const c of all) expect(await holding([c]), c).toBe(0); }, { timeout: 20_000 });
  }, 60_000);

  it('nobody else\'s file: not one this device has never recorded, not under another account', async () => {
    const f = await api.publishFile(bytes(90), { owner, mimeType: 'a/b' });
    expect(await code(api.removeFile('a-stranger-s-file'))).toBe('NOT_FOUND');
    expect(await code(api.removeFile(f.cid, w.others[0]!.pub))).toBe('NOT_FOUND');
    expect(await code(api.replaceFile('a-stranger-s-file', bytes(3)))).toBe('NOT_FOUND');
    expect(sm.getFileIndex().has(f.cid)).toBe(true);
  });
});

describe('estimatePublish and listMyFiles', () => {
  it('nothing for a gigabyte in ten copies; beyond it ten UNIT a GB for 30 days, and three days of that at once', () => {
    const GB = 1024 ** 3;
    expect(api.estimatePublish(1_000, owner)).toEqual({ canPlace: true, burnedNow: 0n, feePer30Days: 0n });
    const e = api.estimatePublish(2 * GB, owner);
    expect(Number(e.feePer30Days)).toBeCloseTo(10_000, -2);
    expect(Number(e.burnedNow)).toBeCloseTo(1_000, -1);
    expect(api.estimatePublish(10_000 * GB, owner).canPlace).toBe(false);
    for (const bad of [-1, 1.5, NaN]) expect(() => api.estimatePublish(bad, owner)).toThrow(NeuronError);
  });

  it('in slices nearly two gigabytes are free, more costs half as much, and a file fits where no device has room for all of it', () => {
    const GB = 1024 ** 3;
    Object.assign((sm as unknown as { sliceFiles: { wantsSize(n: number): boolean } }).sliceFiles, { wantsSize: (n: number) => n >= 1024 ** 2 });
    expect(api.estimatePublish(Math.round(1.95 * GB), owner)).toEqual({ canPlace: true, burnedNow: 0n, feePer30Days: 0n });
    expect(Number(api.estimatePublish(4 * GB, owner).feePer30Days)).toBeCloseTo(10_100, -2);       // 20.1 GB kept, ten of them free
    expect(api.estimatePublish(50 * GB, owner).canPlace).toBe(true);                               // each device offers ten
    expect(api.estimatePublish(0.5 * 1024 ** 2, owner)).toMatchObject({ feePer30Days: 0n });
  });

  it('lists its own files only, newest first, a page at a time; what this device cannot tell is left out', async () => {
    const index = (sm as unknown as { files: { index: Map<string, unknown> } }).files.index;
    index.clear();
    for (let i = 1; i <= 5; i++) index.set(`f${i}`, { cid: `f${i}`, sizeBytes: i, timestamp: i, uploaderPub: owner });
    index.set('other', { cid: 'other', sizeBytes: 1, timestamp: 9, uploaderPub: 'another-of-this-device' });
    const first = api.listMyFiles(owner, { limit: 2 });
    expect(first.map(f => f.cid)).toEqual(['f5', 'f4']);
    expect(api.listMyFiles(owner, { limit: 2, before: first[1]!.publishedAt }).map(f => f.cid)).toEqual(['f3', 'f2']);
    expect(first[0]).not.toHaveProperty('copies');        // published by another device: not "0 copies"
    expect(first[0]).not.toHaveProperty('visibility');
    const f = await api.publishFile(bytes(90), { owner, mimeType: 'a/b' });
    expect(api.listMyFiles(owner)[0]).toMatchObject({ cid: f.cid, visibility: 'private' });
    expect(api.listMyFiles(owner)[0]!.copies).toEqual(expect.any(Number));
  });
});

describe('the same bytes in two files of one owner', () => {
  it('replacing or removing one leaves every block of the other on its holders', async () => {
    const put = (name: string) => api.publishFile(bytes(3_000), { owner, mimeType: 'a/b', name, visibility: 'public' });
    const first = await put('a'), parts = sm.partsOf(first.cid)!, second = await put('b'), third = await put('c');
    expect([first.again, second.again, await put('a')]).toMatchObject([false, false, { cid: first.cid, again: true }]);
    expect([sm.partsOf(second.cid), new Set([first.cid, second.cid, third.cid]).size]).toEqual([parts, 3]);
    await vi.waitFor(async () => expect(await holding([first.cid, ...parts])).toBeGreaterThanOrEqual(TEN), { timeout: 20_000 });
    await api.replaceFile(second.cid, bytes(1), { owner, mimeType: 'a/b' });
    await api.removeFile(third.cid, owner);
    await new Promise(r => setTimeout(r, 500));
    expect(await holding([first.cid, ...parts])).toBeGreaterThanOrEqual(TEN);
    expect(await holding([third.cid])).toBe(0);                          // its own block did go
  }, 60_000);
});
