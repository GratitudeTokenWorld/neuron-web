/**
 * An owner's device whose clock ran ahead for a while, then was put right: what it deletes must be taken by a relay with the right time, and
 * win at every reader over what was signed in between (ARCHITECTURE.md §13 S92). Real owner, holders and relay archive.
 */
import './test-data-dir.js';
import { describe, it, expect, vi } from 'vitest';
import { world, net, HOUR } from '../src/network/storage/test-world';
import { OwnFiles } from '../src/network/storage/own-files';
import { signStorageMsg, verifyStorageMsg } from '../src/network/storage-signing';
import { claimOf } from '../src/network/storage/claims';
import { sweepWithdrawn } from '../src/network/node/withdrawal-sweep';
import { fileAnnouncePayload, ranksAt, selectFileRecords } from '../src/engine/content/file-index';
import { archiveFileRecord, fileStore } from './files.js';

const YEAR = 365 * 24 * HOUR, AHEAD = HOUR;

describe('a file deleted after the clock of its owner ran ahead', () => {
  it('is deleted at the relay at once, at a holder that was off, and on the person\'s other device', async () => {
    fileStore.clear();
    const w = await world(13), { owner, root } = w, posted: Record<string, unknown>[] = [];
    (owner.sm as unknown as { net: { publishFileAnnouncement(r: never): void } }).net.publishFileAnnouncement = r => { posted.push(r); };
    await w.publish();
    const at = owner.inner.files.index.get(root)!.timestamp, said = { cid: root, sizeBytes: 150_000, uploaderPub: owner.pub, timestamp: at };
    const announced = { ...said, signature: signStorageMsg(fileAnnouncePayload(said), owner.app) };
    expect(await archiveFileRecord(announced, 'testnet')).toBe(true);
    const real = Date.now();

    vi.setSystemTime(real + AHEAD);
    const t = owner.inner.trackedCids.get(root)!;
    t.confirmedProviders.delete([...t.confirmedProviders][0]!);
    t.lastDistributed = 0;
    await owner.inner.retryUnconfirmedDistributions();
    expect(t.publishedAt).toBe(real + AHEAD);
    await vi.waitFor(() => expect(owner.sm.holderCounts(root).live).toBe(10), { timeout: 20_000 });
    vi.setSystemTime(real + 60_000);

    const keeps = async (d: typeof owner) => claimOf(await d.store.getClaims(root), owner.pub)?.publishedAt;
    const asked = (await Promise.all(w.others.map(async d => ((await keeps(d)) === real + AHEAD ? d : undefined)))).find(d => d)!;
    net.off.add(asked.addr);
    posted.length = 0;
    const when = owner.sm.deletionTime(root);
    owner.sm.publishDelete([root, ...w.cids.slice(1)], owner.pub, owner.app, when);
    await owner.sm.removeFileAnnouncement(root, owner.pub, owner.app, when);

    expect(await archiveFileRecord(posted.find(r => r.removed), 'testnet')).toBe(true);
    const page = selectFileRecords(fileStore.values(), { owner: owner.pub, withdrawn: true });
    expect([page.length, selectFileRecords(fileStore.values(), { owner: owner.pub })]).toEqual([1, []]);

    net.off.delete(asked.addr);
    await sweepWithdrawn({
      isStarted: () => true, listCached: () => asked.store.listCached(), ownersOf: async c => (await asked.sm.provableOwnersOf(c)).map(o => o.owner),
      withdraw: async (c, o, ts) => ((await asked.sm.applyArchiveWithdrawal(c, o, ts)).deleted.includes(c) ? 'deleted' : undefined),
      lastFullCheck: () => 0, recordFullCheck: () => {}, now: () => Date.now(), fetchForCid: async c => selectFileRecords(fileStore.values(), { cid: c }), fetchRecent: async () => page,
      verify: (payload, pub, signature) => verifyStorageMsg(signature, payload, pub),
    });
    expect([await keeps(asked), await asked.store.hasLocalBlock(root)]).toEqual([undefined, false]);

    const other = new OwnFiles({ net: { saveFileIndexRecord: async () => {} } as never, localKeys: new Map([[owner.pub, owner.app]]), emit: () => {}, broadcastStorageStats: async () => {} });
    expect([other.adopt(announced), other.adopt(page[0] as never), other.adopt(announced), other.index.size, other.withdrawnAt(root)]).toEqual([true, true, false, 0, when]);
    // The lines of a lost device's files are mended two days after the last deletion, which was now.
    const mine = (owner.sm as unknown as { files: OwnFiles }).files;
    expect([mine.lastWithdrawal(), other.lastWithdrawal()]).toEqual([Date.now(), Date.now()]);
  }, 60_000);

  it('an announcement itself dated ahead stays out when its day comes, however often it is sent again', async () => {
    fileStore.clear();
    const w = await world(13), { owner, root } = w, now = Date.now(), posted: Record<string, unknown>[] = [];
    const said = { cid: root, sizeBytes: 150_000, uploaderPub: owner.pub, timestamp: now + YEAR };
    const announced = { ...said, signature: signStorageMsg(fileAnnouncePayload(said), owner.app) };
    owner.inner.files.index.set(root, said);
    (owner.sm as unknown as { net: { publishFileAnnouncement(r: never): void } }).net.publishFileAnnouncement = r => { posted.push(r); };
    await owner.sm.removeFileAnnouncement(root, owner.pub, owner.app);
    const gone = posted.find(r => r.removed)!;
    expect([await archiveFileRecord(announced, 'testnet', now), await archiveFileRecord(gone, 'testnet', now), await archiveFileRecord(announced, 'testnet', now + YEAR)]).toEqual([false, true, false]);
    expect(ranksAt(gone as never)).toBe(now + YEAR + 1);
  });

  it('the holder list it signed meanwhile does not outlast the deletion either', async () => {
    const w = await world(13);
    await w.publish();
    const t = w.owner.inner.trackedCids.get(w.root)!;
    t.listed!.at = Date.now() + HOUR;
    expect(w.owner.sm.deletionTime(w.root)).toBe(t.listed!.at + 1);
  }, 60_000);
});
