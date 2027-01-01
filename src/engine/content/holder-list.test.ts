import { describe, it, expect } from 'vitest';
import {
  MAX_HOLDER_LIST_BYTES, MAX_LISTED_HOLDERS, chooseHolders, holderListPayload, MAX_SLICED_LIST_BYTES, maxListAgeMs, numbersIn, parseHolderList, partsHash, verifiedHolderLists, type HolderList,
} from './holder-list.js';
import { payloadFor, tombstoneRetainMs, type FileRecord } from './file-index.js';
import { generateKeyPair, sign, verify as engineVerify, type KeyPair } from '../core/keys.js';

const CID = 'bafkrei' + 'a'.repeat(52);
const NOW = 1_800_000_000_000;
const id = (n: number) => '02' + n.toString(16).padStart(64, '0');
const ids = (n: number) => Array.from({ length: n }, (_, i) => id(i + 1));
const verify = (payload: string, pub: string, sig: string) => { try { return engineVerify(sig, payload, pub); } catch { return false; } };

function list(kp: KeyPair, timestamp = NOW, over: Partial<HolderList> = {}, network = 'testnet'): HolderList {
  const l = { cid: CID, owner: kp.pub, timestamp, holders: ids(3), standIns: [id(9), id(8)], parts: partsHash(['p1', 'p2']), ...over };
  return { ...l, signature: sign(holderListPayload(l, network), kp.priv) };
}
function record(kp: KeyPair, timestamp: number, removed?: true): FileRecord {
  const r: FileRecord = { cid: CID, sizeBytes: removed ? 0 : 9, timestamp, uploaderPub: kp.pub, signature: '', ...(removed ? { removed } : {}) };
  return { ...r, signature: sign(payloadFor(r), kp.priv) };
}
const alice = generateKeyPair(), bob = generateKeyPair();
const check = (lists: unknown[], records: FileRecord[], network = 'testnet', now = NOW) =>
  verifiedHolderLists(lists, records, CID, network, verify, now);

describe('parseHolderList', () => {
  it('returns the signed fields and nothing else', () => {
    const l = list(alice);
    expect(parseHolderList({ ...l, addr: 'victim', extra: 'x'.repeat(9_999) })).toEqual(l);
  });

  it('refuses anything a signer could write in two ways, or without bound', () => {
    const l = list(alice);
    const bad: Array<Partial<Record<keyof HolderList, unknown>>> = [
      { holders: [] }, { holders: ids(31) }, { holders: [id(2), id(1)] }, { holders: [id(1), id(1)] },
      { holders: [id(171).toUpperCase()] }, { holders: ['02ab'] }, { holders: ['ws://victim.example'] }, { holders: 'x' },
      { cid: 'a|b' }, { cid: '' }, { cid: 'a'.repeat(129) },
      { owner: 'someone' }, { signature: 'ff' }, { timestamp: 0 }, { timestamp: 1.5 }, { timestamp: Infinity }, { timestamp: '1' },
      { standIns: undefined }, { standIns: [id(8), id(8)] }, { standIns: [id(3)] }, { standIns: ['x'] },   // twice, or a holder
      { standIns: Array.from({ length: 28 }, (_, i) => id(i + 4)) }, { parts: '' }, { parts: undefined }, { private: false }, { private: 1 },
    ];
    for (const over of bad) expect(parseHolderList({ ...l, ...over }), JSON.stringify(over)).toBeNull();
    for (const raw of [null, 7, 'x', []]) expect(parseHolderList(raw)).toBeNull();
  });

  it('the largest legal list fits the byte cap', () => {
    const biggest = { ...list(alice), cid: 'a'.repeat(128), timestamp: Number.MAX_SAFE_INTEGER, holders: ids(10), standIns: ids(MAX_LISTED_HOLDERS).slice(10), private: true as const };
    expect(new TextEncoder().encode(JSON.stringify(biggest)).length).toBeLessThanOrEqual(MAX_HOLDER_LIST_BYTES);
    expect(parseHolderList(biggest)).toEqual(biggest);
    expect(JSON.stringify({ ...list(alice), holders: ids(10) }).length).toBeLessThan(1_300);
  });

  it('of a file in slices it names the lists and a number for each, none twice', () => {
    const slices = { lists: ['l0', 'l1'], numbers: [4, 69, 0, 12, 7] }, l = list(alice, NOW, { slices });
    expect(parseHolderList({ ...l, slices: { ...slices, more: 1 } })).toEqual(l);
    expect([...numbersIn(l)!]).toEqual([[id(1), 4], [id(2), 69], [id(3), 0], [id(9), 12], [id(8), 7]]);
    expect(numbersIn(list(alice))).toBeUndefined();
    const { lists, numbers } = slices;
    for (const bad of [null, {}, [], { lists }, { numbers }, { lists: [], numbers }, { lists: ['a', 'a'], numbers }, { lists: ['a,b'], numbers }, { lists: Array.from({ length: 9 }, (_, i) => `l${i}`), numbers },
      { lists, numbers: [4, 69, 0, 12] }, { lists, numbers: [4, 69, 0, 12, 4] }, { lists, numbers: [4, 70, 0, 12, 7] }, { lists, numbers: [4, 1.5, 0, 12, 7] }, { lists, numbers: ['4', 69, 0, 12, 7] }, { lists, numbers: [4, 69, -0, 12, 7] }]) {
      expect(parseHolderList({ ...l, slices: bad }), JSON.stringify(bad)).toBeNull();
    }
    expect(new Set([holderListPayload(l, 'n'), holderListPayload({ ...l, slices: undefined }, 'n'), holderListPayload({ ...l, slices: { lists, numbers: [69, 4, 0, 12, 7] } }, 'n'),
      holderListPayload({ ...l, slices: { lists: ['l1', 'l0'], numbers } }, 'n')]).size).toBe(4);
    // Seventy names fit, and only with numbers.
    const full = { ...l, cid: 'a'.repeat(128), timestamp: Number.MAX_SAFE_INTEGER, holders: ids(50), standIns: ids(70).slice(50), private: true as const,
      slices: { lists: Array.from({ length: 8 }, (_, i) => `bafkrei${'a'.repeat(51)}${i}`), numbers: Array.from({ length: 70 }, (_, i) => i) } };
    expect(JSON.stringify(full).length).toBeLessThanOrEqual(MAX_SLICED_LIST_BYTES);
    expect(parseHolderList(full)).toEqual(full);
    expect(parseHolderList({ ...full, slices: undefined })).toBeNull();
  });

  it('every field, and the network, changes the signed bytes', () => {
    const l = list(alice);
    const all = [
      holderListPayload(l, 'testnet'), holderListPayload(l, 'mainnet'), holderListPayload({ ...l, cid: 'other' }, 'testnet'),
      holderListPayload({ ...l, owner: bob.pub }, 'testnet'), holderListPayload({ ...l, timestamp: 1 }, 'testnet'),
      holderListPayload({ ...l, holders: ids(2) }, 'testnet'), holderListPayload({ ...l, standIns: [id(8), id(9)] }, 'testnet'),
      holderListPayload({ ...l, standIns: [] }, 'testnet'), holderListPayload({ ...l, parts: partsHash([]) }, 'testnet'),
      holderListPayload({ ...l, private: true }, 'testnet'),
    ];
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('verifiedHolderLists', () => {
  it('takes the owner\'s own signature only', async () => {
    const good = list(alice);
    expect(await check([good], [record(alice, NOW - 1)])).toEqual([good]);
    const inAliceName = { ...good, signature: list(bob, NOW, { owner: alice.pub }).signature };
    expect(await check([inAliceName, { ...good, holders: ids(4) }], [record(alice, NOW - 1)])).toEqual([]);
    expect(await check([list(alice, NOW, {}, 'mainnet')], [record(alice, NOW - 1)])).toEqual([]);
    expect(await check([list(alice, NOW, { cid: 'other' })], [record(alice, NOW - 1)])).toEqual([]);
  });

  it('counts only beside the owner\'s live record, and not from before it', async () => {
    expect(await check([list(alice)], [])).toEqual([]);
    expect(await check([list(alice)], [record(alice, NOW)])).toHaveLength(1);
    expect(await check([list(alice)], [record(alice, NOW + 1)])).toEqual([]);
    expect(await check([list(alice)], [record(alice, NOW - 5), record(alice, NOW - 1, true)])).toEqual([]);
    // A record nobody signed neither carries a list nor hides one.
    expect(await check([list(alice)], [{ ...record(alice, NOW - 1), signature: 'ff' }])).toEqual([]);
    expect(await check([list(alice)], [record(alice, NOW - 1), { ...record(alice, NOW + 9, true), signature: 'ff' }])).toHaveLength(1);
  });

  it('counts for less time than a withdrawal is remembered', async () => {
    const at = (now: number) => check([list(alice)], [record(alice, NOW - 1)], 'testnet', now);
    expect(await at(NOW + maxListAgeMs())).toHaveLength(1);
    expect(await at(NOW + maxListAgeMs() + 1)).toEqual([]);
    expect(maxListAgeMs()).toBeLessThan(tombstoneRetainMs());
  });

  it('a stranger\'s later withdrawal or list does not touch the owner\'s; both uploaders\' lists are returned', async () => {
    const mine = list(alice), theirs = list(bob, NOW + 99, { holders: ids(1) });
    expect(await check([mine], [record(alice, NOW - 1), record(bob, NOW + 9e9, true)])).toEqual([mine]);
    expect(await check([mine, theirs], [record(alice, NOW - 1), record(bob, NOW - 1)])).toEqual([mine, theirs]);
  });

  it('the newest of one owner wins, whatever the order; a forged newer one hides nothing', async () => {
    const old = list(alice, NOW), fresh = list(alice, NOW + 1, { holders: ids(2) });
    const forged = { ...list(alice, NOW + 9), signature: 'ab'.repeat(64) };
    for (const order of [[old, fresh, forged], [forged, fresh, old]]) {
      expect(await check(order, [record(alice, NOW - 1)])).toEqual([fresh]);
    }
  });
});

describe('chooseHolders', () => {
  it('names live holders first, at most 30, sorted, the same for any input order', () => {
    const all = ids(40), live = new Set(all.slice(25));
    const got = chooseHolders(all, p => live.has(p));
    expect(got).toHaveLength(MAX_LISTED_HOLDERS);
    for (const p of live) expect(got).toContain(p);
    expect(got).toEqual([...got].sort());
    expect(chooseHolders([...all].reverse(), p => live.has(p))).toEqual(got);
    expect(parseHolderList({ ...list(alice), holders: got, standIns: [] })).not.toBeNull();
  });

  it('keeps lapsed holders while there is room, and drops what is no engine id', () => {
    expect(chooseHolders([id(2), 'nonsense', id(1)], () => false)).toEqual([id(1), id(2)]);
    expect(chooseHolders([], () => true)).toEqual([]);
  });
});
