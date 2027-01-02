import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import { promises as fsp } from 'fs';
import {
  AccountStore, accountStore, archiveAccountRecord, resolveAccount, setAccountOpenGate, hasPendingAccount, pendingAccountCount,
  clearAccounts, loadAccounts, saveAccounts, sweepPendingAccounts, PENDING_ACCOUNTS, MAX_ACCOUNT_RECORD_BYTES,
} from './accounts.js';
import { archiveEngineBlock, clearEngineBlocks, engineBlockStore } from './engine-blocks.js';
import { encodeBlock } from '../src/engine/core/block.js';
import { ACCOUNTS_FILE } from './config.js';
import { TestChain } from './test-chains.js';
import { createSubOpenBlock } from '../src/engine/core/sub-accounts.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import type { AccountRecord } from './accounts.js';
import { usernameRegistry, type UsernameClaim } from './usernames.js';

/** A self-signed account record exactly as a client gossips it. */
function record(username: string, extra: Record<string, unknown> = {}, kp = generateKeyPair()) {
  const createdAt = 1_700_000_000_000;
  const faceMapHash = 'ab'.repeat(32);
  const _sig = sign(`account:${kp.pub}:${username}:${createdAt}:${faceMapHash}`, kp.priv);
  return { rec: { pub: kp.pub, username, createdAt, faceMapHash, _sig, ...extra }, kp };
}

// The signature rules below, with every account's open taken as archived; the gate itself is tested under S40 (c).
beforeEach(() => { clearAccounts(); setAccountOpenGate(() => true); });

it('the same record told again is no reason to write the file; a newer one is, and so is one with another field', async () => {
  const kp = generateKeyPair(), rec = record('alice', { _version: 1 }, kp).rec, written = () => fsp.access(ACCOUNTS_FILE).then(() => true, () => false);
  const told = async (r: Record<string, unknown>) => {
    await saveAccounts();
    await fsp.rm(ACCOUNTS_FILE, { force: true });
    expect(archiveAccountRecord(r, 'testnet')).toBe(true);
    await saveAccounts();
    return written();
  };
  expect([await told(rec), await told({ ...rec }), await told({ ...rec, note: 1 }), await told({ ...rec, _version: 2 }), await told({ ...rec, _version: 2 })]).toEqual([true, false, true, true, false]);
});

describe('archiveAccountRecord — accept/reject', () => {
  it('stores a validly self-signed record, tagged with the network, and says so', () => {
    const { rec } = record('alice');
    expect(archiveAccountRecord(rec, 'testnet')).toBe(true);
    expect(accountStore.get(`testnet:${rec.pub}`)).toEqual({ ...rec, network: 'testnet' });
  });

  it('refuses a bad, missing or foreign signature, and stores nothing', () => {
    const { rec } = record('alice');
    expect(archiveAccountRecord({ ...rec, _sig: '00'.repeat(64) }, 'testnet')).toBe(false);
    expect(archiveAccountRecord({ ...rec, _sig: undefined }, 'testnet')).toBe(false);
    expect(archiveAccountRecord({ ...rec, _sig: 'not-hex' }, 'testnet')).toBe(false);
    // A valid signature by a DIFFERENT key over the same fields.
    const other = generateKeyPair();
    const forged = sign(`account:${rec.pub}:alice:${rec.createdAt}:${rec.faceMapHash}`, other.priv);
    expect(archiveAccountRecord({ ...rec, _sig: forged }, 'testnet')).toBe(false);
    expect(accountStore.size).toBe(0);
  });

  it('refuses any signed field being changed — username, createdAt or faceMapHash', () => {
    const { rec } = record('alice');
    expect(archiveAccountRecord({ ...rec, username: 'mallory' }, 'testnet')).toBe(false);
    expect(archiveAccountRecord({ ...rec, createdAt: rec.createdAt + 1 }, 'testnet')).toBe(false);
    expect(archiveAccountRecord({ ...rec, faceMapHash: 'cd'.repeat(32) }, 'testnet')).toBe(false);
  });

  it('refuses records missing pub or username, and null', () => {
    const { rec } = record('alice');
    expect(archiveAccountRecord({ ...rec, pub: '' }, 'testnet')).toBe(false);
    expect(archiveAccountRecord({ ...rec, username: '' }, 'testnet')).toBe(false);
    expect(archiveAccountRecord(null, 'testnet')).toBe(false);
    expect(archiveAccountRecord(undefined, 'testnet')).toBe(false);
  });

  it('newest _version wins: an OLDER version is refused, equal or newer replaces', () => {
    const kp = generateKeyPair();
    const v2 = record('alice', { _version: 2, bio: 'v2' }, kp).rec;
    expect(archiveAccountRecord(v2, 'testnet')).toBe(true);
    const v1 = record('alice', { _version: 1, bio: 'v1' }, kp).rec;
    expect(archiveAccountRecord(v1, 'testnet')).toBe(false);
    expect(accountStore.get(`testnet:${kp.pub}`)!.bio).toBe('v2');
    const v2b = record('alice', { _version: 2, bio: 'v2b' }, kp).rec;
    expect(archiveAccountRecord(v2b, 'testnet')).toBe(true);
    const v3 = record('alice', { _version: 3, bio: 'v3' }, kp).rec;
    expect(archiveAccountRecord(v3, 'testnet')).toBe(true);
    expect(accountStore.get(`testnet:${kp.pub}`)!.bio).toBe('v3');
  });

  it('treats a missing _version as 0 — it cannot displace a versioned record', () => {
    const kp = generateKeyPair();
    expect(archiveAccountRecord(record('alice', { _version: 1 }, kp).rec, 'testnet')).toBe(true);
    expect(archiveAccountRecord(record('alice', {}, kp).rec, 'testnet')).toBe(false);
  });

  it('keeps networks apart: one record per (network, pub)', () => {
    const { rec } = record('alice');
    expect(archiveAccountRecord(rec, 'testnet')).toBe(true);
    expect(archiveAccountRecord(rec, 'mainnet')).toBe(true);
    expect(accountStore.size).toBe(2);
  });
});

describe('resolveAccount — /resolve username selection', () => {
  const registry = new Map<string, UsernameClaim>();
  beforeEach(() => { registry.clear(); });
  const resolve = (pub: string | null, uname?: string, network = 'testnet') =>
    resolveAccount(network, pub, uname, accountStore, registry);

  it('looks a pub up directly, and on a miss asks peers for that pub', () => {
    const { rec } = record('alice');
    archiveAccountRecord(rec, 'testnet');
    expect(resolve(rec.pub).record).toMatchObject({ pub: rec.pub });
    const miss = resolve('02' + 'ff'.repeat(32));
    expect(miss.record).toBeNull();
    expect(miss.missQuery).toBe(`pub=${'02' + 'ff'.repeat(32)}`);
  });

  it('an attested registry claim is FINAL — a squatter\'s self-signed record for the name is never served (S15)', () => {
    const owner = record('alice').rec;
    const squatter = record('alice').rec;
    archiveAccountRecord(squatter, 'testnet');
    registry.set('testnet:alice', { accountId: owner.pub, nid: 'n1' });
    // Owner's record not held yet: answer nothing, and backfill the OWNER's pub, not the name.
    let r = resolve(null, 'alice');
    expect(r.record).toBeNull();
    expect(r.missQuery).toBe(`pub=${owner.pub}`);
    archiveAccountRecord(owner, 'testnet');
    r = resolve(null, 'alice');
    expect(r.record).toMatchObject({ pub: owner.pub });
  });

  it('nor by its own key: a record with the name of another is no answer, stored before or after', () => {
    const owner = record('alice').rec, squatter = record('alice').rec;
    archiveAccountRecord(squatter, 'testnet');
    registry.set('testnet:alice', { accountId: owner.pub, nid: 'n1' });
    expect(resolve(squatter.pub).record).toBeNull();
    usernameRegistry.set('testnet:alice', { accountId: owner.pub, nid: 'n1' });
    try { expect([archiveAccountRecord(record('Alice').rec, 'testnet'), archiveAccountRecord(owner, 'testnet')]).toEqual([false, true]); } finally { usernameRegistry.delete('testnet:alice'); }
  });

  it('an unattested name is answered only when EXACTLY one account claims it', () => {
    const a = record('Bob').rec;
    archiveAccountRecord(a, 'testnet');
    expect(resolve(null, 'bob').record).toMatchObject({ pub: a.pub });   // case-insensitive on the record
    const b = record('bob').rec;
    archiveAccountRecord(b, 'testnet');
    const contested = resolve(null, 'bob');
    expect(contested.record).toBeNull();
    expect(contested.missQuery).toBe('username=bob');
  });

  it('counts claimants per pub, so one account re-publishing its record is still one claimant', () => {
    const kp = generateKeyPair();
    archiveAccountRecord(record('carol', { _version: 1 }, kp).rec, 'testnet');
    archiveAccountRecord(record('carol', { _version: 2 }, kp).rec, 'testnet');
    expect(resolve(null, 'carol').record).toMatchObject({ pub: kp.pub, _version: 2 });
  });

  it('ignores claimants on another network', () => {
    const a = record('dave').rec;
    archiveAccountRecord(a, 'mainnet');
    expect(resolve(null, 'dave', 'testnet').record).toBeNull();
    expect(resolve(null, 'dave', 'mainnet').record).toMatchObject({ pub: a.pub });
  });

  it('answers nothing for an empty query', () => {
    expect(resolve(null, undefined)).toEqual({ record: null, missQuery: 'username=' });
    expect(resolve(null, '').record).toBeNull();
  });
});

describe('AccountStore name index — agrees with the scan it replaced', () => {
  /** The per-request scan /resolve used to run, as the oracle. */
  const scanNamed = (store: Map<string, AccountRecord>, network: string, name: string) =>
    [...store.values()].filter(r => r.network === network && String(r.username).toLowerCase() === name);
  const sameSet = (a: AccountRecord[], b: AccountRecord[]) => expect(new Set(a)).toEqual(new Set(b));
  const names = ['alice', 'bob', 'carol', 'nobody', 'undefined'];

  function expectAgreement(store: AccountStore) {
    for (const network of ['testnet', 'mainnet']) for (const n of names) sameSet(store.named(network, n), scanNamed(store, network, n));
  }

  it('through archiving, a newer version under ANOTHER name, a delete and the wipe', () => {
    const kp = generateKeyPair();
    archiveAccountRecord(record('Alice', { _version: 1 }, kp).rec, 'testnet');
    archiveAccountRecord(record('alice').rec, 'testnet');
    archiveAccountRecord(record('bob').rec, 'mainnet');
    expectAgreement(accountStore);
    expect(accountStore.named('testnet', 'alice')).toHaveLength(2);

    // The owner renames: the record moves buckets, and no stale 'alice' entry stays behind.
    archiveAccountRecord(record('Carol', { _version: 2 }, kp).rec, 'testnet');
    expectAgreement(accountStore);
    expect(accountStore.named('testnet', 'alice')).toHaveLength(1);
    expect(accountStore.named('testnet', 'carol').map(r => r.pub)).toEqual([kp.pub]);

    accountStore.delete(`testnet:${kp.pub}`);
    expectAgreement(accountStore);
    expect(accountStore.named('testnet', 'carol')).toEqual([]);

    accountStore.clear();
    expectAgreement(accountStore);
    expect(accountStore.named('testnet', 'alice')).toEqual([]);
  });

  it('a record without a network is never filed (the scan could never match it either)', () => {
    const store = new AccountStore();
    store.set('testnet:x', { pub: 'x', username: 'alice' });
    expectAgreement(store);
    store.set('testnet:x', { pub: 'x', username: 'alice', network: 'testnet' });
    expectAgreement(store);
    store.set('testnet:x', { pub: 'x', username: 'alice' });
    expectAgreement(store);
    expect(store.named('testnet', 'alice')).toEqual([]);
  });
});

describe('S40 (c) — a directory record costs an attested open, not a keypair', () => {
  const NET = 'testnet';
  const T0 = 1_900_000_000_000;
  const limits = { ...PENDING_ACCOUNTS };
  beforeEach(() => {
    clearEngineBlocks();
    setAccountOpenGate((n, p) => engineBlockStore.hasOpen(n, p));
    Object.assign(PENDING_ACCOUNTS, limits);
  });
  const openOf = (c: TestChain) => archiveEngineBlock(encodeBlock(c.blocks[0]!), NET);
  const resolve = (pub: string | null, uname?: string) => resolveAccount(NET, pub, uname, accountStore, new Map());

  it('a keypair\'s self-signed record is neither stored nor served — it waits for an open that never comes, then expires', () => {
    const { rec } = record('mallory');
    expect(archiveAccountRecord(rec, NET, 'gossip:p1', T0)).toBe(false);
    expect(accountStore.size).toBe(0);
    expect(resolve(rec.pub).record).toBeNull();
    expect(resolve(null, 'mallory').record).toBeNull();
    expect(hasPendingAccount(NET, rec.pub, T0)).toBe(true);
    sweepPendingAccounts(T0 + PENDING_ACCOUNTS.ttlMs);
    expect(pendingAccountCount()).toBe(0);
  });

  it('the race: a record that beats its open is admitted when the open lands', () => {
    const c = new TestChain();
    const { rec } = record('erin', { _version: 1 }, c.kp);
    expect(archiveAccountRecord(rec, NET, 'gossip:p1')).toBe(false);
    openOf(c);
    expect(resolve(rec.pub).record).toMatchObject({ pub: rec.pub, username: 'erin' });
    expect(pendingAccountCount()).toBe(0);
    // Its open is here now: the owner's next publish goes straight in.
    expect(archiveAccountRecord(record('erin', { _version: 2 }, c.kp).rec, NET, 'gossip:p1')).toBe(true);
  });

  it('an expired pending record is not admitted by a late open (its owner republishes)', () => {
    const c = new TestChain();
    archiveAccountRecord(record('frank', {}, c.kp).rec, NET, 'gossip:p1', Date.now() - PENDING_ACCOUNTS.ttlMs - 1);
    openOf(c);
    expect(accountStore.size).toBe(0);
  });

  it('a keypair cannot blank an unregistered name: its record never makes a second claimant (S15)', () => {
    const owner = new TestChain();
    openOf(owner);
    archiveAccountRecord(record('grace', {}, owner.kp).rec, NET);
    for (let i = 0; i < 5; i++) archiveAccountRecord(record('grace').rec, NET, `gossip:sybil${i}`);
    expect(resolve(null, 'grace').record).toMatchObject({ pub: owner.pub });
  });

  it('bounded: per source and in total; a full set refuses rather than evicts, and an opened account bypasses it', () => {
    Object.assign(PENDING_ACCOUNTS, { max: 6, perSource: 2 });
    const held = () => pendingAccountCount();
    for (let i = 0; i < 5; i++) archiveAccountRecord(record(`s${i}`).rec, NET, 'gossip:one');
    expect(held()).toBe(2);                                   // one source, two entries
    for (let i = 0; i < 10; i++) archiveAccountRecord(record(`t${i}`).rec, NET, `gossip:k${i}`);
    expect(held()).toBe(6);                                   // the total
    const early = new TestChain();
    archiveAccountRecord(record('honest', {}, early.kp).rec, NET, 'gossip:honest');
    expect(hasPendingAccount(NET, early.pub)).toBe(false);    // refused while full…
    openOf(early);
    expect(archiveAccountRecord(record('honest', {}, early.kp).rec, NET, 'gossip:honest')).toBe(true);  // …stored once its open is here
  });

  it('the name of a device is borne by that device of that person, never by an account that only says so', () => {
    const maria = new TestChain(), mallory = new TestChain(), home = generateKeyPair();
    openOf(maria); openOf(mallory);
    expect(archiveAccountRecord(record('maria', {}, maria.kp).rec, NET)).toBe(true);
    expect(archiveAccountRecord(record('home.maria', {}, mallory.kp).rec, NET)).toBe(false);
    expect(resolve(null, 'home.maria').record).toBeNull();
    archiveEngineBlock(encodeBlock(createSubOpenBlock({ network: NET, child: home, parent: maria.kp, label: 'home', timestamp: 2_000 }, new AccountAccumulator())), NET);
    expect(archiveAccountRecord(record('office.maria', {}, home).rec, NET)).toBe(false);      // not that one's label
    expect(archiveAccountRecord(record('home.mallory', {}, home).rec, NET)).toBe(false);      // not that person's
    expect(archiveAccountRecord(record('home.maria', {}, home).rec, NET)).toBe(true);
    expect(resolve(null, 'home.maria').record).toMatchObject({ pub: home.pub });
  });

  it('a record over MAX_ACCOUNT_RECORD_BYTES is refused before anything else', () => {
    const c = new TestChain();
    openOf(c);
    const { rec } = record('big', { pad: 'x'.repeat(MAX_ACCOUNT_RECORD_BYTES) }, c.kp);
    expect(archiveAccountRecord(rec, NET)).toBe(false);
    expect(pendingAccountCount() + accountStore.size).toBe(0);
  });

  it('boot: the directory file passes the same gate — a record whose open is not archived is not served', async () => {
    const opened = new TestChain();
    openOf(opened);
    const a = { ...record('henry', {}, opened.kp).rec, network: NET };
    const b = { ...record('ivan').rec, network: NET };
    await fsp.writeFile(ACCOUNTS_FILE, JSON.stringify([a, b]));
    clearAccounts();
    await loadAccounts();
    expect(resolve(a.pub).record).toMatchObject({ username: 'henry' });
    expect(resolve(b.pub).record).toBeNull();
    expect(hasPendingAccount(NET, b.pub)).toBe(true);
    await fsp.rm(ACCOUNTS_FILE, { force: true });
  });

  it('a wipe drops what waits as well as what is stored', () => {
    archiveAccountRecord(record('judy').rec, NET, 'gossip:p1');
    clearAccounts();
    expect(pendingAccountCount()).toBe(0);
  });
});
