import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { verifyStorageMsg } from '../storage-signing';
import { holderListPayload, maxListAgeMs, type HolderList } from '../../engine/content/holder-list';
import { MAX_OFFLINE_MS } from '../../engine/content/provider-ledger';
import type { FileIndexRecord } from '../libp2p-network';
import type { TrackedCid } from './types';
import { HolderListPublisher, LIST_RETRY_MS, MAX_LIST_POSTS_PER_TICK, listMinIntervalMs, listRepostMs } from './holder-list-publisher';

const T0 = 1_800_000_000_000;
const TICK = 30_000;
const id = (n: number) => '02' + n.toString(16).padStart(64, '0');
const ids = (n: number, from = 1) => Array.from({ length: n }, (_, i) => id(from + i));

let keys: KeyPair, owner: string;
beforeAll(async () => { keys = await appKeyPair(); owner = engineAccountId(keys.priv); });
beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

function setup() {
  const tracked = new Map<string, TrackedCid>();
  const files = new Map<string, FileIndexRecord>();
  const posted: HolderList[] = [];
  const saved: Array<{ cid: string; listed: TrackedCid['listed'] }> = [];
  const state = { relays: 1, live: (_p: string) => true };
  const deps = {
    tracked, fileRecord: (cid: string) => files.get(cid), keysOf: (p: string) => (p === owner ? keys : undefined),
    isLive: (p: string) => state.live(p), network: () => 'testnet',
    saveTracked: (cid: string, t: TrackedCid) => { saved.push({ cid, listed: t.listed }); },
  };
  const make = () => {
    const p = new HolderListPublisher(deps);
    p.setTransport(async (l) => { posted.push(l); return state.relays; });
    return p;
  };
  const add = (cid: string, holders: string[], rec: Partial<FileIndexRecord> = { public: true }) => {
    const t: TrackedCid = { ownerPub: owner, confirmedProviders: new Set(holders), additionalCids: [], lastDistributed: 0 };
    tracked.set(cid, t);
    files.set(cid, { cid, sizeBytes: 1, timestamp: T0 - 1_000, uploaderPub: owner, ...rec });
    return t;
  };
  return { tracked, files, posted, saved, state, make, add, pub: make() };
}

describe('HolderListPublisher — what is listed', () => {
  it('signs a public file\'s proven holders, verifiable by the owner\'s key', async () => {
    const s = setup();
    s.add('file', ids(3).reverse()).assigned = new Set([id(9)]);
    expect(await s.pub.publishDue(T0)).toBe(1);
    const [l] = s.posted;
    expect(l).toMatchObject({ cid: 'file', owner, timestamp: T0, holders: ids(3) });   // assigned but unproven: not named
    expect(verifyStorageMsg(l!.signature, holderListPayload(l!, 'testnet'), owner)).toBe(true);
    expect(s.saved).toEqual([{ cid: 'file', listed: { holders: ids(3), at: T0 } }]);
  });

  it('never a private file, an unmarked one, another account\'s, one with no key here, or one with no holder', async () => {
    const s = setup();
    s.add('unmarked', ids(3), {});
    s.add('foreign', ids(3), { public: true, uploaderPub: 'someone' });
    s.add('no-key', ids(3), { public: true, uploaderPub: 'other' }).ownerPub = 'other';
    s.add('empty', []);
    s.add('unannounced', ids(3)); s.files.delete('unannounced');
    expect(await s.pub.publishDue(T0)).toBe(0);
    expect(s.posted).toEqual([]);
  });
});

describe('HolderListPublisher — when', () => {
  it('an unchanged set is posted once, across 100 ticks and a restart', async () => {
    const s = setup();
    s.add('file', ids(3));
    for (let i = 0; i < 100; i++) await s.pub.publishDue(T0 + i * TICK);
    await s.make().publishDue(T0 + 200 * TICK);
    expect(s.posted).toHaveLength(1);
  });

  it('an unchanged set is posted again each epoch, newer each time: a relay may have lost it, and lists expire', async () => {
    const s = setup();
    s.add('file', ids(3));
    await s.pub.publishDue(T0);
    await s.make().publishDue(T0 + listRepostMs() - 1);
    expect(s.posted).toHaveLength(1);
    await s.make().publishDue(T0 + listRepostMs());
    expect(s.posted.map(l => [l.timestamp, l.holders])).toEqual([[T0, ids(3)], [T0 + listRepostMs(), ids(3)]]);
    expect(listRepostMs() * 10).toBeLessThan(maxListAgeMs());
  });

  it('re-posts wait behind sets that changed', async () => {
    const s = setup();
    for (let i = 0; i < 30; i++) s.add(`old${i}`, ids(1)).listed = { holders: ids(1), at: T0 - listRepostMs() - i };
    s.add('new', ids(2));
    await s.pub.publishDue(T0);
    expect(s.posted.map(l => l.cid).slice(0, 3)).toEqual(['new', 'old29', 'old28']);
  });

  it('nine fresh holders replace ten gone ones at once; short sessions add up to the wait for a plain shrink', async () => {
    const s = setup();
    const t = s.add('file', ids(10));
    await s.pub.publishDue(T0);
    t.confirmedProviders = new Set(ids(9, 50));
    await s.make().publishDue(T0 + listMinIntervalMs());
    expect(s.posted[1]!.holders).toEqual(ids(9, 50));

    t.confirmedProviders = new Set(ids(3, 50));
    const day = T0 + 86_400_000, hour = 3_600_000;
    await s.make().publishDue(day);
    expect(s.saved.at(-1)!.listed).toMatchObject({ shrunkAt: day });
    await s.make().publishDue(day + 8 * hour);
    expect(s.posted).toHaveLength(2);
    await s.make().publishDue(day + 24 * hour);
    expect(s.posted[2]!.holders).toEqual(ids(3, 50));
  });

  it('growth waits for the interval', async () => {
    const s = setup();
    const t = s.add('file', ids(3));
    await s.pub.publishDue(T0);
    t.confirmedProviders.add(id(4));
    await s.pub.publishDue(T0 + listMinIntervalMs() - 1);
    expect(s.posted).toHaveLength(1);
    await s.pub.publishDue(T0 + listMinIntervalMs());
    expect(s.posted[1]!.holders).toEqual(ids(4));
  });

  it('an owner back from an absence does not swap ten holders for one; a lasting shrink is published after a lease', async () => {
    const s = setup();
    const t = s.add('file', ids(10));
    await s.pub.publishDue(T0);
    const back = T0 + 10 * MAX_OFFLINE_MS;
    t.confirmedProviders = new Set([id(1)]);
    await s.pub.publishDue(back);
    await s.pub.publishDue(back + MAX_OFFLINE_MS - 1);
    expect(s.posted).toHaveLength(1);

    t.confirmedProviders = new Set(ids(10, 50));                        // repaired in time: published as it is now
    await s.pub.publishDue(back + MAX_OFFLINE_MS - 1);
    expect(s.posted[1]!.holders).toEqual(ids(10, 50));

    t.confirmedProviders = new Set([id(50)]);
    const again = back + 2 * MAX_OFFLINE_MS;
    await s.pub.publishDue(again);                                      // the wait starts over
    expect(s.posted).toHaveLength(2);
    await s.pub.publishDue(again + MAX_OFFLINE_MS);
    expect(s.posted[2]!.holders).toEqual([id(50)]);
  });

  it('a file announced again is listed again at once, dated no earlier than its record', async () => {
    const s = setup();
    s.add('file', ids(3));
    await s.pub.publishDue(T0);
    s.files.get('file')!.timestamp = T0 + 50;
    await s.pub.publishDue(T0 + 40);
    expect(s.posted[1]!.timestamp).toBe(T0 + 50);
  });

  it('a clock that stepped back never signs a list older than the last one: it waits, or takes the newer record\'s time', async () => {
    const s = setup();
    const t = s.add('file', ids(3));
    const before = T0 + 5_000;
    t.listed = { holders: ids(1), at: before };
    await s.pub.publishDue(T0);
    expect(s.posted).toEqual([]);
    s.files.get('file')!.timestamp = before + 1;
    await s.pub.publishDue(T0);
    expect(s.posted[0]!.timestamp).toBe(before + 1);
    s.files.get('file')!.timestamp = 1;
    t.confirmedProviders.add(id(4));
    await s.pub.publishDue(before + 1 + listMinIntervalMs());
    expect(s.posted[1]!.timestamp).toBeGreaterThan(before + 1);
  });

  it('a list no relay took is not recorded, and tried again after two minutes', async () => {
    const s = setup();
    const t = s.add('file', ids(3));
    s.state.relays = 0;
    expect(await s.pub.publishDue(T0)).toBe(0);
    expect(t.listed).toBeUndefined();
    await s.pub.publishDue(T0 + LIST_RETRY_MS - 1);
    expect(s.posted).toHaveLength(1);
    s.state.relays = 1;
    await s.pub.publishDue(T0 + LIST_RETRY_MS);
    expect(s.posted).toHaveLength(2);
    expect(t.listed).toBeDefined();
  });

  it('at most ten posts a tick, and refused ones do not starve the rest', async () => {
    const s = setup();
    for (let i = 0; i < 60; i++) s.add(`f${i}`, ids(1));
    s.state.relays = 0;
    await s.pub.publishDue(T0);
    expect(s.posted).toHaveLength(MAX_LIST_POSTS_PER_TICK);
    for (let i = 1; i < 6; i++) await s.pub.publishDue(T0 + i * TICK);
    expect(new Set(s.posted.map(l => l.cid)).size).toBe(60);
  });

  it('withdrawn while the list is on its way: nothing is saved or tracked again', async () => {
    const s = setup();
    s.add('file', ids(3));
    s.pub.setTransport(async () => { s.tracked.delete('file'); return 1; });
    await s.pub.publishDue(T0);
    expect(s.saved).toEqual([]);
    expect(s.tracked.size).toBe(0);
  });

  it('two overlapping ticks post once', async () => {
    const s = setup();
    s.add('file', ids(3));
    await Promise.all([s.pub.publishDue(T0), s.pub.publishDue(T0)]);
    expect(s.posted).toHaveLength(1);
  });
});
