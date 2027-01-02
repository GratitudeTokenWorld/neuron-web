import './test-data-dir.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import { countLiveFiles, payloadFor, selectFileRecords, tombstoneRetainMs } from '../src/engine/content/file-index.js';
import type { FileRecord } from '../src/engine/content/file-index.js';
import {
  archiveFileRecord, fileKey, fileStore, retireExpiredTombstones, setFileHumans, MAX_FILE_RECORDS, MAX_FUTURE_SKEW_MS,
} from './files.js';

const NOW = 1_800_000_000_000;
const CID = 'bafy-test-cid';

/** An uploader-signed announcement (or tombstone), exactly as gossiped. */
function fileRec(kp: { pub: string; priv: string }, timestamp: number, extra: Partial<FileRecord> = {}): FileRecord {
  const unsigned: FileRecord = { cid: CID, sizeBytes: 1234, timestamp, uploaderPub: kp.pub, signature: '', ...extra };
  return { ...unsigned, signature: sign(payloadFor(unsigned), kp.priv) };
}

beforeEach(() => { fileStore.clear(); });

describe('archiveFileRecord — accept/reject', () => {
  it('stores a validly signed record under (network, CID, uploader), and says so', async () => {
    const kp = generateKeyPair();
    const r = fileRec(kp, NOW);
    expect(await archiveFileRecord(r, 'testnet', NOW)).toBe(true);
    expect(fileStore.get(fileKey('testnet', r))).toEqual({ ...r, network: 'testnet' });
  });

  it('refuses a bad or foreign signature', async () => {
    const kp = generateKeyPair();
    expect(await archiveFileRecord({ ...fileRec(kp, NOW), signature: '00'.repeat(64) }, 'testnet', NOW)).toBe(false);
    // Signed by someone else on the uploader's behalf.
    const other = generateKeyPair();
    const forged = { ...fileRec(kp, NOW), signature: fileRec(other, NOW, { uploaderPub: kp.pub }).signature };
    expect(await archiveFileRecord(forged, 'testnet', NOW)).toBe(false);
    expect(fileStore.size).toBe(0);
  });

  it('refuses an inflated size riding a valid signature (payload is rebuilt from the record)', async () => {
    const kp = generateKeyPair();
    expect(await archiveFileRecord({ ...fileRec(kp, NOW), sizeBytes: 10 ** 12 }, 'testnet', NOW)).toBe(false);
  });

  it('takes a later word on how the file is kept, at the same place in the order; never an older one, nor one from the future', async () => {
    const kp = generateKeyPair(), plain = fileRec(kp, NOW), sliced = fileRec(kp, NOW, { slices: true, formAt: NOW + 1 }), back = fileRec(kp, NOW, { slices: false, formAt: NOW + 2 });
    const put = (r: FileRecord) => archiveFileRecord(r, 'testnet', NOW);
    expect([await put(plain), await put(sliced), await put(plain), await put(back), await put(sliced)]).toEqual([true, true, false, true, false]);
    expect(fileStore.get(fileKey('testnet', plain))).toMatchObject({ slices: false, timestamp: NOW });
    expect(await put(fileRec(kp, NOW, { slices: true, formAt: NOW + MAX_FUTURE_SKEW_MS + 1 }))).toBe(false);
    expect(await put(fileRec(kp, NOW + 1, { removed: true, sizeBytes: 0 }))).toBe(true);
    expect(await put(fileRec(kp, NOW, { slices: true, formAt: NOW + 3 }))).toBe(false);          // deleted is deleted
  });

  it('refuses malformed records before any crypto', async () => {
    const kp = generateKeyPair();
    expect(await archiveFileRecord(null, 'testnet', NOW)).toBe(false);
    expect(await archiveFileRecord({ ...fileRec(kp, NOW), cid: '' }, 'testnet', NOW)).toBe(false);
    expect(await archiveFileRecord({ ...fileRec(kp, NOW), timestamp: -1 }, 'testnet', NOW)).toBe(false);
  });

  it('refuses a claimed time more than 5 min in the future, accepts one at the bound', async () => {
    const kp = generateKeyPair();
    expect(await archiveFileRecord(fileRec(kp, NOW + MAX_FUTURE_SKEW_MS + 1), 'testnet', NOW)).toBe(false);
    expect(await archiveFileRecord(fileRec(kp, NOW + MAX_FUTURE_SKEW_MS), 'testnet', NOW)).toBe(true);
    expect(MAX_FUTURE_SKEW_MS).toBe(5 * 60_000);
  });

  it('newest wins per uploader: older or EQUAL timestamps are refused, newer replaces', async () => {
    const kp = generateKeyPair();
    expect(await archiveFileRecord(fileRec(kp, NOW), 'testnet', NOW)).toBe(true);
    expect(await archiveFileRecord(fileRec(kp, NOW - 1), 'testnet', NOW)).toBe(false);
    expect(await archiveFileRecord(fileRec(kp, NOW, { sizeBytes: 99 }), 'testnet', NOW)).toBe(false);
    expect(await archiveFileRecord(fileRec(kp, NOW + 1, { sizeBytes: 99 }), 'testnet', NOW)).toBe(true);
    expect(fileStore.size).toBe(1);
    expect([...fileStore.values()][0].sizeBytes).toBe(99);
  });

  it('a stale re-announcement can never revive its uploader\'s withdrawal', async () => {
    const kp = generateKeyPair();
    expect(await archiveFileRecord(fileRec(kp, NOW), 'testnet', NOW)).toBe(true);
    expect(await archiveFileRecord(fileRec(kp, NOW + 10, { removed: true }), 'testnet', NOW)).toBe(true);
    expect(await archiveFileRecord(fileRec(kp, NOW + 5), 'testnet', NOW)).toBe(false);
    expect([...fileStore.values()][0].removed).toBe(true);   // stored, not deleted
  });

  it("a stranger's future-dated tombstone cannot replace the owner's record (SCREENING.md §15)", async () => {
    const owner = generateKeyPair();
    const stranger = generateKeyPair();
    expect(await archiveFileRecord(fileRec(owner, NOW), 'testnet', NOW)).toBe(true);
    // A stranger can only ever sign as themselves; it lands in its OWN row.
    expect(await archiveFileRecord(fileRec(stranger, NOW + 60_000, { removed: true }), 'testnet', NOW)).toBe(true);
    expect(fileStore.size).toBe(2);
    const ownerRow = fileStore.get(fileKey('testnet', { cid: CID, uploaderPub: owner.pub }))!;
    expect(ownerRow.removed).toBeUndefined();
  });
});

describe('a withdrawal that takes back what its signer dated ahead (`upTo`)', () => {
  const YEAR = 365 * 24 * 3_600_000;
  const put = (r: FileRecord, now = NOW) => archiveFileRecord(r, 'testnet', now);

  it('is taken in by its own time and beats all dated before the other; neither can be changed by who passes it on', async () => {
    const kp = generateKeyPair(), gone = fileRec(kp, NOW, { removed: true, sizeBytes: 0, upTo: NOW + YEAR });
    const { upTo: _, ...without } = gone;
    for (const bad of [without, { ...gone, upTo: NOW + 2 * YEAR }, fileRec(kp, NOW, { upTo: NOW + 1 }), fileRec(kp, NOW, { removed: true, upTo: NOW }), fileRec(kp, NOW + MAX_FUTURE_SKEW_MS + 1, { removed: true, upTo: NOW + YEAR })]) expect(await put(bad)).toBe(false);
    expect([await put(fileRec(kp, NOW)), await put(gone), await put(fileRec(kp, NOW + YEAR - 1), NOW + YEAR), await put(fileRec(kp, NOW + YEAR + 1), NOW + YEAR + 1)]).toEqual([true, true, false, true]);
  });

  it('is kept its two years, also when the clock that signed it was far behind, and no longer for naming a day far ahead', async () => {
    const [behind, ahead] = [generateKeyPair(), generateKeyPair()], retain = tombstoneRetainMs();
    await put(fileRec(behind, 1_000, { removed: true, upTo: NOW }));
    await put(fileRec(ahead, NOW, { removed: true, upTo: NOW + 1_000 * YEAR }));
    retireExpiredTombstones(NOW + retain);
    expect(fileStore.size).toBe(2);
    retireExpiredTombstones(NOW + retain + 1);
    expect(fileStore.size).toBe(0);
  });

  it('a day far ahead does not lead the page of withdrawals', () => {
    const [a, b] = [generateKeyPair(), generateKeyPair()], page = selectFileRecords([fileRec(a, NOW - 9, { removed: true, upTo: NOW + YEAR }), fileRec(b, NOW, { removed: true })], { withdrawn: true }, NOW);
    expect(page.map(r => r.uploaderPub)).toEqual([b.pub, a.pub]);
  });
});

describe('retireExpiredTombstones', () => {
  it('retires tombstones past retention and keeps younger ones and every live record', async () => {
    const a = generateKeyPair();
    const b = generateKeyPair();
    const c = generateKeyPair();
    const retain = tombstoneRetainMs();
    const oldT = NOW - retain - 1;
    await archiveFileRecord(fileRec(a, oldT, { removed: true }), 'testnet', NOW);   // expired tombstone
    await archiveFileRecord(fileRec(b, NOW - retain, { removed: true }), 'testnet', NOW); // exactly at the cut: kept
    await archiveFileRecord(fileRec(c, oldT), 'testnet', NOW);                       // ancient but LIVE: kept
    expect(fileStore.size).toBe(3);
    retireExpiredTombstones(NOW);
    expect(fileStore.size).toBe(2);
    expect(fileStore.has(fileKey('testnet', { cid: CID, uploaderPub: a.pub }))).toBe(false);
    expect(fileStore.has(fileKey('testnet', { cid: CID, uploaderPub: b.pub }))).toBe(true);
    expect(fileStore.has(fileKey('testnet', { cid: CID, uploaderPub: c.pub }))).toBe(true);
  });
});

describe('the cap', () => {
  it('a flood of newer records from free keys pushes out its own, not a person\'s', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const person = generateKeyPair(), free = generateKeyPair();
    setFileHumans((_n, pub) => (pub === person.pub ? pub : undefined));
    try {
      const r = fileRec(person, NOW - 1_000_000);
      await archiveFileRecord(r, 'testnet', NOW);
      const junk = { ...fileRec(free, NOW), network: 'testnet' };
      for (let i = 0; fileStore.size < MAX_FILE_RECORDS; i++) fileStore.set(`testnet:j${i}:${free.pub}`, junk);
      expect(await archiveFileRecord(fileRec(free, NOW), 'testnet', NOW)).toBe(true);
      expect(fileStore.size).toBeLessThan(MAX_FILE_RECORDS);
      expect(fileStore.has(fileKey('testnet', r))).toBe(true);
    } finally { setFileHumans(() => undefined); vi.restoreAllMocks(); }
  });

  it('one person\'s flood, over any number of devices, pushes out neither the records of an owner long away nor its deletions', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const away = generateKeyPair(), phone = generateKeyPair(), laptop = generateKeyPair();
    setFileHumans((_n, pub) => (pub === away.pub ? 'away' : 'flooder'));
    try {
      const kept = fileRec(away, NOW - 1_000_000_000), gone = fileRec(away, NOW - 1_000_000_000, { cid: 'bafy-other', removed: true });
      for (const r of [kept, gone]) expect(await archiveFileRecord(r, 'testnet', NOW)).toBe(true);
      const junk = [phone, laptop].map(by => ({ ...fileRec(by, NOW), network: 'testnet' }));
      for (let i = 0; fileStore.size < MAX_FILE_RECORDS; i++) fileStore.set(`testnet:j${i}`, junk[i % 2]!);
      expect(await archiveFileRecord(fileRec(phone, NOW), 'testnet', NOW)).toBe(true);
      expect(fileStore.size).toBeLessThan(MAX_FILE_RECORDS);
      expect(fileStore.has(fileKey('testnet', kept))).toBe(true);
      expect(fileStore.get(fileKey('testnet', gone))?.removed).toBe(true);
    } finally { setFileHumans(() => undefined); vi.restoreAllMocks(); }
  });
});

describe('asking by file, by owner, and for the newest', () => {
  const rec = (i: number, cid: string, owner: string, network = 'testnet', removed?: true) => ({ cid, sizeBytes: 1, timestamp: i, uploaderPub: owner, signature: 's', network, ...(removed && { removed }) });

  it('says what a walk over all rows says, whatever was stored, replaced, withdrawn, deleted or trimmed', () => {
    let x = 7;
    const rnd = (n: number) => (x = (x * 1103515245 + 12345) % 2147483648) % n;
    for (let i = 0; i < 6_000; i++) {
      const r = rec(i, `c${rnd(40)}`, `o${rnd(15)}`, rnd(5) ? 'testnet' : 'mainnet', rnd(4) ? undefined : true), key = fileKey(r.network, r);
      if (rnd(6) === 0) fileStore.delete(key); else fileStore.set(key, r);
      if (i === 3_000) fileStore.clear();
      if (i % 50) continue;
      for (const network of ['testnet', 'mainnet']) {
        const all = [...fileStore.values()].filter(v => v.network === network), c = `c${rnd(40)}`, o = `o${rnd(15)}`;
        expect(fileStore.live(network)).toBe(countLiveFiles(all));
        for (const q of [{ cid: c }, { cid: c, owner: o }, { cid: c, withdrawn: true }]) expect(selectFileRecords(fileStore.ofCid(network, c), q)).toEqual(selectFileRecords(all, q));
        expect(selectFileRecords(fileStore.ofOwner(network, o), { owner: o })).toEqual(selectFileRecords(all, { owner: o }));
        for (const w of [true, false]) expect(fileStore.newest(network, w, 9, i * 1_000_000)).toEqual(selectFileRecords(all, { withdrawn: w || undefined, limit: 9 }));
      }
    }
    fileStore.clear();
    expect([fileStore.live('testnet'), fileStore.ofCid('testnet', 'c1'), fileStore.newest('testnet', false, 5)]).toEqual([0, [], []]);
  });

  it('with many rows, a question about one file or owner reads only theirs, and the newest are read again only now and then', () => {
    for (let i = 0; i < 20_000; i++) fileStore.set(`testnet:c${i}:o${i % 100}`, rec(i, `c${i}`, `o${i % 100}`));
    const walks = vi.spyOn(fileStore, 'values');
    expect(fileStore.ofCid('testnet', 'c7')).toHaveLength(1);
    expect(fileStore.ofOwner('testnet', 'o7')).toHaveLength(200);
    expect(fileStore.live('testnet')).toBe(20_000);
    expect(walks).not.toHaveBeenCalled();
    expect(fileStore.newest('testnet', false, 2, 1_000).map(r => r.cid)).toEqual(['c19999', 'c19998']);
    fileStore.set('testnet:new:o1', rec(30_000, 'new', 'o1'));
    fileStore.newest('testnet', false, 2, 1_400);
    expect(walks).toHaveBeenCalledTimes(1);
    expect(fileStore.newest('testnet', false, 1, 1_600).map(r => r.cid)).toEqual(['new']);
    walks.mockRestore();
  });
});
