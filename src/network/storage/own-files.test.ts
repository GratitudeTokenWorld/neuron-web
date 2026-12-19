import { describe, it, expect, beforeAll } from 'vitest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { signStorageMsg } from '../storage-signing';
import { fileAnnouncePayload, fileRemovePayload } from '../../engine/content/file-index';
import { OwnFiles } from './own-files';

/**
 * Announcements off the (global) file topic that name a LOCAL account. The
 * own-files index feeds the settlement's stored-bytes burn and is re-signed
 * with the owner's key by `reannounce` — so an unsigned record written into it
 * is a signing oracle and a lever on the owner's settlement.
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

describe('OwnFiles.onAnnouncement — only the account\'s own signature writes its index', () => {
  it('ignores an announcement in a local account\'s name that it did not sign — and reannounce never signs it', async () => {
    const { files, published } = ownFiles();
    files.onAnnouncement(announce(mallory, 'planted', 10 ** 12, 1));
    files.onAnnouncement({ cid: 'unsigned', sizeBytes: 5, uploaderPub: alicePub, timestamp: 1 });
    expect(files.index.has('planted')).toBe(false);
    expect(files.index.has('unsigned')).toBe(false);
    expect(files.ownRecords()).toEqual([]);
    await files.reannounce();
    expect(published).toEqual([]);
  });

  it('ignores a forged withdrawal of a local account\'s file', () => {
    const { files } = ownFiles();
    files.onAnnouncement(announce(alice, 'mine', 100, 1));
    files.onAnnouncement({
      cid: 'mine', sizeBytes: 0, uploaderPub: alicePub, timestamp: 2, removed: true,
      signature: signStorageMsg(fileRemovePayload('mine', alicePub, 2), mallory),
    });
    expect(files.index.has('mine')).toBe(true);
  });

  it('takes the account\'s own signed announcement and withdrawal (another device of the same account)', () => {
    const { files } = ownFiles();
    files.onAnnouncement(announce(alice, 'mine', 100, 1));
    expect(files.ownRecords()).toEqual([{ cid: 'mine', sizeBytes: 100 }]);
    files.onAnnouncement({
      cid: 'mine', sizeBytes: 0, uploaderPub: alicePub, timestamp: 2, removed: true,
      signature: signStorageMsg(fileRemovePayload('mine', alicePub, 2), alice),
    });
    expect(files.index.has('mine')).toBe(false);
  });
});

describe('OwnFiles.onAnnouncement — a replayed old record of the account\'s own changes nothing', () => {
  // A valid signature never expires, and gossip does not dedup a copy
  // re-published from another peer. Ordering by the same signer's clock is allowed (T3).
  const tombstone = (cid: string, timestamp: number) => ({
    cid, sizeBytes: 0, uploaderPub: alicePub, timestamp, removed: true,
    signature: signStorageMsg(fileRemovePayload(cid, alicePub, timestamp), alice),
  });

  it('a replayed announcement does not bring back a file its owner withdrew', () => {
    const { files } = ownFiles();
    const original = announce(alice, 'mine', 100, 1);
    files.onAnnouncement(original);
    files.onAnnouncement(tombstone('mine', 2));
    files.onAnnouncement(original);
    expect(files.index.has('mine')).toBe(false);
    expect(files.ownRecords()).toEqual([]);
  });

  it('nor one this device withdrew itself', async () => {
    const { files } = ownFiles();
    const original = announce(alice, 'mine', 100, Date.now() - 60_000);
    files.onAnnouncement(original);
    await files.forget('mine');
    files.onAnnouncement(original);
    expect(files.index.has('mine')).toBe(false);
  });

  it('a withdrawal survives a restart: load() reads the persisted tombstone, so the replay still stays out', async () => {
    const { files, saved } = ownFiles();
    const original = announce(alice, 'mine', 100, Date.now() - 60_000);
    files.onAnnouncement(original);
    await files.forget('mine');
    const restarted = ownFiles({ saved }).files;
    await restarted.load();
    restarted.onAnnouncement(original);
    expect(restarted.index.has('mine')).toBe(false);
    expect(restarted.ownRecords()).toEqual([]);
  });

  it('a replayed withdrawal does not drop a file its owner published again after it', () => {
    const { files } = ownFiles();
    files.onAnnouncement(announce(alice, 'mine', 100, 1));
    const old = tombstone('mine', 2);
    files.onAnnouncement(old);
    files.onAnnouncement(announce(alice, 'mine', 100, 3));
    files.onAnnouncement(old);
    expect(files.ownRecords()).toEqual([{ cid: 'mine', sizeBytes: 100 }]);
  });

  it('remembers a bounded number of withdrawals, the oldest forgotten first', async () => {
    const { files } = ownFiles({ maxWithdrawals: 2 });
    const originals = ['a', 'b', 'c'].map(cid => announce(alice, cid, 1, Date.now() - 60_000));
    for (const o of originals) files.onAnnouncement(o);
    for (const o of originals) await files.forget(o.cid);
    for (const o of originals) files.onAnnouncement(o);
    expect([...files.index.keys()]).toEqual(['a']);                  // only the evicted one's replay gets back in
  });
});
