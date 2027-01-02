/**
 * A person with two devices: one placed the file, the other deletes it. The one that placed it goes on repairing it with requests newer than
 * the deletion, and would bring it back for good (ARCHITECTURE.md §13 S92). Here the second device is its signature on the relays' records.
 */
import { describe, it, expect, vi } from 'vitest';
import { world, HOUR, type World } from './test-world';
import { decodeFileManifest, encodeFileManifest } from '../smoke/manifest-codec';
import { fileAnnouncePayload, fileRemovePayload, ranksAt } from '../../engine/content/file-index';
import { signStorageMsg } from '../storage-signing';
import type { KeyPair } from '../../core/crypto';
import type { FileIndexRecord } from '../node-records';

const removed = (w: World, cid: string, timestamp: number, signer: KeyPair = w.owner.app) => ({
  cid, sizeBytes: 0, uploaderPub: w.owner.pub, timestamp, removed: true, signature: signStorageMsg(fileRemovePayload(cid, w.owner.pub, timestamp), signer),
});
const announced = (w: World, cid: string, timestamp: number) => ({
  cid, sizeBytes: 150_000, uploaderPub: w.owner.pub, timestamp, signature: signStorageMsg(fileAnnouncePayload({ cid, sizeBytes: 150_000, uploaderPub: w.owner.pub, timestamp }), w.owner.app),
});
type Device = World['owner'];
/** What a device says from now on, to the relays and to others. */
function listen(d: Device) {
  const inner = d.sm as unknown as { net: { publishFileAnnouncement(r: FileIndexRecord): void }; commits: { schedule(pub: string): void } };
  const tombstones: number[] = [], sent: Array<{ kind: string; msg: { cids?: string[]; timestamp: number } }> = [];
  inner.net.publishFileAnnouncement = r => { if (r.removed) tombstones.push(ranksAt(r)); };
  const commits = vi.spyOn(inner.commits, 'schedule');
  const send = d.store.sendStorageMessage.bind(d.store);
  d.store.sendStorageMessage = (to, kind, msg) => { sent.push({ kind, msg: msg as never }); return send(to, kind, msg as never); };
  return { tombstones, sent, commits, deletions: () => sent.filter(s => s.kind === 'delete').map(s => s.msg) };
}
const sync = (d: Device, ...records: Record<string, unknown>[]) => d.sm.syncOwnFiles(async () => records);
/** A holder is lost and another one asked, now: what this device last signed about the file is as new as that. */
async function repaired(w: World, root = w.root): Promise<number> {
  vi.setSystemTime(Date.now() + HOUR);
  const t = w.owner.inner.trackedCids.get(root)!;
  t.confirmedProviders.delete([...t.confirmedProviders][0]!);
  t.lastDistributed = 0;
  await w.owner.inner.retryUnconfirmedDistributions();
  expect(t.publishedAt).toBe(Date.now());
  await vi.waitFor(() => expect(w.owner.sm.holderCounts(root).live).toBe(10), { timeout: 20_000 });
  return t.publishedAt!;
}
const keep = async (w: World, cid: string) => (await Promise.all(w.others.map(d => d.store.hasLocalBlock(cid)))).filter(Boolean).length;

describe('a file withdrawn on another device of the account', () => {
  it('repaired since, goes everywhere: withdrawn here too, by its root alone, after the last request; then silence', async () => {
    const w = await world(13);
    await w.publish();
    const before = Date.now(), at = await repaired(w), said = listen(w.owner);
    await sync(w.owner, removed(w, w.root, before + 1));
    expect(said.tombstones).toEqual([at + 1]);
    for (const d of said.deletions()) expect(d).toMatchObject({ cids: [w.root], timestamp: at + 1 });
    expect(said.deletions().length).toBeGreaterThanOrEqual(10);
    await vi.waitFor(async () => { for (const c of w.cids) expect(await keep(w, c)).toBe(0); }, { timeout: 20_000 });
    expect([w.owner.sm.partsOf(w.root), await w.owner.store.hasLocalBlock(w.root)]).toEqual([undefined, false]);
    expect(said.commits).not.toHaveBeenCalled();                    // the device it was deleted on writes it on the chain
    const count = said.sent.length;
    vi.setSystemTime(Date.now() + HOUR);
    await sync(w.owner, removed(w, w.root, before + 1), removed(w, w.root, at + 1));
    await w.owner.inner.retryUnconfirmedDistributions();
    await w.settle();
    expect([said.sent.length, said.tombstones.length]).toEqual([count, 1]);
  }, 60_000);

  it('not touched since, goes as of the time it was deleted there, so that what is published again after it stays', async () => {
    const w = await world(13);
    await w.publish();
    const at = Date.now() + 5, said = listen(w.owner);
    vi.setSystemTime(Date.now() + HOUR);
    await sync(w.owner, removed(w, w.root, at));
    expect([said.tombstones, [...new Set(said.deletions().map(d => d.timestamp))]]).toEqual([[at], [at]]);
    await sync(w.owner, removed(w, w.root, at), announced(w, w.root, at + 10));
    expect([w.owner.inner.files.index.has(w.root), said.tombstones.length]).toEqual([true, 1]);
  }, 60_000);

  it('neither a stranger\'s word nor an older one than the announcement does it, in whatever order the relays say it', async () => {
    const w = await world(13);
    await w.publish();
    const t = w.owner.inner.files.index.get(w.root)!.timestamp, said = listen(w.owner);
    vi.setSystemTime(t + HOUR);
    await sync(w.owner, removed(w, w.root, t + 5, w.others[0]!.app), removed(w, w.root, t - 5));
    await sync(w.owner, announced(w, w.root, t + 20), removed(w, w.root, t + 10));
    expect([said.sent, said.tombstones, w.owner.inner.trackedCids.has(w.root)]).toEqual([[], [], true]);
    expect((await w.having()).length).toBeGreaterThanOrEqual(10);
  }, 60_000);

  it('the same content in another file of hers, which this device does not know: that one stays whole at every holder', async () => {
    const w = await world(13);
    const other = await w.owner.store.store(encodeFileManifest({ ...decodeFileManifest((await w.owner.store.getBlock(w.root))!), timestamp: 2 }));
    await w.owner.sm.distributeContent(other, w.owner.pub, w.owner.app, w.cids.slice(1));
    await vi.waitFor(() => expect(w.owner.sm.holderCounts(other).live).toBe(10), { timeout: 20_000 });
    await w.publish();
    (w.owner.sm as unknown as { untrack(cid: string): void }).untrack(other);       // as if the other device had placed it
    const t = Date.now();
    await repaired(w);
    const whole = async () => { let n = 0; for (const d of w.others) if (await d.store.hasLocalBlock(other) && (await Promise.all(w.cids.slice(1).map(c => d.store.hasLocalBlock(c)))).every(Boolean)) n++; return n; };
    const had = await whole();
    expect(had).toBeGreaterThanOrEqual(10);
    await sync(w.owner, removed(w, w.root, t + 1));
    await vi.waitFor(async () => expect(await keep(w, w.root)).toBe(0), { timeout: 20_000 });
    await w.settle();
    expect(await whole()).toBe(had);
  }, 90_000);

  it('a stop between hearing of it and acting on it loses nothing: the next sync after a start does it, whatever that one brings', async () => {
    const w = await world(13);
    await w.publish();
    const at = Date.now() + 5;
    vi.setSystemTime(Date.now() + HOUR);
    const again = await w.restart(w.owner, [{ cid: w.root, uploaderPub: w.owner.pub, sizeBytes: 0, timestamp: at, removed: true }]), said = listen(again);
    expect(again.inner.trackedCids.has(w.root)).toBe(true);
    await sync(again);
    expect([said.tombstones, again.inner.trackedCids.has(w.root)]).toEqual([[at], false]);
    await vi.waitFor(async () => expect(await keep(w, w.root)).toBe(0), { timeout: 20_000 });
  }, 60_000);

  it('a disk that fails once: everybody is told all the same, no other file waits, nothing places it again, and the next sync clears the bytes', async () => {
    const w = await world(13);
    await w.publish();
    const at = Date.now() + 5, { owner } = w, said = listen(owner), bytes = () => Promise.all(w.cids.map(c => owner.store.hasLocalBlock(c)));
    await owner.store.store(new Uint8Array([7]));
    const second = await owner.store.store(new Uint8Array(70_000).fill(7));
    owner.inner.trackedCids.set(second, { ownerPub: owner.pub, confirmedProviders: new Set(), additionalCids: [], lastDistributed: 0 });
    vi.setSystemTime(Date.now() + 2 * HOUR);
    // As on a device that placed the file and still has all of it.
    const had = await bytes();
    vi.spyOn(owner.store, 'deleteBlock').mockRejectedValueOnce(new Error('EIO'));
    await sync(owner, removed(w, w.root, at), removed(w, second, at));
    expect([[...said.tombstones], had, await bytes(), owner.inner.trackedCids.has(second)]).toEqual([[at, at], had, had, false]);
    await vi.waitFor(async () => expect(await keep(w, w.root)).toBe(0), { timeout: 20_000 });
    const t = owner.inner.trackedCids.get(w.root)!;
    t.confirmedProviders.clear();
    t.lastDistributed = 0;
    await owner.inner.retryUnconfirmedDistributions();
    expect(said.sent.filter(s => s.kind === 'cache')).toEqual([]);
    await sync(owner);
    expect([await bytes(), owner.inner.trackedCids.has(w.root)]).toEqual([[false, false, false], false]);
  }, 60_000);
});
