import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { signStorageMsg } from '../storage-signing';
import { fileAnnouncePayload, fileRemovePayload, selectFileRecords, tombstoneRetainMs, FILE_QUERY_LIMIT_MAX, type FileRecord } from '../../engine/content/file-index';
import { keptBytes } from './kept';
import { ASK_BY_NAME_A_ROUND, OwnFiles, TELL_AGAIN_A_ROUND } from './own-files';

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
function ownFiles(opts: { maxWithdrawals?: number; saved?: Map<string, unknown>; kept?: Map<string, string> } = {}) {
  const published: Array<Record<string, unknown>> = [];
  const saved = opts.saved ?? new Map<string, unknown>(), kept = opts.kept ?? new Map<string, string>();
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
    memory: { get: k => kept.get(k) ?? null, set: (k, v) => { kept.set(k, v); } },
  }, opts.maxWithdrawals);
  return { files, published, saved, kept };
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
    await files.forget('mine', alicePub, Date.now());
    files.adopt(original);
    expect(files.index.has('mine')).toBe(false);
  });

  it('a withdrawal survives a restart: load() reads the persisted tombstone, so the replay still stays out', async () => {
    const { files, saved } = ownFiles();
    const original = announce(alice, 'mine', 100, Date.now() - 60_000);
    files.adopt(original);
    await files.forget('mine', alicePub, Date.now());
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
    for (const o of originals) await files.forget(o.cid, alicePub, Date.now());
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

describe('more withdrawals on another device than one page shows', () => {
  const gone = (cid: string, timestamp: number) => ({ cid, sizeBytes: 0, uploaderPub: alicePub, timestamp, removed: true, signature: signStorageMsg(fileRemovePayload(cid, alicePub, timestamp), alice) });
  const names = Array.from({ length: FILE_QUERY_LIMIT_MAX + 50 }, (_, i) => `f${String(i).padStart(3, '0')}`);

  it('each is heard of after a few rounds, twenty asked by name in each; a file still there stays', async () => {
    const { files } = ownFiles();
    for (const c of [...names, 'kept']) files.adopt(announce(alice, c, 1, 1_000));
    // A relay that missed them all goes on showing these files as live.
    const relay: FileRecord[] = [...names.map((c, i) => gone(c, 2_000 + i)), announce(alice, 'kept', 1, 1_000)];
    const page = async () => [...names.slice(0, 50).map(c => announce(alice, c, 1, 1_000)), ...selectFileRecords(relay, { owner: alicePub, withdrawn: true, limit: FILE_QUERY_LIMIT_MAX })] as never[];
    const asked: string[] = [], rounds: number[] = [];
    while (files.index.size > 1 && rounds.length < 10) {
      const n = asked.length;
      await files.syncFromArchives(page, async (owner, cid) => { asked.push(cid); return selectFileRecords(relay, { owner, cid }) as never[]; });
      rounds.push(asked.length - n);
    }
    expect([[...files.index.keys()], rounds]).toEqual([['kept'], [ASK_BY_NAME_A_ROUND, ASK_BY_NAME_A_ROUND, 11]]);
  });

  it('nobody is asked by name while the page has room, and one nobody answers for holds up no other', async () => {
    const { files } = ownFiles(), asked: string[] = [];
    for (const c of names.slice(0, ASK_BY_NAME_A_ROUND + 1)) files.adopt(announce(alice, c, 1, 1_000));
    const named = async (_: string, cid: string) => { asked.push(cid); throw new Error('no relay'); };
    await files.syncFromArchives(async () => Array.from({ length: FILE_QUERY_LIMIT_MAX - 1 }, (_, i) => gone(`x${i}`, 2_000)), named);
    expect(asked).toEqual([]);
    const full = async () => Array.from({ length: FILE_QUERY_LIMIT_MAX }, (_, i) => gone(`x${i}`, 2_000));
    await files.syncFromArchives(full, named);
    await files.syncFromArchives(full, named);
    expect(asked.slice(0, ASK_BY_NAME_A_ROUND + 1)).toEqual(names.slice(0, ASK_BY_NAME_A_ROUND + 1));
  });
});

describe('a disk that does not take a record', () => {
  it('ends neither the round nor the program: a deletion heard from another device is written down later', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {}), saved = new Map<string, unknown>(), { files, published } = ownFiles({ saved });
    files.adopt(announce(alice, 'mine', 1, 1_000));
    files.adopt(announce(alice, 'other', 1, 1_000));
    const set = saved.set.bind(saved);
    saved.set = () => { throw new Error('ENOSPC'); };
    files.adopt({ cid: 'mine', uploaderPub: alicePub, sizeBytes: 0, timestamp: 2_000, removed: true, signature: signStorageMsg(fileRemovePayload('mine', alicePub, 2_000), alice) });
    await files.reannounce();
    expect([published.map(p => p.cid), files.index.has('mine')]).toEqual([['other'], false]);
    saved.set = set;
    await files.reannounce();
    expect(saved.get('mine')).toMatchObject({ removed: true, timestamp: 2_000 });
    warn.mockRestore();
  });

  it('a file is announced all the same, here, from another device or kept in another way', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {}), saved = new Map<string, unknown>(), { files, published } = ownFiles({ saved });
    saved.set = () => { throw new Error('ENOSPC'); };
    await files.announce('mine', 1, undefined, alicePub, alice);
    expect(files.adopt(announce(alice, 'theirs', 1, 1_000))).toBe(true);
    expect(await files.keptIn('mine', alicePub, true, alice)).toBe(true);
    await new Promise(r => setTimeout(r));                             // a rejection nobody caught fails the run
    expect([published.map(p => [p.cid, p.slices]), [...files.index.keys()], warn.mock.calls.length]).toEqual([[['mine', undefined], ['mine', true]], ['mine', 'theirs'], 3]);
    warn.mockRestore();
  });
});

describe('a device opened for a few minutes at a time', () => {
  afterEach(() => { vi.useRealTimers(); });
  const N = 3 * ASK_BY_NAME_A_ROUND;
  const names = Array.from({ length: N }, (_, i) => `f${String(i).padStart(3, '0')}`);

  it('goes on at each start where it ended: every file is asked about by name, every untold deletion told', async () => {
    const saved = new Map<string, unknown>(), kept = new Map<string, string>(), named = new Set<string>();
    for (const c of names) saved.set(c, { cid: c, sizeBytes: 1, uploaderPub: alicePub, timestamp: 1_000 });
    const page = async () => Array.from({ length: FILE_QUERY_LIMIT_MAX }, (_, i) => ({ cid: `x${i}`, uploaderPub: 'nobody', removed: true }));
    for (let start = 0; start < 3; start++) {
      const { files } = ownFiles({ saved, kept });
      await files.load();
      await files.syncFromArchives(page, async (_, cid) => { named.add(cid); return []; });
    }
    expect(named.size).toBe(N);

    vi.useFakeTimers({ now: 1_000_000_000_001 });
    const untold = new Map<string, unknown>(), told = new Set<unknown>();
    for (const c of names) untold.set(c, { cid: c, sizeBytes: 0, uploaderPub: alicePub, timestamp: 1_000_000_000_000, removed: true, untold: true });
    for (let start = 0; start < 3; start++) {
      const { files, published } = ownFiles({ saved: untold, kept });
      await files.load();
      files.setArchiveProbe(async () => ({ present: false, removed: false }));
      await files.reannounce();
      for (const r of published) told.add(r.cid);
    }
    expect([TELL_AGAIN_A_ROUND, told.size]).toEqual([ASK_BY_NAME_A_ROUND, N]);
  });
});

describe('a withdrawal no archive has shown is told again until one does', () => {
  const at = 1_000_000_000_000;
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const quiet = () => { for (const m of ['log', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {}); };
  const now = (t: number) => { vi.useFakeTimers({ now: t }); };
  const removals = (published: Array<Record<string, unknown>>) => published.filter(r => r.removed).map(r => [r.cid, r.timestamp]);

  it('also after a restart, signed by its account, and never once it is shown', async () => {
    now(at + 1);
    const first = ownFiles();
    await first.files.forget('gone', alicePub, at, true);
    const { files, published, saved } = ownFiles({ saved: first.saved });
    await files.load();
    let shown: number | undefined;
    const probe = vi.fn(async () => ({ present: shown !== undefined, removed: true, at: shown }));
    files.setArchiveProbe(probe);
    await files.reannounce();
    expect(removals(published)).toEqual([['gone', at]]);
    expect(published[0]).not.toHaveProperty('untold');
    expect(ownFiles().files.adopt(published[0]!)).toBe(true);       // another device of the account takes it
    shown = at - 1;                                                  // an older withdrawal: holders asked again after it refuse that one
    await files.reannounce();
    expect(removals(published)).toHaveLength(2);
    shown = at;
    await files.reannounce();
    await files.reannounce();
    expect([removals(published).length, probe.mock.calls.length, saved.get('gone')]).toEqual([2, 3, { cid: 'gone', uploaderPub: alicePub, sizeBytes: 0, timestamp: at, removed: true }]);
  });

  it('one dated ahead, for the clock was set back, is told with the present time beside it', async () => {
    now(at);
    const first = ownFiles();
    await first.files.forget('gone', alicePub, at + 1_000_000, true);
    now(at + 5);
    const { files, published, saved } = ownFiles({ saved: first.saved });
    await files.load();
    let shown = at;
    files.setArchiveProbe(async () => ({ present: true, removed: true, at: shown }));
    await files.reannounce();
    expect(published).toEqual([expect.objectContaining({ cid: 'gone', timestamp: at + 5, upTo: at + 1_000_000 })]);
    expect([ownFiles().files.adopt(published[0]!), files.withdrawnAt('gone'), files.lastWithdrawal()]).toEqual([true, at + 1_000_000, at]);
    shown = at + 1_000_000;
    await files.reannounce();
    expect([published.length, saved.get('gone')]).toEqual([1, { cid: 'gone', uploaderPub: alicePub, sizeBytes: 0, timestamp: at, upTo: at + 1_000_000, removed: true }]);
  });

  it('one made while the clock was ahead counts from when that is found out, not from the time still to come; what it takes back stays', async () => {
    const ahead = at + 365 * 86_400_000;
    for (const untold of [true, false]) {
      now(ahead);
      const { files, saved } = ownFiles();
      await files.forget('gone', alicePub, ahead, untold);
      now(at);
      await files.reannounce();
      now(at + 3 * 86_400_000);
      await files.reannounce();
      const again = ownFiles({ saved });
      await again.files.load();
      for (const f of [files, again.files]) expect([f.lastWithdrawal(), f.withdrawnAt('gone')]).toEqual([at, ahead]);
      expect('untold' in (saved.get('gone') as object)).toBe(untold);
    }
  });

  it('with no archive answering it is told all the same; the four attempts after a deletion end with the mark or without it', async () => {
    quiet(); now(at + 1);
    const { files, published, saved } = ownFiles();
    files.setArchiveProbe(async () => { throw new Error('no archive answered'); });
    await files.forget('gone', alicePub, at, true);
    const lost = files.confirm('gone', alicePub, at, () => {});
    await vi.advanceTimersByTimeAsync(200_000);
    await lost;
    expect(saved.get('gone')).toMatchObject({ untold: true });
    await files.reannounce();
    expect(removals(published)).toEqual([['gone', at]]);
    files.setArchiveProbe(async () => ({ present: true, removed: true, at }));
    const told = files.confirm('gone', alicePub, at, () => {});
    await vi.advanceTimersByTimeAsync(5_000);
    await told;
    expect(saved.get('gone')).not.toHaveProperty('untold');
  });

  it('a round asks about a few, in turn: those nobody confirms do not hold up the next', async () => {
    now(at + 1);
    const { files } = ownFiles(), names = Array.from({ length: TELL_AGAIN_A_ROUND + 1 }, (_, i) => `f${String(i).padStart(3, '0')}`);
    for (const n of names) await files.forget(n, alicePub, at, true);
    const asked: string[] = [];
    files.setArchiveProbe(async cid => { asked.push(cid); return { present: false, removed: false }; });
    await files.reannounce();
    expect(asked).toEqual(names.slice(0, TELL_AGAIN_A_ROUND));
    await files.reannounce();
    expect(asked.slice(TELL_AGAIN_A_ROUND)).toEqual([names.at(-1), ...names.slice(0, TELL_AGAIN_A_ROUND - 1)]);
  });

  it('a file published again is never withdrawn by it, not even while the archives are being asked', async () => {
    now(at + 1);
    const { files, published, saved } = ownFiles();
    await files.forget('mine', alicePub, at, true);
    for (const answer of [{ present: false, removed: false }, { present: true, removed: true, at: at + 1_000 }]) {
      await files.forget('mine', alicePub, Date.now() + 1, true);
      files.setArchiveProbe(async () => { files.adopt(announce(alice, 'mine', 100, Date.now() + 2)); return answer; });
      await files.reannounce();
      expect(saved.get('mine')).toMatchObject({ sizeBytes: 100 });
      vi.setSystemTime(Date.now() + 10);
    }
    await files.reannounce();
    expect(removals(published)).toEqual([]);
  });

  it('not past the time an archive keeps it: none could show it', async () => {
    now(at + tombstoneRetainMs() + 1);
    const { files, published, saved } = ownFiles();
    await files.forget('gone', alicePub, at, true);
    files.setArchiveProbe(async () => ({ present: false, removed: false }));
    await files.reannounce();
    expect([published, saved.get('gone')]).toEqual([[], expect.not.objectContaining({ untold: true })]);
  });

  it('a withdrawal older than the announcement takes nothing away, and a repeated one does not undo what is known', async () => {
    now(at + 1);
    const { files, saved } = ownFiles();
    files.adopt(announce(alice, 'mine', 100, at));
    await files.forget('mine', alicePub, at - 1);
    expect([files.index.has('mine'), files.withdrawnAt('mine')]).toEqual([true, undefined]);
    await files.forget('mine', alicePub, at + 1, true);
    await files.forget('mine', alicePub, at);
    expect([files.index.has('mine'), files.withdrawnAt('mine'), saved.get('mine')]).toEqual([false, at + 1, { cid: 'mine', uploaderPub: alicePub, sizeBytes: 0, timestamp: at + 1, removed: true, untold: true }]);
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
    await files.forget('mine', alicePub, Date.now());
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
