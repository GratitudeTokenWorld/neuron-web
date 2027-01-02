import { TEST_DATA_DIR } from './test-data-dir.js';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { existsSync, promises as fs, readFileSync } from 'fs';
import { join } from 'path';
import type { AddressInfo } from 'net';
import { generateKeyPair, sign, type KeyPair } from '../src/engine/core/keys.js';
import { holderListPayload, maxListAgeMs, MAX_LISTS_PER_ANSWER, type HolderList } from '../src/engine/content/holder-list.js';
import { payloadFor, tombstoneRetainMs, type FileRecord } from '../src/engine/content/file-index.js';
import { encodeBlock } from '../src/engine/core/block.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { createSubOpenBlock, MAX_SUBS_PER_PARENT } from '../src/engine/core/sub-accounts.js';
import { HOLDER_LISTS_FILE } from './config.js';
import { archivedRootOf, archiveEngineBlock, clearEngineBlocks } from './engine-blocks.js';
import { TestChain } from './test-chains.js';
import { archiveFileRecord, clearFiles, fileStore, retireExpiredTombstones, MAX_FUTURE_SKEW_MS } from './files.js';
import {
  acceptHolderList, clearHolderLists, handleHolderListPost, holderListsFor, holderListStore, loadHolderLists, saveHolderLists,
  sweepHolderLists, MAX_HOLDER_LISTS,
} from './holder-lists.js';
import { createRelayHttpServer } from './http.js';
import { HOLDER_LIST_POST_IP_MAX, ipHolderListPostLog } from './rate-limit.js';

const NOW = 1_800_000_000_000;
const CID = 'bafy-list-cid';
const id = (n: number) => '03' + n.toString(16).padStart(64, '0');
const alice = generateKeyPair(), bob = generateKeyPair();
const yes = () => true;

function list(kp: KeyPair, timestamp: number, over: Partial<HolderList> = {}): HolderList {
  const l = { cid: CID, owner: kp.pub, timestamp, holders: [id(1), id(2)], standIns: [id(5)], parts: 'ab'.repeat(32), ...over };
  return { ...l, signature: sign(holderListPayload(l, 'testnet'), kp.priv) };
}
function row(kp: KeyPair, timestamp: number, removed?: true, cid = CID): Promise<boolean> {
  const r: FileRecord = { cid, sizeBytes: removed ? 0 : 1, timestamp, uploaderPub: kp.pub, signature: '', ...(removed && { removed }) };
  return archiveFileRecord({ ...r, signature: sign(payloadFor(r), kp.priv) }, 'testnet', NOW);
}
const accept = (raw: unknown, opened = yes) => acceptHolderList(raw, 'testnet', NOW, opened);
const served = (now = NOW) => holderListsFor(fileStore.values(), now);

beforeEach(() => { clearFiles(); clearHolderLists(); clearEngineBlocks(); ipHolderListPostLog.clear(); vi.restoreAllMocks(); });

describe('acceptHolderList', () => {
  it('stores the owner\'s signed list and serves the signed fields only', async () => {
    await row(alice, NOW - 1);
    expect(accept({ ...list(alice, NOW), addr: 'victim' })).toBe('stored');
    expect(served()).toEqual([list(alice, NOW)]);
  });

  it('refuses, each for its own reason, and stores nothing', async () => {
    expect(accept(list(alice, NOW))).toBe('no-live-record');
    await row(alice, NOW - 1);
    expect(accept({ ...list(alice, NOW), holders: ['victim-address'] })).toBe('malformed');
    expect(accept(list(alice, NOW, { private: true }))).toBe('private');
    expect(accept(list(alice, NOW + MAX_FUTURE_SKEW_MS + 1))).toBe('future');
    expect(accept(list(alice, NOW - 2))).toBe('no-live-record');                                    // from before the announcement
    expect(accept(list(alice, NOW, { cid: 'another' }))).toBe('no-live-record');
    expect(accept({ ...list(alice, NOW), signature: list(bob, NOW, { owner: alice.pub }).signature })).toBe('bad-signature');
    expect(accept({ ...list(alice, NOW), holders: [id(9)] })).toBe('bad-signature');
    expect(acceptHolderList(list(alice, NOW), 'mainnet', NOW, yes)).toBe('no-live-record');
    expect(accept(list(alice, NOW), () => false)).toBe('no-attested-open');
    expect(holderListStore.size).toBe(0);
  });

  it('the owner must have an attested open ARCHIVED here (the real gate)', async () => {
    const c = new TestChain();
    await row(c.kp, NOW - 1);
    expect(acceptHolderList(list(c.kp, NOW), 'testnet', NOW)).toBe('no-attested-open');
    archiveEngineBlock(encodeBlock(c.blocks[0]!), 'testnet');
    expect(acceptHolderList(list(c.kp, NOW), 'testnet', NOW)).toBe('stored');
  });

  it('an older or equal list never replaces a newer one; owners do not order each other', async () => {
    await row(alice, NOW - 9); await row(bob, NOW - 9);
    expect(accept(list(alice, NOW - 1))).toBe('stored');
    expect(accept(list(alice, NOW - 1, { holders: [id(7)] }))).toBe('stale');
    expect(accept(list(alice, NOW - 2))).toBe('stale');
    expect(accept(list(bob, NOW - 5))).toBe('stored');
    expect(accept(list(alice, NOW, { holders: [id(3)] }))).toBe('stored');
    expect(served().map(l => [l.owner, l.timestamp, l.holders.length]).sort()).toEqual(
      [[alice.pub, NOW, 1], [bob.pub, NOW - 5, 2]].sort());
  });
});

describe('withdrawal removes the list, in either order', () => {
  it('list, then tombstone: not served at once, erased by the sweep', async () => {
    await row(alice, NOW - 9);
    accept(list(alice, NOW - 8));
    await row(alice, NOW - 7, true);
    expect(served()).toEqual([]);
    expect(sweepHolderLists()).toBe(1);
    expect(holderListStore.size).toBe(0);
  });

  it('tombstone, then list: refused, and so is a replay once the file is announced again or the tombstone retired', async () => {
    await row(alice, NOW - 9);
    const old = list(alice, NOW - 8);
    await row(alice, NOW - 7, true);
    expect(accept(old)).toBe('no-live-record');
    await row(alice, NOW - 6);
    expect(accept(old)).toBe('no-live-record');
    await row(alice, NOW - 5, true);
    retireExpiredTombstones(NOW + tombstoneRetainMs());
    expect(fileStore.size).toBe(0);
    expect(accept(old)).toBe('no-live-record');
  });

  it('a list dated after the withdrawal (another device that has not heard of it) is refused and never served', async () => {
    await row(alice, NOW - 9);
    accept(list(alice, NOW - 1));
    await row(alice, NOW - 7, true);
    expect(served()).toEqual([]);
    expect(sweepHolderLists(NOW)).toBe(1);
    expect(accept(list(alice, NOW))).toBe('no-live-record');
  });

  it('the sweep keeps a list whose record stands, and drops one whose record is gone', async () => {
    await row(alice, NOW - 9); await row(bob, NOW - 9);
    accept(list(alice, NOW)); accept(list(bob, NOW));
    for (const [k, r] of fileStore) if (r.uploaderPub === bob.pub) fileStore.delete(k);
    expect(sweepHolderLists()).toBe(1);
    expect(served().map(l => l.owner)).toEqual([alice.pub]);
  });
});

describe('a list expires before the withdrawal that ended it is forgotten', () => {
  it('record and list replayed together after the tombstone retired bring no holder back', async () => {
    const oldRow: FileRecord = { cid: CID, sizeBytes: 1, timestamp: NOW - 9, uploaderPub: alice.pub, signature: '' };
    const old = { row: { ...oldRow, signature: sign(payloadFor(oldRow), alice.priv) }, list: list(alice, NOW - 8) };
    await archiveFileRecord(old.row, 'testnet', NOW);
    expect(accept(old.list)).toBe('stored');
    await row(alice, NOW - 7, true);
    sweepHolderLists(NOW);
    const later = NOW + tombstoneRetainMs();
    retireExpiredTombstones(later);
    expect(await archiveFileRecord(old.row, 'testnet', later)).toBe(true);
    expect(acceptHolderList(old.list, 'testnet', later, yes)).toBe('expired');
    expect(served(later)).toEqual([]);
  });

  it('a list its owner stopped renewing is not served past its age, and the sweep erases it', async () => {
    await row(alice, NOW - 9);
    accept(list(alice, NOW));
    expect(served(NOW + maxListAgeMs())).toHaveLength(1);
    expect(sweepHolderLists(NOW + maxListAgeMs())).toBe(0);
    expect(served(NOW + maxListAgeMs() + 1)).toEqual([]);
    expect(sweepHolderLists(NOW + maxListAgeMs() + 1)).toBe(1);
  });
});

describe('one human, one share (a main and its sub-accounts)', () => {
  it('17 keys of one human take one place in an answer, never the honest list\'s', async () => {
    const main = new TestChain(), honest = new TestChain();
    for (const c of [main, honest]) archiveEngineBlock(encodeBlock(c.blocks[0]!), 'testnet');
    const keys = [main.kp];
    for (let i = 0; i < MAX_SUBS_PER_PARENT; i++) {
      const child = generateKeyPair();
      archiveEngineBlock(encodeBlock(createSubOpenBlock(
        { network: 'testnet', child, parent: main.kp, label: `d${i}`, timestamp: 2_000 }, new AccountAccumulator())), 'testnet');
      expect(archivedRootOf('testnet', child.pub)).toBe(main.pub);
      keys.push(child);
    }
    for (const kp of [...keys, honest.kp]) {
      await row(kp, NOW - 9);
      expect(acceptHolderList(list(kp, NOW), 'testnet', NOW)).toBe('stored');
    }
    expect(holderListStore.size).toBe(MAX_SUBS_PER_PARENT + 2);
    for (let i = 0; i < 50; i++) {
      const owners = served().map(l => l.owner);
      expect(owners).toHaveLength(2);
      expect(owners).toContain(honest.pub);
    }
  });

  it('distinct humans still fill at most the answer\'s places', async () => {
    for (let i = 0; i < MAX_LISTS_PER_ANSWER + 3; i++) {
      const kp = generateKeyPair();
      await row(kp, NOW - 9);
      accept(list(kp, NOW));
    }
    expect(served()).toHaveLength(MAX_LISTS_PER_ANSWER);
  });
});

describe('bounds', () => {
  it('one attested owner flooding past the cap pushes out its own lists, not another owner\'s', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await row(alice, NOW - 9);
    accept(list(alice, NOW));
    const flood = { network: 'testnet', list: list(bob, NOW) };
    for (let i = 0; i < MAX_HOLDER_LISTS - 1; i++) holderListStore.set(`testnet:c${i}:${bob.pub}`, flood);
    await row(bob, NOW - 1);
    expect(accept(list(bob, NOW))).toBe('stored');
    expect(holderListStore.size).toBeLessThanOrEqual(MAX_HOLDER_LISTS);
    expect(served().map(l => l.owner).sort()).toEqual([alice.pub, bob.pub].sort());
  });

  it('survives a restart, minus what its record no longer carries', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await row(alice, NOW - 9); await row(bob, NOW - 9);
    accept(list(alice, NOW - 1)); accept(list(bob, NOW - 1));
    await saveHolderLists();
    expect(existsSync(join(TEST_DATA_DIR, '.relay-holder-lists.json'))).toBe(true);
    holderListStore.clear();
    await row(bob, NOW, true);
    await loadHolderLists();
    expect(served()).toEqual([list(alice, NOW - 1)]);
    expect(holderListStore.size).toBe(1);
  });
});

describe('POST /holders over HTTP', () => {
  const server = createRelayHttpServer({ peerId: '', signingPubKeyStr: '', attester: { pub: '', priv: '' }, relayAddrs: () => [] } as never);
  const base = new Promise<string>(r => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
  afterAll(() => { server.close(); });

  it('preflight allows x-network; a posted list is then served by GET /files', async () => {
    const pre = await fetch(`${await base}/holders`, { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-headers')).toMatch(/x-network/);

    const c = new TestChain();
    archiveEngineBlock(encodeBlock(c.blocks[0]!), 'testnet');
    const now = Date.now(), r: FileRecord = { cid: CID, sizeBytes: 1, timestamp: now - 1, uploaderPub: c.pub, signature: '' };
    await archiveFileRecord({ ...r, signature: sign(payloadFor(r), c.kp.priv) }, 'testnet');
    const post = async (body: unknown) => fetch(`${await base}/holders`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': 'testnet' }, body: JSON.stringify(body),
    });
    const l = list(c.kp, now), real = fs.rename.bind(fs);
    // Not on disk: no yes, neither to the list nor to the same one again.
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => { if (to === HOLDER_LISTS_FILE) throw new Error('ENOSPC'); await real(from, to); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect([(await post(l)).status, (await post(l)).status]).toEqual([503, 503]);
    rename.mockRestore();
    l.timestamp++;
    l.signature = sign(holderListPayload(l, 'testnet'), c.kp.priv);
    expect(await (await post(l)).json()).toEqual({ ok: true, stored: true });
    expect(readFileSync(HOLDER_LISTS_FILE, 'utf8')).toContain(l.signature);
    expect(await (await post(l)).json()).toEqual({ ok: true, stored: false });
    expect((await post({ ...l, timestamp: now + 2 })).status).toBe(403);
    const got = await (await fetch(`${await base}/files?network=testnet&cid=${CID}&holders=1`)).json() as { lists: unknown[] };
    expect(got.lists).toEqual([l]);
  });

  it('limits one address', async () => {
    const status = async () => {
      let code = 0;
      const { Readable } = await import('stream');
      const req = Object.assign(Readable.from(['{}']), { socket: { remoteAddress: '203.0.113.9' }, headers: {}, url: '/holders', method: 'POST' });
      const res = { writeHead(c: number) { code = c; return res; }, end() { return res; } };
      await handleHolderListPost(req as never, res as never);
      return code;
    };
    for (let i = 0; i < HOLDER_LIST_POST_IP_MAX; i++) expect(await status()).toBe(400);
    expect(await status()).toBe(429);
  });
});
