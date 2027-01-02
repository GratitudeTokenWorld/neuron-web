import { describe, it, expect, beforeAll } from 'vitest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { signStorageMsg } from '../storage-signing';
import { fileAnnouncePayload, fileRemovePayload } from '../../engine/content/file-index';
import { keptBytes } from './kept';
import { OwnFiles } from './own-files';

/**
 * Own-account file records another device announced, now asked of the
 * archives (D8: clients no longer subscribe to the file topic). The
 * own-files index feeds what the account pays for and is re-signed
 * with the owner's key by `reannounce` — so an unsigned record written into it
 * is a signing oracle and a lever on the owner's bill.
 */

let alice: KeyPair, mallory: KeyPair, alicePub: string;
beforeAll(async () => {
  [alice, mallory] = await Promise.all([appKeyPair(), appKeyPair()]);
  alicePub = engineAccountId(alice.priv);
});

/** `saved` is the IndexedDB file index; pass another node's to restart it. */
function ownFiles(opts: { maxWithdrawals?: number; saved?: Map<string, unknown> } = {}) {
  const published: Array<Record<string, unknown>> = [];
  const saved = opts.saved ?? new Map<string, unknown>();
  const files = new OwnFiles({
    net: {
      loadFileIndex: async () => [...saved.values()],
      saveFileIndexRecord: async (r: { cid: string }) => { saved.set(r.cid, r); },
      deleteFileIndexRecord: async (cid: string) => { saved.delete(cid); },
      publishFileAnnouncement: (a: Record<string, unknown>) => { published.push(a); },
      isRunning: () => true,
    } as never,
    localKeys: new Map([[alicePub, alice]]),
    emit: () => {},
    broadcastStorageStats: async () => {},
  }, opts.maxWithdrawals);
  return { files, published, saved };
}

const announce = (signer: KeyPair, cid: string, sizeBytes: number, timestamp: number) => ({
  cid, sizeBytes, uploaderPub: alicePub, timestamp,
  signature: signStorageMsg(fileAnnouncePayload({ cid, sizeBytes, uploaderPub: alicePub, timestamp }), signer),
});

describe('OwnFiles.adopt — only the account\'s own signature writes its index', () => {
  it('ignores an announcement in a local account\'s name that it did not sign — and reannounce never signs it', async () => {
    const { files, published } = ownFiles();
    files.adopt(announce(mallory, 'planted', 10 ** 12, 1));
    files.adopt({ cid: 'unsigned', sizeBytes: 5, uploaderPub: alicePub, timestamp: 1 });
    expect(files.index.has('planted')).toBe(false);
    expect(files.index.has('unsigned')).toBe(false);
    expect(files.ownRecords()).toEqual([]);
    await files.reannounce();
    expect(published).toEqual([]);
  });

  it('ignores a forged withdrawal of a local account\'s file', () => {
    const { files } = ownFiles();
    files.adopt(announce(alice, 'mine', 100, 1));
    files.adopt({
      cid: 'mine', sizeBytes: 0, uploaderPub: alicePub, timestamp: 2, removed: true,
      signature: signStorageMsg(fileRemovePayload('mine', alicePub, 2), mallory),
    });
    expect(files.index.has('mine')).toBe(true);
  });

  it('takes the account\'s own signed announcement and withdrawal (another device of the same account)', () => {
    const { files } = ownFiles();
    files.adopt(announce(alice, 'mine', 100, 1));
    expect(files.ownRecords()).toEqual([{ cid: 'mine', sizeBytes: 100 }]);
    files.adopt({
      cid: 'mine', sizeBytes: 0, uploaderPub: alicePub, timestamp: 2, removed: true,
      signature: signStorageMsg(fileRemovePayload('mine', alicePub, 2), alice),
    });
    expect(files.index.has('mine')).toBe(false);
  });
});

describe('OwnFiles.adopt — a replayed old record of the account\'s own changes nothing', () => {
  // A valid signature never expires, and gossip does not dedup a copy
  // re-published from another peer. Ordering by the same signer's clock is allowed (T3).
  const tombstone = (cid: string, timestamp: number) => ({
    cid, sizeBytes: 0, uploaderPub: alicePub, timestamp, removed: true,
    signature: signStorageMsg(fileRemovePayload(cid, alicePub, timestamp), alice),
  });

  it('a replayed announcement does not bring back a file its owner withdrew', () => {
    const { files } = ownFiles();
    const original = announce(alice, 'mine', 100, 1);
    files.adopt(original);
    files.adopt(tombstone('mine', 2));
    files.adopt(original);
    expect(files.index.has('mine')).toBe(false);
    expect(files.ownRecords()).toEqual([]);
  });

  it('nor one this device withdrew itself', async () => {
    const { files } = ownFiles();
    const original = announce(alice, 'mine', 100, Date.now() - 60_000);
    files.adopt(original);
    await files.forget('mine');
    files.adopt(original);
    expect(files.index.has('mine')).toBe(false);
  });

  it('a withdrawal survives a restart: load() reads the persisted tombstone, so the replay still stays out', async () => {
    const { files, saved } = ownFiles();
    const original = announce(alice, 'mine', 100, Date.now() - 60_000);
    files.adopt(original);
    await files.forget('mine');
    const restarted = ownFiles({ saved }).files;
    await restarted.load();
    restarted.adopt(original);
    expect(restarted.index.has('mine')).toBe(false);
    expect(restarted.ownRecords()).toEqual([]);
  });

  it('a replayed withdrawal does not drop a file its owner published again after it', () => {
    const { files } = ownFiles();
    files.adopt(announce(alice, 'mine', 100, 1));
    const old = tombstone('mine', 2);
    files.adopt(old);
    files.adopt(announce(alice, 'mine', 100, 3));
    files.adopt(old);
    expect(files.ownRecords()).toEqual([{ cid: 'mine', sizeBytes: 100 }]);
  });

  it('remembers a bounded number of withdrawals, the oldest forgotten first', async () => {
    const { files } = ownFiles({ maxWithdrawals: 2 });
    const originals = ['a', 'b', 'c'].map(cid => announce(alice, cid, 1, Date.now() - 60_000));
    for (const o of originals) files.adopt(o);
    for (const o of originals) await files.forget(o.cid);
    for (const o of originals) files.adopt(o);
    expect([...files.index.keys()]).toEqual(['a']);                  // only the evicted one's replay gets back in
  });
});

describe('OwnFiles.syncFromArchives — a fresh device learns its own files without the file topic (D8)', () => {
  const withdrawal = (signer: KeyPair, cid: string, timestamp: number) => ({
    cid, sizeBytes: 0, uploaderPub: alicePub, timestamp, removed: true,
    signature: signStorageMsg(fileRemovePayload(cid, alicePub, timestamp), signer),
  });

  it('takes the account\'s own signed records from the archive answer, and nothing else', async () => {
    const { files } = ownFiles();
    const asked: string[] = [];
    const changed = await files.syncFromArchives(async (owner) => {
      asked.push(owner);
      return [
        announce(alice, 'from-laptop', 100, 1),
        announce(mallory, 'planted', 10 ** 12, 2),          // in alice's name, not signed by her
        { ...announce(alice, 'foreign', 5, 3), uploaderPub: 'someone-else' },
      ];
    });
    expect(asked).toEqual([alicePub]);
    expect(changed).toBe(1);
    expect(files.ownRecords()).toEqual([{ cid: 'from-laptop', sizeBytes: 100 }]);
  });

  it('applies a withdrawal made on another device after the announcement it withdraws, whatever the answer\'s order', async () => {
    const { files } = ownFiles();
    await files.syncFromArchives(async () => [withdrawal(alice, 'gone', 2), announce(alice, 'gone', 100, 1)]);
    expect(files.index.has('gone')).toBe(false);
  });

  it('a second sync of the same answer changes nothing, and an unreachable archive is not an error', async () => {
    const { files } = ownFiles();
    const answer = [announce(alice, 'mine', 100, 1)];
    expect(await files.syncFromArchives(async () => answer)).toBe(1);
    expect(await files.syncFromArchives(async () => answer)).toBe(0);
    expect(await files.syncFromArchives(async () => { throw new Error('offline'); })).toBe(0);
    expect(files.ownRecords()).toEqual([{ cid: 'mine', sizeBytes: 100 }]);
  });
});

describe('how others keep an own file, for the fee', () => {
  it('is said once, at the file\'s old place in the order; other devices take it, and no replay takes it back', async () => {
    const a = ownFiles(), b = ownFiles();
    await a.files.announce('old', 1000, undefined, alicePub, alice);
    await a.files.announce('film', 4_000_000, 'video/mp4', alicePub, alice);
    const first = a.published.find(r => r.cid === 'film')!, at = first.timestamp;
    for (const r of a.published) b.files.adopt(r);
    expect(await a.files.keptIn('film', alicePub, false, alice)).toBe(false);
    expect(await a.files.keptIn('film', alicePub, true, alice)).toBe(true);
    expect(await a.files.keptIn('film', alicePub, true, alice)).toBe(false);
    const second = a.published.at(-1)!;
    expect(second).toMatchObject({ cid: 'film', timestamp: at, slices: true });
    expect([b.files.adopt(second), b.files.adopt(second), b.files.adopt(first)]).toEqual([true, false, false]);
    expect([a, b].map(x => x.files.index.get('film')!.formAdopted)).toEqual([undefined, true]);        // a device that also gives it out goes by this (storage-manager.ts → restate)
    for (const f of [a.files, b.files]) expect(f.filesOf(alicePub)).toEqual([{ cid: 'old', sizeBytes: 10_000, timestamp: expect.any(Number) }, { cid: 'film', sizeBytes: keptBytes(4_000_000, true), timestamp: at }]);
    expect(await a.files.keptIn('film', alicePub, false, alice)).toBe(true);
    expect((a.published.at(-1)!.formAt as number) > (second.formAt as number)).toBe(true);
    expect([b.files.adopt(a.published.at(-1)!), b.files.adopt(second), b.files.index.get('film')!.slices]).toEqual([true, false, false]);
  });

  it('a stranger cannot say it, it brings back no deleted file, and a restart and a new announcement keep it', async () => {
    const { files, saved, published } = ownFiles();
    files.adopt(announce(alice, 'mine', 2_000_000, 5));
    const said = { cid: 'mine', sizeBytes: 2_000_000, uploaderPub: alicePub, timestamp: 5, slices: true, formAt: 9 };
    expect(files.adopt({ ...said, signature: signStorageMsg(fileAnnouncePayload(said), mallory) })).toBe(false);
    expect(await files.keptIn('mine', 'somebody', true, alice)).toBe(false);
    await files.keptIn('mine', alicePub, true, alice);
    const again = ownFiles({ saved }).files;
    await again.load();
    expect(again.index.get('mine')).toMatchObject({ slices: true });
    await files.reannounce();
    expect(ownFiles().files.adopt(published.at(-1)!)).toBe(true);
    await files.forget('mine');
    expect([await files.keptIn('mine', alicePub, false, alice), files.adopt(published.at(-1)!), files.index.has('mine')]).toEqual([false, false, false]);
  });
});

describe('the public mark stays on this device and fails closed (D32 (a))', () => {
  it('is never published, by announce or reannounce', async () => {
    const { files, published, saved } = ownFiles();
    await files.announce('open', 1, 'image/png', alicePub, alice, true);
    await files.reannounce();
    expect(published).toHaveLength(2);
    for (const m of published) expect(m).not.toHaveProperty('public');
    expect(saved.get('open')).toMatchObject({ public: true });
    const restarted = ownFiles({ saved }).files;
    await restarted.load();
    expect(restarted.index.get('open')?.public).toBe(true);
  });

  it('is absent unless said, and on a record only another device announced; it survives a newer record of the same cid', async () => {
    const { files } = ownFiles();
    await files.announce('quiet', 1, undefined, alicePub, alice);
    files.adopt({ ...announce(alice, 'elsewhere', 5, 1), public: true });
    expect(files.index.get('quiet')).not.toHaveProperty('public');
    expect(files.index.get('elsewhere')).not.toHaveProperty('public');
    await files.announce('open', 1, undefined, alicePub, alice, true);
    expect(files.adopt(announce(alice, 'open', 1, Date.now() + 1_000))).toBe(true);
    expect(files.index.get('open')?.public).toBe(true);
  });
});
