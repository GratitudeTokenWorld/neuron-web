import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

vi.mock('../node/device', () => ({ getDeviceId: () => 'this-device', getRegionHint: () => undefined, deviceGroupKey: () => undefined }));

import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId, engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { signStorageMsg, receiptSigningPayload } from '../storage-signing';
import { StorageManager } from '../storage-manager';
import { SmokeStore } from '../smoke-store';
import { cachePayload, deletePayload, replacePayload, MAX_REQUEST_CIDS, type CacheTerms, maxRequestAgeMs } from './payloads';
import { handleDeleteRequest, handleReplaceRequest, type WithdrawalDeps } from './delete-replace';
import { PRESENCE_ASK_MIN_MS } from '../storage-manager';
import { SHELF_CLOCK_MS } from './shelf-gate';
import { UNCLAIMED_TTL_MS, MAX_UNCLAIMED_BYTES } from './cache-intake';
import { MAX_WITHDRAWAL_RECORDS } from './withdrawal-clock';
import type { CacheRequest, DeleteRequest, ReplaceRequest, StorageReceipt } from './types';
import { admitClaim, withdrawClaim, MAX_CLAIMANTS_PER_CID, type ClaimSet } from './claims';
import type { QuorumPolicy } from '../../engine/core/attestation';
import { createOpenBlock, type Block } from '../../engine/core/block';
import { blockFromBase64, blockToBase64 } from '../../engine/core/block-codec';
import { AccountAccumulator } from '../../engine/core/accumulator';
import { generateKeyPair as engineKeyPair } from '../../engine/core/keys';
import { deriveCommitment } from '../../engine/core/identity';
import { attestAt, testIdentityPolicy } from '../../engine/core/test-identity';
import { presencePayload, type SignedPresence } from '../../engine/content/presence';
import { tombstoneRetainMs } from '../../engine/content/file-index';
import { holderListPayload, partsHash, type HolderList } from '../../engine/content/holder-list';

/**
 * A captured owner-signed delete (or replace) must not destroy a copy the owner
 * re-published after signing it (ARCHITECTURE.md §13). Driven through a real
 * StorageManager — the cache-request intake and the withdrawal handlers share
 * whatever this node remembers — with only the store and network faked.
 */

/** The network all requests here are signed for. */
const NET = 'testnet';
/** Requests here are signed at small round times; the clock stands near them, or they would count as replays (cacheRequestExpired). */
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 10_000_000 }); });

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

let alice: KeyPair, bob: KeyPair, mallory: KeyPair, holder: KeyPair;
let alicePub: string, bobPub: string, malloryPub: string, holderPub: string;
beforeAll(async () => {
  [alice, bob, mallory, holder] = await Promise.all([appKeyPair(), appKeyPair(), appKeyPair(), appKeyPair()]);
  alicePub = engineAccountId(alice.priv);
  bobPub = engineAccountId(bob.priv);
  malloryPub = engineAccountId(mallory.priv);
  holderPub = engineAccountId(holder.priv);
});

/** What a node keeps across a restart: its held bytes, their claimant sets (cached-meta), and its tracked-CID records. */
interface Persisted {
  held: Set<string>;
  meta: Map<string, ClaimSet>;
  trackedRecords: Map<string, { cid: string }>;
}
type Owner = { uploaderPub: string; publishedAt: number; attested?: boolean };

/**
 * A node whose keys and providers are given; the store and network are
 * in-memory fakes that keep what they are told, like SmokeStore and the
 * IndexedDB store (the store's own owner rules are pinned in smoke-store.test.ts).
 * A restart is a fresh node given the same `persisted` state.
 */
function node(
  local: { pub: string; keys: KeyPair },
  extraProviders: Array<{ pub: string; deviceId: string }> = [],
  opts: {
    persisted?: Persisted;
    pullFails?: boolean;
    /** A pull for this uploader never settles — a request stuck on a dead address. */
    pullHangsFor?: string;
    /** Every pull waits for this, then fails — a pull still in flight when a push lands. */
    pullGate?: Promise<void>;
    /** The real SmokeStore (realStore below) in place of the fake — its owner records and cascade. */
    store?: SmokeStore;
    /** The identity rule holders check an `ownerOpen` under (D0); none: no claim is attested. */
    identityPolicy?: QuorumPolicy;
    /** Account chains this node holds — an owner's open block goes out with its requests. */
    chains?: Map<string, Block[]>;
  } = {},
) {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const persisted: Persisted = opts.persisted ?? { held: new Set(), meta: new Map(), trackedRecords: new Map() };
  const { held, meta, trackedRecords } = persisted;
  // The claimant set, by the same pure rules SmokeStore applies (claims.ts).
  const recordOwner = async (c: string, o: Owner) => {
    const r = admitClaim(meta.get(c), o);
    if (r.outcome !== 'kept' && r.outcome !== 'full') meta.set(c, r.set);
    return r.outcome;
  };
  const releaseClaim = async (c: string, owner: string) => {
    const r = withdrawClaim(meta.get(c), owner);
    if (r.removed && !r.bytesGo) meta.set(c, r.set);
    return r.bytesGo;
  };
  const providers = new Map<string, Record<string, unknown>>([
    [local.pub, { pub: local.pub, capacityGB: 20, deviceId: 'this-device', score: 1 }],
    ...extraProviders.map(p => [p.pub, { capacityGB: 10, score: 1, smokeAddr: `addr-${p.pub.slice(0, 6)}`, ...p }] as const),
  ]);
  const ledger = {
    network: NET,
    on: () => {},
    storageProviders: providers,
    providerLedger: {
      get: (pub: string) => providers.get(pub),
      allProviders: () => [...providers.values()],
      liveness: { record: () => {}, sweep: () => 0 },
    },
    isProviderLive: () => true,
    storageStatus: () => undefined,
    getStorageProviders: () => [...providers.values()],
    identityPolicy: opts.identityPolicy ?? { trustedAttesters: new Set() },
    // Each other provider is shown to be its own human (D33.2).
    getAccountChain: (pub: string) => opts.chains?.get(pub) ?? (pub !== local.pub && providers.has(pub) ? [{ type: 'open' }] : []),
  };
  const fetchedFrom = new Map<string, unknown>();
  const store = {
    isStarted: () => true,
    getSmokeHostname: async () => 'smoke-self',
    addPeerFallback: () => {},
    getAllPeerFallbacks: () => [],
    setProviderClassifier: () => {},
    setBlockPushHandler: () => {},
    isCached: async (c: string) => held.has(c),
    hasLocalBlock: async (c: string) => held.has(c),
    cache: async (c: string, _t: number, _addr?: string, owner?: Owner, _more?: string[], of?: unknown) => {
      if (of) fetchedFrom.set(c, of);
      if (opts.pullHangsFor && owner?.uploaderPub === opts.pullHangsFor) return new Promise<void>(() => {});
      if (opts.pullGate && !held.has(c)) { await opts.pullGate; throw new Error('pull failed'); }
      if (opts.pullFails && !held.has(c)) throw new Error('pull failed');
      held.add(c);
      if (owner) await recordOwner(c, owner);
    },
    // Records an owner if one is ever handed to it, as the pre-fix store did — so a push that passed one on would show.
    markCached: async (c: string, owner?: string) => { held.add(c); if (owner) meta.set(c, { claims: [{ uploaderPub: owner, publishedAt: 0 }] }); },
    recordOwner,
    releaseClaim,
    saveCacheGroup: async () => {}, partsOf: async () => [], taking: async () => [], tookIn: async () => {}, takings: async () => [],
    storageUsedBytes: async () => 0,
    notes: { list: async () => [], read: async () => undefined, write: async () => {}, drop: async () => {} },
    deleteBlock: async (c: string) => { held.delete(c); meta.delete(c); },
    deleteHeld: async (c: string) => { held.delete(c); meta.delete(c); },
    cascadeOf: async () => [],
    getClaims: async (c: string) => meta.get(c) ?? null,
    getBlock: async () => null,
    pushBlock: async () => {},
    // The owner's own probe of a nominated holder (D7): it serves the right bytes.
    fetchBlockFromProvider: async () => new Uint8Array([1]), fetchRangeFromProvider: async () => new Uint8Array([1]), blockSize: async () => undefined,
    verifyBlockIntegrity: async () => true,
  };
  const forgotten: string[] = [];
  const receipts: StorageReceipt[] = [];
  const cacheRequests: CacheRequest[] = [];
  /** Every storage message this node sent, to whom (D8: point to point, no topic). */
  const sent: { to: string; kind: string; msg: unknown }[] = [];
  const st = (opts.store ?? store) as unknown as Record<string, unknown>;
  st.sendStorageMessage = async (to: string, kind: string, msg: unknown) => {
    sent.push({ to, kind, msg });
    if (kind === 'receipt') receipts.push(msg as StorageReceipt);
    if (kind === 'cache') cacheRequests.push(msg as CacheRequest);
    return true;
  };
  const net = {
    running: true,
    saveTrackedCid: (r: { cid: string }) => { trackedRecords.set(r.cid, structuredClone(r)); },
    deleteTrackedCid: (cid: string) => { forgotten.push(cid); trackedRecords.delete(cid); },
    loadTrackedCids: async () => [...trackedRecords.values()].map(r => structuredClone(r)),
    deleteFileIndexRecord: async () => {},
    saveFileIndexRecord: async () => {},
    loadFileIndex: async () => [],
    on: () => {},
  };
  const sm = new StorageManager(ledger as never, net as never, st as never, new Map([[local.pub, local.keys]]));
  const internals = sm as unknown as {
    intake: {
      handleCacheRequest(r: CacheRequest): Promise<void>;
      onBlockPushed(cid: string, bytes?: number): void;
      admitPush(cid: string, bytes: number): Promise<boolean>;
      sweepUnclaimed(now: number): Promise<void>;
      unclaimedCount: number;
    };
    withdrawal: WithdrawalDeps;
    trackedCids: Map<string, unknown>;
    retryPendingDistributions(): Promise<void>;
  };
  return {
    sm, held, meta, fetchedFrom, forgotten, receipts, cacheRequests, providers, sent,
    /** Who `cid` is held for here, in admission order (undefined: no record). */
    /** Without the mark of a file asked for as such (claims.ts → Claim.file): refused.test.ts. */
    claims: (cid: string) => meta.get(cid)?.claims.map(({ file: _, ...c }) => c),
    intake: internals.intake,
    retryPending: () => internals.retryPendingDistributions(),
    cacheRequest: (r: CacheRequest) => internals.intake.handleCacheRequest(r),
    /**
     * A POST of the bytes, as the block server hands it on once stored. A
     * pushed block carries no owner: `_forgedOwner` is what the pre-fix wire
     * format let a pusher put in the query string, and is never passed on.
     */
    push: async (cid: string, _forgedOwner?: string, bytes = 1) => {
      internals.intake.onBlockPushed(cid, bytes);
      await new Promise(r => setTimeout(r, 0));
    },
    del: (r: DeleteRequest) => handleDeleteRequest(r, internals.withdrawal),
    replace: (r: ReplaceRequest) => handleReplaceRequest(r, internals.withdrawal),
    tracked: internals.trackedCids,
    persisted,
    /** The real start path (loads tracked CIDs); its timers are faked and never fire. */
    start: async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
      await sm.start();
      sm.stop();
    },
    /** A delete sent to this node, through the handler start() registered on the block server. */
    deliverDelete: (r: DeleteRequest) => {
      if (typeof st.onStorageMessage !== 'function') throw new Error('start() registered no storage-message handler');
      return sm.onStorageMessage('delete', r);
    },
  };
}

const cacheReq = (cids: string[], signer: KeyPair, signerPub: string, timestamp: number, targets = [holderPub], network = NET, more: Partial<CacheTerms> = {}): CacheRequest => {
  const terms = {
    cid: cids[0], additionalCids: cids.length > 1 ? cids.slice(1) : undefined,
    targetProviders: targets, uploaderPub: signerPub, uploaderSmokeAddr: 'smoke-owner', timestamp, ...more,
  };
  return { ...terms, signature: signStorageMsg(cachePayload(network, terms), signer) };
};

/**
 * The real SmokeStore over an in-memory smoke FS (OPFS unopened: every call a
 * miss), as in smoke-store.test.ts — its owner records and cache-group cascade
 * are what the delete path must not get around. `present` are bytes already
 * here, so `cache()` fetches nothing (an own upload, or bytes a holder got).
 */
function realStore(present: string[] = []) {
  const files = new Map<string, Uint8Array>();
  for (const c of present) files.set(`/blocks/${c}`, new Uint8Array([1]));
  const fs = {
    exists: async (p: string) => files.has(p),
    read: async (p: string) => { const f = files.get(p); if (!f) throw new Error(`ENOENT ${p}`); return f; },
    write: async (p: string, d: Uint8Array) => { files.set(p, d); },
    delete: async (p: string) => { files.delete(p); },
    readdir: async (dir: string) => [...files.keys()].filter(k => k.startsWith(`${dir}/`)).map(k => k.slice(dir.length + 1)),
  };
  const store = new SmokeStore('ws://unused');
  // No network here: a push would only fail, leaving its timeout timer behind.
  Object.assign(store as unknown as Record<string, unknown>, { fs, started: true, pushBlock: async () => {} });
  return { store, files };
}
const deleteReq = (cids: string[], signer: KeyPair, signerPub: string, timestamp: number): DeleteRequest => ({
  cids, ownerPub: signerPub, timestamp, signature: signStorageMsg(deletePayload(NET, cids, signerPub, timestamp), signer),
});
const replaceReq = (oldCids: string[], newCids: string[], signer: KeyPair, signerPub: string, timestamp: number): ReplaceRequest => ({
  oldCid: oldCids[0], oldAdditionalCids: oldCids.length > 1 ? oldCids.slice(1) : undefined,
  newCid: newCids[0], newAdditionalCids: newCids.length > 1 ? newCids.slice(1) : undefined,
  ownerPub: signerPub, uploaderSmokeAddr: 'smoke-owner', timestamp,
  signature: signStorageMsg(replacePayload(NET, oldCids, newCids, signerPub, timestamp), signer),
});

describe('holder: a captured request works nowhere but where its owner sent it', () => {
  const taken = async (change: (r: CacheRequest) => CacheRequest) => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(change(cacheReq(['file'], alice, alicePub, 1_000)));
    return h.held.has('file');
  };

  it('taken in as signed, and with nothing in it changed', async () => {
    expect(await taken(r => r)).toBe(true);
    // Passed on to a provider the owner did not name.
    expect(await taken(() => ({ ...cacheReq(['file'], alice, alicePub, 1_000, [malloryPub]), targetProviders: [holderPub] }))).toBe(false);
    // Aimed at other addresses, or its receipt led away.
    expect(await taken(r => ({ ...r, uploaderSmokeAddr: 'victim' }))).toBe(false);
    expect(await taken(r => ({ ...r, confirmedProviderSmokeAddrs: ['victim'] }))).toBe(false);
    expect(await taken(r => ({ ...r, replyAddr: 'mallory' }))).toBe(false);
    expect(await taken(r => ({ ...r, redundancyTarget: 30 }))).toBe(false);
    // Signed for another network.
    expect(await taken(() => cacheReq(['file'], alice, alicePub, 1_000, [holderPub], 'mainnet'))).toBe(false);
  });

  it('slices: each is fetched from its place in the list, and one receipt says it has them all', async () => {
    const asked = (slices: unknown) => cacheReq(['file', 'list', 's0', 's1'], alice, alicePub, 1_000, [holderPub], NET, { slices: slices as never });
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(asked({ lists: 1, number: 12 }));
    expect([...h.held].sort()).toEqual(['file', 'list', 's0', 's1']);
    expect([...h.fetchedFrom]).toMatchObject([['s0', { list: 'list', part: 0, number: 12 }], ['s1', { list: 'list', part: 1, number: 12 }]]);
    expect(h.receipts.map(r => r.cid)).toEqual(['file']);
    // Signed by its owner, and still no file.
    const other = node({ pub: holderPub, keys: holder });
    await other.cacheRequest(asked({ lists: 1, number: 70 }));
    expect([other.held.size, other.receipts.length]).toEqual([0, 0]);
    expect(await taken(r => ({ ...r, slices: { lists: 1, number: 3 } }))).toBe(false);
  });

  it('one who changes to slices keeps what another owner has of the same file, and an older request brings nothing back', async () => {
    const all = ['file', 'p0', 'p1', 'list', 's0', 's1'], { store } = realStore(all), h = node({ pub: holderPub, keys: holder }, [], { store });
    const whole = cacheReq(['file', 'p0', 'p1'], alice, alicePub, 1_000), here = async () => (await store.partsOf('file')).sort();
    await h.cacheRequest(whole);
    await h.cacheRequest(cacheReq(['file', 'p0', 'p1'], bob, bobPub, 1_000));
    await h.cacheRequest(cacheReq(['file', 'list', 's0', 's1'], alice, alicePub, 2_000, [holderPub], NET, { slices: { lists: 1, number: 12 } }));
    expect(await here()).toEqual(['list', 'p0', 'p1', 's0', 's1']);
    expect((await store.getClaims('p0'))!.claims.map(c => c.uploaderPub)).toEqual([bobPub]);
    const n = h.receipts.length;
    await h.cacheRequest(whole);                          // anyone it was sent to can send it again
    expect((await store.getClaims('p0'))!.claims.map(c => c.uploaderPub)).toEqual([bobPub]);
    expect(h.receipts).toHaveLength(n);
    await h.del(deleteReq(['file', 'p0', 'p1'], bob, bobPub, 3_000));
    await h.del(deleteReq(['file', 'p0', 'p1'], alice, alicePub, 3_000));
    expect((await Promise.all(all.map(c => store.hasLocalBlock(c)))).filter(Boolean)).toEqual([]);
  });

  it('after 15 days it is a replay, long before the withdrawal of the file may be forgotten', async () => {
    vi.setSystemTime(1_000 + maxRequestAgeMs());
    expect(await taken(r => r)).toBe(true);
    vi.setSystemTime(1_001 + maxRequestAgeMs());
    expect(await taken(r => r)).toBe(false);
    expect(maxRequestAgeMs()).toBe(15 * 86_400_000);
    expect(maxRequestAgeMs()).toBeLessThan(tombstoneRetainMs());
  });
});

describe('holder: a replayed delete after the owner re-publishes', () => {
  it('deletes nothing — and a NEWER delete by the owner still works', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    const captured = deleteReq(['file'], alice, alicePub, 2_000);
    await h.del(captured);
    expect(h.held.has('file')).toBe(false);                 // the genuine delete acted

    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 3_000));   // Alice re-publishes
    expect(h.held.has('file')).toBe(true);
    await h.del(captured);                                  // Mallory replays the capture
    expect(h.held.has('file')).toBe(true);

    await h.del(deleteReq(['file'], alice, alicePub, 4_000));
    expect(h.held.has('file')).toBe(false);
  });

  it('protects an inner content CID re-published under a new meta CID', async () => {
    // Same bytes ⇒ same content CID; the delete names it explicitly.
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['meta-1', 'content'], alice, alicePub, 1_000));
    const captured = deleteReq(['meta-1', 'content'], alice, alicePub, 2_000);
    await h.del(captured);
    await h.cacheRequest(cacheReq(['meta-2', 'content'], alice, alicePub, 3_000));
    await h.del(captured);
    expect(h.held.has('meta-2')).toBe(true);
    expect(h.held.has('content')).toBe(true);
  });

  it('a holder that acted on a delete refuses it again when the re-publish\'s pushed bytes beat its request', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    const captured = deleteReq(['file'], alice, alicePub, 2_000);
    await h.del(captured);
    await h.push('file');                                   // re-publish: the push arrives first…
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 3_000));   // …then its signed request
    expect(h.claims('file')).toEqual([{ uploaderPub: alicePub, publishedAt: 3_000 }]);
    await h.del(captured);                                  // owner known: only the replay guard can refuse it
    expect(h.held.has('file')).toBe(true);
    await h.del(deleteReq(['file'], alice, alicePub, 4_000));
    expect(h.held.has('file')).toBe(false);
  });

  it('a delete signed at exactly the owner\'s publish time is refused — equal cannot be ordered after it', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    await h.del(deleteReq(['file'], alice, alicePub, 1_000));
    expect(h.held.has('file')).toBe(true);
  });

  it('an owner-signed timestamp is only compared with the SAME owner\'s records', async () => {
    // Bob's (far later) cache request for the same bytes says nothing about
    // Alice's deletes: Bob's clock is not Alice's (PROPOSALS T3).
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['shared'], alice, alicePub, 1_000));   // cached for Alice
    await h.cacheRequest(cacheReq(['shared'], bob, bobPub, 9_000));       // already held: Bob joins as a claimant (D18)
    await h.del(deleteReq(['shared'], alice, alicePub, 2_000));
    // Her delete is not refused by Bob's later time: her claim goes; his copy stays.
    expect(h.claims('shared')).toEqual([{ uploaderPub: bobPub, publishedAt: 9_000 }]);
    expect(h.held.has('shared')).toBe(true);
  });
});

describe('owner\'s own node: a replayed delete after re-distributing', () => {
  it('neither deletes the copy nor stops tracking it', async () => {
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }]);
    const captured = deleteReq(['file'], alice, alicePub, Date.now() - 60_000);
    o.held.add('file');                                     // own upload, still held here
    o.meta.set('file', { claims: [{ uploaderPub: alicePub, publishedAt: 0 }] });
    await o.sm.distributeContent('file', alicePub, alice);
    expect(o.tracked.has('file')).toBe(true);
    await o.del(captured);
    expect(o.held.has('file')).toBe(true);
    expect(o.tracked.has('file')).toBe(true);
    expect(o.forgotten).toEqual([]);
  });
});

describe('replace requests', () => {
  it('a replayed replace after the owner re-publishes the old CID deletes nothing', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['old'], alice, alicePub, 1_000));
    const captured = replaceReq(['old'], ['new'], alice, alicePub, 2_000);
    await h.replace(captured);
    expect(h.held.has('old')).toBe(false);
    await h.cacheRequest(cacheReq(['old'], alice, alicePub, 3_000));     // Alice re-publishes old
    await h.replace(captured);
    expect(h.held.has('old')).toBe(true);
  });

  it('old CIDs smuggled into a valid replace are not deleted', async () => {
    // The additional-CID lists rode outside the signature, and only the primary's
    // owner was checked: any captured replace could delete anything listed.
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['old'], alice, alicePub, 1_000));
    await h.cacheRequest(cacheReq(['alice-other'], alice, alicePub, 1_000));
    const genuine = replaceReq(['old'], ['new'], alice, alicePub, 2_000);
    await h.replace({ ...genuine, oldAdditionalCids: ['alice-other'] });
    expect(h.held.has('alice-other')).toBe(true);
  });

  it('an owner cannot delete another uploader\'s CID by listing it in her own replace', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['old'], alice, alicePub, 1_000));
    await h.cacheRequest(cacheReq(['bobs-file'], bob, bobPub, 1_000));
    await h.replace(replaceReq(['old', 'bobs-file'], ['new'], alice, alicePub, 2_000));
    expect(h.held.has('old')).toBe(false);
    expect(h.held.has('bobs-file')).toBe(true);
  });
});

describe('cache requests', () => {
  it('additional CIDs smuggled into a valid cache request are not taken in under the uploader\'s name', async () => {
    const h = node({ pub: holderPub, keys: holder });
    const genuine = cacheReq(['file'], alice, alicePub, 1_000);
    await h.cacheRequest({ ...genuine, additionalCids: ['someone-elses'] });
    expect(h.held.has('someone-elses')).toBe(false);
    expect(h.claims('someone-elses')).toBeUndefined();
  });
});

describe('holder: a push never decides who a copy belongs to', () => {
  it('Mallory pushing the bytes of Alice\'s file, owner forged in the query, cannot then delete Alice\'s copy', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    await h.push('file', malloryPub);
    await h.del(deleteReq(['file'], mallory, malloryPub, 9_000));
    expect(h.held.has('file')).toBe(true);
    expect(h.claims('file')?.map(c => c.uploaderPub)).toEqual([alicePub]);
  });

  it('pushed bytes are held for no one until the owner\'s signed request arrives, then for that owner', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.push('file', malloryPub);                       // the push beats the request
    expect(h.held.has('file')).toBe(true);
    expect(h.claims('file')).toBeUndefined();
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    expect(h.claims('file')).toEqual([{ uploaderPub: alicePub, publishedAt: 1_000 }]);
  });

  it('bytes pushed while the pull is in flight take their owner from the request that asked for them', async () => {
    // Strict NAT: the reason the push path exists.
    let fail!: () => void;
    const h = node({ pub: holderPub, keys: holder }, [], { pullGate: new Promise<void>(r => { fail = r; }) });
    const req = h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    await new Promise(r => setTimeout(r, 0));
    await h.push('file');
    expect(h.claims('file')).toEqual([{ uploaderPub: alicePub, publishedAt: 1_000 }]);
    fail();
    await req;
    await h.del(deleteReq(['file'], alice, alicePub, 2_000));    // so the owner can still withdraw it
    expect(h.held.has('file')).toBe(false);
  });

  it('a claim ends with its failed pull: bytes pushed after it are held for no one until a request claims them', async () => {
    // Else a key that copied the CIDs off gossip, naming a dead address, held a
    // claim forever and took the owner's later push for itself.
    const h = node({ pub: holderPub, keys: holder }, [], { pullFails: true });
    await h.cacheRequest(cacheReq(['file'], mallory, malloryPub, 1_000));   // dead address: the pull fails
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 2_000));       // the owner, behind strict NAT
    await h.push('file');                                                   // the owner's push
    expect(h.claims('file')).toBeUndefined();
    expect(h.receipts).toEqual([]);
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 3_000));       // the owner's re-sent request
    expect(h.claims('file')).toEqual([{ uploaderPub: alicePub, publishedAt: 3_000 }]);
    expect(h.receipts.filter(r => r.cid === 'file')).toHaveLength(1);
  });
});

describe('holder: the replay guard survives a restart', () => {
  it('refuses a delete signed before the owner re-published, after restarting', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    const captured = deleteReq(['file'], alice, alicePub, 2_000);
    await h.del(captured);
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 3_000));   // re-published
    const r = node({ pub: holderPub, keys: holder }, [], { persisted: h.persisted });
    await r.del(captured);
    expect(r.held.has('file')).toBe(true);
    await r.del(deleteReq(['file'], alice, alicePub, 4_000));          // a newer delete still acts
    expect(r.held.has('file')).toBe(false);
  });

  it('also when the copy was already held as the owner re-published it (the holder missed the delete)', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    const missed = deleteReq(['file'], alice, alicePub, 2_000);        // never reached this holder
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 3_000));   // names a copy held here
    const r = node({ pub: holderPub, keys: holder }, [], { persisted: h.persisted });
    await r.del(missed);
    expect(r.held.has('file')).toBe(true);
  });

  it('another owner\'s publish time is never weighed against this owner\'s delete (PROPOSALS T3)', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['shared'], alice, alicePub, 1_000));
    await h.cacheRequest(cacheReq(['shared'], bob, bobPub, 9_000));     // same bytes, Bob's later clock
    const r = node({ pub: holderPub, keys: holder }, [], { persisted: h.persisted });
    await r.del(deleteReq(['shared'], alice, alicePub, 2_000));
    expect(r.claims('shared')).toEqual([{ uploaderPub: bobPub, publishedAt: 9_000 }]);   // hers released, not refused
    expect(r.held.has('shared')).toBe(true);
  });
});

describe('owner\'s own node: the replay guard survives a restart', () => {
  it('a restarted owner neither deletes nor forgets a re-distributed file on a delete signed before it', async () => {
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }]);
    const captured = deleteReq(['file'], alice, alicePub, Date.now() - 60_000);
    o.held.add('file');
    await o.sm.distributeContent('file', alicePub, alice);
    const r = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }], { persisted: o.persisted });
    await r.start();
    expect(r.tracked.has('file')).toBe(true);
    await r.deliverDelete(captured);
    expect(r.held.has('file')).toBe(true);
    expect(r.tracked.has('file')).toBe(true);
    expect(r.forgotten).toEqual([]);
  });

  it('a re-upload still staging here (no provider yet) survives a delete signed before it, before and after a restart', async () => {
    const o = node({ pub: alicePub, keys: alice });                    // no other provider: staging
    const captured = deleteReq(['file'], alice, alicePub, Date.now() - 60_000);
    o.held.add('file');
    const res = await o.sm.distributeContent('file', alicePub, alice);
    expect(res.providers).toEqual([]);
    await o.del(captured);
    expect(o.held.has('file')).toBe(true);
    const r = node({ pub: alicePub, keys: alice }, [], { persisted: o.persisted });
    await r.start();
    await r.deliverDelete(captured);
    expect(r.held.has('file')).toBe(true);
    expect(r.tracked.has('file')).toBe(true);
  });
});

describe('holder: a replayed OLD cache request', () => {
  it('does not bring back content its owner deleted — and the owner\'s own later re-publish is taken in', async () => {
    const h = node({ pub: holderPub, keys: holder });
    const old = cacheReq(['file'], alice, alicePub, 1_000);
    await h.cacheRequest(old);
    await h.del(deleteReq(['file'], alice, alicePub, 2_000));
    expect(h.held.has('file')).toBe(false);
    await h.cacheRequest(old);                                         // Mallory replays the capture
    expect(h.held.has('file')).toBe(false);
    expect(h.claims('file')).toBeUndefined();
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 3_000));
    expect(h.held.has('file')).toBe(true);
  });

  it('is refused whole when any CID in it was withdrawn after it was signed', async () => {
    const h = node({ pub: holderPub, keys: holder });
    const old = cacheReq(['meta-1', 'content'], alice, alicePub, 1_000);
    await h.cacheRequest(old);
    await h.del(deleteReq(['content'], alice, alicePub, 2_000));
    await h.cacheRequest(old);
    expect(h.held.has('content')).toBe(false);
  });

  it('another owner\'s withdrawal never refuses this owner\'s request (PROPOSALS T3)', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['shared'], alice, alicePub, 5_000));
    await h.del(deleteReq(['shared'], alice, alicePub, 6_000));
    await h.cacheRequest(cacheReq(['shared'], bob, bobPub, 1_000));     // Bob's clock is not Alice's
    expect(h.held.has('shared')).toBe(true);
    expect(h.claims('shared')?.map(c => c.uploaderPub)).toEqual([bobPub]);
  });
});

describe('holder: the withdrawal clock is not flushed by CIDs a request never delivers', () => {
  it('a request names at most a whole file\'s CIDs: 16 GiB of 8 MiB chunks, plus its root', async () => {
    expect(MAX_REQUEST_CIDS).toBe(16 * 1024 / 8 + 1);
    const h = node({ pub: holderPub, keys: holder });
    const cids = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag}-${i}`);
    await h.cacheRequest(cacheReq(cids(MAX_REQUEST_CIDS + 1, 'over'), alice, alicePub, 1_000));
    expect(h.held.size).toBe(0);
    await h.cacheRequest(cacheReq(cids(MAX_REQUEST_CIDS, 'max'), alice, alicePub, 1_000));
    expect(h.held.size).toBe(MAX_REQUEST_CIDS);
  });

  it('a file larger than the space offered is not begun', async () => {
    const h = node({ pub: holderPub, keys: holder });
    h.providers.get(holderPub)!.capacityGB = 1;
    const cids = Array.from({ length: 1024 / 8 + 3 }, (_, i) => `big-${i}`);
    await h.cacheRequest(cacheReq(cids, alice, alicePub, 1_000));
    expect(h.held.size).toBe(0);
    await h.cacheRequest(cacheReq(cids.slice(0, 1024 / 8 + 1), alice, alicePub, 1_001));
    expect(h.held.size).toBe(1024 / 8 + 1);
  });

  it('requests naming more CIDs than the clock holds, none of them delivered, leave the owner\'s withdrawal standing', async () => {
    const h = node({ pub: holderPub, keys: holder }, [], { pullFails: true });
    h.held.add('file');                                                 // bytes here, so Alice's request records her
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    await h.del(deleteReq(['file'], alice, alicePub, 2_000));
    expect(h.held.has('file')).toBe(false);
    const per = 2_049;                                                  // each request within the cap (asserted below)
    for (let r = 0; r * per <= MAX_WITHDRAWAL_RECORDS; r++) {
      const junk = Array.from({ length: per }, (_, i) => `junk-${r}-${i}`);
      await h.cacheRequest(cacheReq(junk, mallory, malloryPub, 3_000 + r));
    }
    h.held.add('file');                                                 // a push, or a read cache, put the bytes back
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));   // the captured old request, replayed
    expect(h.claims('file')).toBeUndefined();
    expect(h.receipts.filter(r => r.cid === 'file')).toHaveLength(1);   // only the genuine one, before the delete
    expect(per).toBeLessThanOrEqual(MAX_REQUEST_CIDS);                  // else the junk was refused, not proven harmless
  });
});

describe('holder: custody is confirmed only for a whole file held for the owner who asked', () => {
  const receiptsFor = (h: { receipts: StorageReceipt[] }, cid: string) => h.receipts.filter(r => r.cid === cid);

  it('bytes pushed with no signed request get no receipt; the request then records the owner and confirms', async () => {
    // The request was lost in an unformed mesh (SCREENING.md §7). A receipt here
    // would make the owner count a copy its own delete can never reach.
    const h = node({ pub: holderPub, keys: holder });
    await h.push('file');
    expect(h.receipts).toEqual([]);
    expect(h.claims('file')).toBeUndefined();
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    expect(h.claims('file')).toEqual([{ uploaderPub: alicePub, publishedAt: 1_000 }]);
    expect(receiptsFor(h, 'file')).toHaveLength(1);
    await h.del(deleteReq(['file'], alice, alicePub, 2_000));
    expect(h.held.has('file')).toBe(false);
  });

  it('a pushed manifest is not confirmed before the rest of its file is here', async () => {
    // Strict NAT: every pull fails, the blocks arrive by push one at a time. A
    // receipt for the root alone lets the publisher release chunks no holder has.
    let fail!: () => void;
    const h = node({ pub: holderPub, keys: holder }, [], { pullGate: new Promise<void>(r => { fail = r; }) });
    const req = h.cacheRequest(cacheReq(['meta', 'chunk'], alice, alicePub, 1_000));
    await new Promise(r => setTimeout(r, 0));
    await h.push('meta');                                  // lands during its pull
    expect(h.claims('meta')?.map(c => c.uploaderPub)).toEqual([alicePub]);
    expect(h.receipts).toEqual([]);
    await h.push('chunk');                                 // before its pull began: held for no one yet
    expect(h.receipts).toEqual([]);
    fail();
    await req;                                             // the request reaches the chunk, claims it, confirms
    expect(receiptsFor(h, 'meta')).toHaveLength(1);
    expect(h.receipts).toHaveLength(1);
  });

  const slow = (h: ReturnType<typeof node>, dead: string) => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; }), pulled: string[] = [];
    (h.sm as unknown as { store: Record<string, unknown> }).store.cache = async (c: string, _t: number, _addr?: string, owner?: Owner) => {
      pulled.push(c);
      if (c === dead) throw new Error('pull failed');        // a dead address fails at once…
      if (c === 'c2') await gate;                            // …the next CID's pull takes its time
      h.held.add(c);
      if (owner) h.meta.set(c, { claims: [{ ...owner }] });
    };
    return { pulled, release };
  };

  it('a pull that failed fast, then a push before the request ends: the request records the owner and confirms', async () => {
    const h = node({ pub: holderPub, keys: holder }), { pulled, release } = slow(h, 'c1');
    const req = h.cacheRequest(cacheReq(['meta', 'c1', 'c2'], alice, alicePub, 1_000));
    await vi.waitFor(() => expect(pulled).toContain('c2'));
    await h.push('c1');                                      // no claim awaits it any more: held for no one
    expect(h.claims('c1')).toBeUndefined();
    release();
    await req;
    expect(h.claims('c1')).toEqual([{ uploaderPub: alicePub, publishedAt: 1_000 }]);
    expect(h.receipts).toHaveLength(1);
  });

  it('a file whose own block cannot be pulled: no part is fetched; once that was pushed, her next request brings the rest', async () => {
    const h = node({ pub: holderPub, keys: holder }), { pulled } = slow(h, 'meta');
    await h.cacheRequest(cacheReq(['meta', 'chunk'], alice, alicePub, 1_000));
    expect([pulled, h.receipts]).toEqual([['meta'], []]);
    await h.push('meta');                                    // no claim awaits it: held for no one
    expect(h.claims('meta')).toBeUndefined();
    await h.cacheRequest(cacheReq(['meta', 'chunk'], alice, alicePub, 1_000));
    expect(h.claims('meta')).toEqual([{ uploaderPub: alicePub, publishedAt: 1_000 }]);
    expect(h.receipts).toHaveLength(1);
    expect(h.receipts[0]).toMatchObject({ cid: 'meta', ownerPub: alicePub });
    expect(h.intake.unclaimedCount).toBe(0);
  });

  it('a squatter\'s earlier claim no longer keeps the copy from its real owner: she gets her own claim and receipt (D18)', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['meta', 'content'], mallory, malloryPub, 1_000));   // Mallory pre-claims
    await h.cacheRequest(cacheReq(['meta', 'content'], alice, alicePub, 2_000));
    expect(receiptsFor(h, 'meta').map(r => r.ownerPub)).toEqual([malloryPub, alicePub]);
    expect(h.claims('meta')?.map(c => c.uploaderPub)).toEqual([malloryPub, alicePub]);
    expect(h.claims('content')?.map(c => c.uploaderPub)).toEqual([malloryPub, alicePub]);
  });

  it('the receipt names whom the copy is held for, and the owner admits only a copy held for itself', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['meta', 'content'], mallory, malloryPub, 1_000));   // Mallory claimed it first
    await h.cacheRequest(cacheReq(['mAlice'], alice, alicePub, 1_500));
    expect(receiptsFor(h, 'meta')[0].ownerPub).toBe(malloryPub);
    expect(receiptsFor(h, 'mAlice')[0].ownerPub).toBe(alicePub);
    // Alice tracks `meta` as her own (identical bytes): the holder's receipt for
    // Mallory's copy must not count for her — Mallory can delete that copy.
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }]);
    o.held.add('meta');
    await o.sm.distributeContent('meta', alicePub, alice, ['content']);
    await o.sm.handleReceipt(receiptsFor(h, 'meta')[0]);
    expect(o.sm.holderCounts('meta').ever).toBe(0);
    const forAlice = node({ pub: holderPub, keys: holder });
    await forAlice.cacheRequest(cacheReq(['meta', 'content'], alice, alicePub, 2_000));
    await o.sm.handleReceipt(receiptsFor(forAlice, 'meta')[0]);
    expect(o.sm.holderCounts('meta').ever).toBe(1);
  });

  it('a reader\'s receipt that a provider served the bytes admits no holder', async () => {
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }]);
    o.held.add('file');
    await o.sm.distributeContent('file', alicePub, alice);
    const unsigned = { cid: 'file', providerPub: holderPub, requesterPub: malloryPub, latencyMs: 5, success: true,
      timestamp: Date.now(), ownerPub: alicePub };
    await o.sm.handleReceipt({ ...unsigned, signature: signStorageMsg(receiptSigningPayload(unsigned), mallory) } as StorageReceipt);
    expect(o.sm.holderCounts('file').ever).toBe(0);
  });

  it('another key\'s pull stuck in flight does not drop the owner\'s request for the same CID', async () => {
    const h = node({ pub: holderPub, keys: holder }, [], { pullHangsFor: malloryPub });
    void h.cacheRequest(cacheReq(['file'], mallory, malloryPub, 1_000));   // stuck on a dead address
    await new Promise(r => setTimeout(r, 0));
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 2_000));
    expect(h.claims('file')).toEqual([{ uploaderPub: alicePub, publishedAt: 2_000 }]);
    expect(receiptsFor(h, 'file')).toHaveLength(1);
  });
});

describe('holder: a capped set of claimants per held CID (DECISIONS.md D18)', () => {
  const receiptsFor = (h: { receipts: StorageReceipt[] }, cid: string) => h.receipts.filter(r => r.cid === cid);
  /** Alice's open block, valid under `policy`'s attesters — what her node sends as `ownerOpen`. */
  const aliceOpen = (): string => {
    const keys = engineKeysFromAppPrivate(alice.priv);
    const commitment = deriveCommitment('alice-nullifier', keys.pub);
    const now = Date.now();
    const open = createOpenBlock({
      accountId: keys.pub, identityCommitment: commitment, timestamp: now,
      attestations: attestAt(keys.pub, commitment, now),
    }, keys.priv, new AccountAccumulator());
    return blockToBase64(open);
  };
  /** `n` claims by throwaway keys — what a squatter who saw the CIDs on gossip can make for free. */
  const squat = (h: ReturnType<typeof node>, cid: string, n: number) => {
    let set: ClaimSet | null = null;
    for (let i = 0; i < n; i++) set = admitClaim(set, { uploaderPub: `squatter-${i}`, publishedAt: i }).set;
    h.held.add(cid);
    h.meta.set(cid, set!);
  };

  it('a claimant\'s delete removes only its own claim — never another claimant\'s bytes; the last one takes them', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['file'], mallory, malloryPub, 1_000));
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 2_000));
    await h.del(deleteReq(['file'], mallory, malloryPub, 3_000));
    expect(h.held.has('file')).toBe(true);
    expect(h.claims('file')).toEqual([{ uploaderPub: alicePub, publishedAt: 2_000 }]);
    await h.del(deleteReq(['file'], alice, alicePub, 4_000));
    expect(h.held.has('file')).toBe(false);
  });

  it('a stranger\'s delete moves no claim at all', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    await h.del(deleteReq(['file'], bob, bobPub, 2_000));
    expect(h.claims('file')).toEqual([{ uploaderPub: alicePub, publishedAt: 1_000 }]);
    expect(h.held.has('file')).toBe(true);
  });

  it('the cap holds: with the set full of squatters an unattested owner gets no claim and no receipt, and says why', async () => {
    const h = node({ pub: holderPub, keys: holder });
    squat(h, 'file', MAX_CLAIMANTS_PER_CID);
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    expect(h.claims('file')).toHaveLength(MAX_CLAIMANTS_PER_CID);
    expect(h.claims('file')?.some(c => c.uploaderPub === alicePub)).toBe(false);
    expect(receiptsFor(h, 'file')).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`held for ${MAX_CLAIMANTS_PER_CID} other claimants already`));
  });

  it('a squatter filling the cap does not lock out the real owner: her open block displaces the oldest unattested claim', async () => {
    const h = node({ pub: holderPub, keys: holder }, [], { identityPolicy: testIdentityPolicy() });
    squat(h, 'file', MAX_CLAIMANTS_PER_CID);
    await h.cacheRequest({ ...cacheReq(['file'], alice, alicePub, 1_000), ownerOpen: aliceOpen() });
    expect(h.claims('file')).toHaveLength(MAX_CLAIMANTS_PER_CID);
    expect(h.claims('file')?.some(c => c.uploaderPub === 'squatter-0')).toBe(false);
    expect(h.claims('file')?.at(-1)).toEqual({ uploaderPub: alicePub, publishedAt: 1_000, attested: true });
    expect(receiptsFor(h, 'file').map(r => r.ownerPub)).toEqual([alicePub]);
  });

  it('Alice\'s open block on Mallory\'s request, or one attested by keys outside the policy, attests nothing', async () => {
    const h = node({ pub: holderPub, keys: holder }, [], { identityPolicy: testIdentityPolicy() });
    squat(h, 'file', MAX_CLAIMANTS_PER_CID);
    await h.cacheRequest({ ...cacheReq(['file'], mallory, malloryPub, 1_000), ownerOpen: aliceOpen() });
    expect(h.claims('file')?.some(c => c.uploaderPub === malloryPub)).toBe(false);
    const other = node({ pub: holderPub, keys: holder }, [], { identityPolicy: testIdentityPolicy('testnet', [engineKeyPair(), engineKeyPair()]) });
    squat(other, 'file', MAX_CLAIMANTS_PER_CID);
    await other.cacheRequest({ ...cacheReq(['file'], alice, alicePub, 1_000), ownerOpen: aliceOpen() });
    expect(other.claims('file')?.some(c => c.uploaderPub === alicePub)).toBe(false);
  });

  it('after a displacement no withdrawal deletes the copy — a displaced owner may still count it', async () => {
    const h = node({ pub: holderPub, keys: holder }, [], { identityPolicy: testIdentityPolicy() });
    squat(h, 'file', MAX_CLAIMANTS_PER_CID - 1);
    await h.cacheRequest(cacheReq(['file'], mallory, malloryPub, 500));          // newest unattested claim: hers
    // Bob's claim is the oldest unattested one: he is displaced, and his copy here is all he may have.
    h.meta.set('file', { claims: [{ uploaderPub: bobPub, publishedAt: 1 }, ...h.meta.get('file')!.claims.slice(1)] });
    await h.cacheRequest({ ...cacheReq(['file'], alice, alicePub, 1_000), ownerOpen: aliceOpen() });
    expect(h.claims('file')?.some(c => c.uploaderPub === bobPub)).toBe(false);
    expect(h.meta.get('file')?.pinned).toBe(true);
    await h.del(deleteReq(['file'], mallory, malloryPub, 2_000));
    await h.del(deleteReq(['file'], alice, alicePub, 2_000));
    expect(h.claims('file')?.some(c => c.uploaderPub === alicePub || c.uploaderPub === malloryPub)).toBe(false);
    expect(h.held.has('file')).toBe(true);
  });

  it('the owner\'s node sends its open block with every cache request', async () => {
    const keys = engineKeysFromAppPrivate(alice.priv);
    const open = blockFromBase64(aliceOpen());
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }], { chains: new Map([[keys.pub, [open]]]) });
    o.held.add('file');
    await o.sm.distributeContent('file', alicePub, alice);
    expect(o.cacheRequests.length).toBeGreaterThan(0);
    for (const r of o.cacheRequests) expect(r.ownerOpen).toBe(blockToBase64(open));
  });
});

describe('holder: a cache group never carries a delete past the per-CID checks (real SmokeStore cascade)', () => {
  it('a stranger listing another owner\'s held CID beside her own cannot delete it through her own file', async () => {
    const { store } = realStore(['y', 'x']);
    const h = node({ pub: holderPub, keys: holder }, [], { store });
    await h.cacheRequest(cacheReq(['y'], alice, alicePub, 1_000));
    await h.cacheRequest(cacheReq(['x', 'y'], mallory, malloryPub, 2_000));
    await h.del(deleteReq(['x'], mallory, malloryPub, 3_000));
    expect(await store.isCached('x')).toBe(false);
    expect(await store.isCached('y')).toBe(true);
    expect((await store.getClaims('y'))?.claims).toEqual([{ uploaderPub: alicePub, publishedAt: 1_000, file: true }]);
  });

  it('two owners of the same bytes: the second owner\'s delete or replace leaves the first owner\'s copy', async () => {
    const { store } = realStore(['mAlice', 'mBob', 'mBob2', 'mBob3', 'content']);
    const h = node({ pub: holderPub, keys: holder }, [], { store });
    await h.cacheRequest(cacheReq(['mAlice', 'content'], alice, alicePub, 1_000));
    await h.cacheRequest(cacheReq(['mBob', 'content'], bob, bobPub, 2_000));
    await h.del(deleteReq(['mBob'], bob, bobPub, 3_000));
    expect(await store.isCached('mBob')).toBe(false);
    expect(await store.isCached('content')).toBe(true);
    await h.cacheRequest(cacheReq(['mBob2', 'content'], bob, bobPub, 4_000));
    await h.replace(replaceReq(['mBob2'], ['mBob3'], bob, bobPub, 5_000));
    expect(await store.isCached('content')).toBe(true);
    expect((await store.getClaims('content'))?.claims).toEqual([{ uploaderPub: alicePub, publishedAt: 1_000 }]);
  });

  it('a delete the holder missed, signed before the owner re-published the content under a new meta CID, spares the content', async () => {
    const { store } = realStore(['m1', 'm2', 'content']);
    const h = node({ pub: holderPub, keys: holder }, [], { store });
    await h.cacheRequest(cacheReq(['m1', 'content'], alice, alicePub, 1_000));
    const missed = deleteReq(['m1'], alice, alicePub, 2_000);           // never reached this holder in time
    await h.cacheRequest(cacheReq(['m2', 'content'], alice, alicePub, 3_000));
    await h.del(missed);                                               // arrives late, or replayed
    expect(await store.isCached('m1')).toBe(false);                    // m1 really was withdrawn
    expect(await store.isCached('m2')).toBe(true);
    expect(await store.isCached('content')).toBe(true);
    expect((await store.getClaims('content'))?.claims).toEqual([{ uploaderPub: alicePub, publishedAt: 3_000 }]);
  });

  it('the owner\'s own delete of a root still reaches every chunk listed with it', async () => {
    const { store } = realStore(['meta', 'c1', 'c2']);
    const h = node({ pub: holderPub, keys: holder }, [], { store });
    await h.cacheRequest(cacheReq(['meta', 'c1', 'c2'], alice, alicePub, 1_000));
    await h.del(deleteReq(['meta'], alice, alicePub, 2_000));          // the UI names only the root of a streamed file
    for (const c of ['meta', 'c1', 'c2']) expect(await store.isCached(c)).toBe(false);
    expect(await store.listCached()).toEqual([]);
  });
});

describe('stand-in and holder: the owner\'s list (real SmokeStore)', () => {
  type Intake = { takeInSpare(f: { cid: string; parts: string[]; owner: string; listedAt: number }, sources: string[], me: string): Promise<boolean> };
  const spare = (h: ReturnType<typeof node>, listedAt: number) =>
    (h.intake as unknown as Intake).takeInSpare({ cid: 'm', parts: ['c1', 'c2'], owner: alicePub, listedAt }, ['caller', 'other'], holderPub);
  const list = (timestamp: number, over: Partial<HolderList> = {}, signer = alice): HolderList => {
    const l = { cid: 'm', owner: alicePub, timestamp, holders: [holderPub], standIns: [bobPub], parts: partsHash(['c1', 'c2']), ...over };
    return { ...l, signature: signStorageMsg(holderListPayload(l, NET), signer) };
  };

  it('a spare is all of the file, held for its owner; nobody is told, and the owner\'s delete takes it away', async () => {
    const { store } = realStore(['m', 'c1', 'c2']);
    const h = node({ pub: holderPub, keys: holder }, [], { store });
    expect(await spare(h, 1_000)).toBe(true);
    expect(h.receipts).toEqual([]);
    expect(await store.partsOf('m')).toEqual(expect.arrayContaining(['c1', 'c2']));
    for (const c of ['m', 'c1', 'c2']) expect((await store.getClaims(c))?.claims).toEqual([{ uploaderPub: alicePub, publishedAt: 1_000, attested: true, ...(c === 'm' ? { file: true } : {}) }]);
    await h.del(deleteReq(['m'], alice, alicePub, 2_000));
    for (const c of ['m', 'c1', 'c2']) expect(await store.isCached(c)).toBe(false);
    expect(await spare(h, 1_500)).toBe(false);                      // a list from before the delete brings nothing back
  });

  it('a file of which a part cannot be had is not taken', async () => {
    const h = node({ pub: holderPub, keys: holder }, [], { pullFails: true });
    h.held.add('m');
    expect(await spare(h, 1_000)).toBe(false);
  });

  it('a list is kept with the copy when it is the owner\'s newest; one that goes by an older one is sent it', async () => {
    const { store } = realStore(['m', 'c1', 'c2']);
    const h = node({ pub: holderPub, keys: holder }, [{ pub: bobPub, deviceId: 'dev-bob' }, { pub: malloryPub, deviceId: 'dev-m' }], { store });
    const now = 10_000_000, kept = async () => (await store.getClaims('m'))?.claims[0]?.list?.timestamp;
    const hear = async (msg: unknown) => { await h.sm.onStorageMessage('list', msg); return kept(); };
    expect(await hear(list(now))).toBeUndefined();                  // not held here
    await h.cacheRequest(cacheReq(['m', 'c1', 'c2'], alice, alicePub, 1_000));
    expect(await hear(list(now, {}, mallory))).toBeUndefined();     // not the owner's signature
    expect(await hear(list(now + 2 * SHELF_CLOCK_MS))).toBeUndefined();      // from the future
    expect(await hear(list(now))).toBe(now);
    expect(await hear(list(now - 5))).toBe(now);
    const sentLists = () => h.sent.filter(s => s.kind === 'list').map(s => [s.to, (s.msg as HolderList).timestamp]);
    expect(sentLists()).toEqual([]);
    // Another holder shows its older one: it is sent the newer, if that list names it and it signed for asking here, now.
    const show = async (from: string, keys: KeyPair, o: { to?: string; ts?: number } = {}) => {
      const l = list(now - 5), c = { from, to: o.to ?? holderPub, ts: o.ts ?? now };
      const sig = signStorageMsg(`show-list-v1|${NET}|${l.signature}|${from}|${c.to}|${c.ts}`, keys);
      await hear({ ...l, ...c, showSig: sig });
      return sentLists().length;
    };
    expect(await show(malloryPub, mallory)).toBe(0);                 // not named
    expect(await show(bobPub, mallory)).toBe(0);                     // another's name
    expect(await show(bobPub, bob, { to: malloryPub })).toBe(0);     // shown to somebody else
    expect(await show(bobPub, bob, { ts: now - 2 * SHELF_CLOCK_MS })).toBe(0);
    expect(await show(bobPub, bob)).toBe(1);
    expect(await show(bobPub, bob)).toBe(1);                         // once an hour
    expect(sentLists()).toEqual([[`addr-${bobPub.slice(0, 6)}`, now]]);
    vi.setSystemTime(now + 3_600_000);
    expect(await show(bobPub, bob)).toBe(2);
  });
});

describe('holder: a replace whose new version lists the same bytes keeps them (real SmokeStore cascade)', () => {
  it.each([
    ['named in both lists', ['m1', 'c']],
    ['reached only through the old root\'s cache group', ['m1']],
  ])('%s', async (_, oldCids) => {
    const { store, files } = realStore(['m1', 'c', 'm2']);
    const h = node({ pub: holderPub, keys: holder }, [], { store });
    await h.cacheRequest(cacheReq(['m1', 'c'], alice, alicePub, 1_000));
    await h.replace(replaceReq(oldCids, ['m2', 'c'], alice, alicePub, 2_000));
    expect(await store.isCached('m1')).toBe(false);
    expect(files.has('/blocks/c')).toBe(true);
    expect(await store.isCached('c')).toBe(true);
    expect((await store.getClaims('c'))?.claims).toEqual([{ uploaderPub: alicePub, publishedAt: 2_000 }]);
  });
});

describe('owner\'s own node: its own upload is its own, inner CIDs included', () => {
  it('another key can neither claim an inner CID of an own upload by cache request or push, nor delete it', async () => {
    const { store, files } = realStore(['meta', 'content']);           // own upload: bytes, no /cached marker
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }], { store });
    await o.sm.distributeContent('meta', alicePub, alice, ['content']);
    // Alice's node is a provider too, so Mallory can name it as a target.
    await o.cacheRequest(cacheReq(['content'], mallory, malloryPub, Date.now(), [alicePub]));
    await o.push('content');
    expect(await store.getClaims('content')).toBeNull();
    expect(await store.isCached('content')).toBe(false);               // still an own upload, not a cached copy
    expect(o.receipts).toEqual([]);
    await o.del(deleteReq(['content'], mallory, malloryPub, Date.now() + 1_000));
    expect(files.has('/blocks/content')).toBe(true);
  });

  it('a tracked inner CID resolves to its owner before any cached-meta recorded for another key', async () => {
    const { store, files } = realStore(['meta', 'content']);
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }], { store });
    await o.sm.distributeContent('meta', alicePub, alice, ['content']);
    await store.markCached('content');                                 // a claim recorded before this node tracked it
    await store.recordOwner('content', { uploaderPub: malloryPub, publishedAt: 1 });
    await o.del(deleteReq(['content'], mallory, malloryPub, Date.now() + 1_000));
    expect(files.has('/blocks/content')).toBe(true);
  });

  it('nor by a replace that names it as new content — first making a file of her own here, so the node counts as its holder', async () => {
    const { store, files } = realStore(['meta', 'content', 'mOld']);
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }], { store });
    await o.sm.distributeContent('meta', alicePub, alice, ['content']);
    const t0 = Date.now();
    await o.cacheRequest(cacheReq(['mOld'], mallory, malloryPub, t0, [alicePub]));
    expect((await store.getClaims('mOld'))?.claims.map(c => c.uploaderPub)).toEqual([malloryPub]);   // the node holds m-old for her
    await o.replace(replaceReq(['mOld'], ['content'], mallory, malloryPub, t0 + 1));
    expect(await store.getClaims('content')).toBeNull();
    expect(await store.isCached('content')).toBe(false);
    expect(o.receipts.filter(r => r.cid === 'content')).toEqual([]);
    // Her tombstone for it would reach nothing: no cached copy is recorded for her.
    expect(await store.listCached()).not.toContain('content');
    expect(files.has('/blocks/content')).toBe(true);
  });
});

describe('owner\'s own node: a deleted staging file stays deleted', () => {
  const addProvider = (o: ReturnType<typeof node>) => o.providers.set(holderPub,
    { pub: holderPub, capacityGB: 10, score: 1, deviceId: 'dev-holder', smokeAddr: 'addr-holder' });

  it('a provider registering after the delete neither re-tracks nor re-requests it', async () => {
    const o = node({ pub: alicePub, keys: alice });                    // no other provider: staging
    o.held.add('file');
    expect((await o.sm.distributeContent('file', alicePub, alice)).providers).toEqual([]);
    o.sm.publishDelete(['file'], alicePub, alice);
    addProvider(o);
    await o.retryPending();
    expect(o.tracked.has('file')).toBe(false);
    expect(o.cacheRequests).toEqual([]);
  });

  it('nor does it re-distribute the old content of a replace', async () => {
    const o = node({ pub: alicePub, keys: alice });
    o.held.add('old');
    await o.sm.distributeContent('old', alicePub, alice);
    await o.sm.replaceContent('old', 'new', alicePub, alice);           // also staging: still no provider
    addProvider(o);
    await o.retryPending();
    expect(o.tracked.has('old')).toBe(false);
    expect(o.cacheRequests.map(r => r.cid)).toEqual(['new']);
  });

  it('nor when the delete lands while a retry is still preparing its request', async () => {
    const o = node({ pub: alicePub, keys: alice });
    o.held.add('file');
    await o.sm.distributeContent('file', alicePub, alice, ['inner']);  // staging
    addProvider(o);
    // The retry waits on hub registration for its own address; the delete lands meanwhile.
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const st = (o.sm as unknown as { store: { getSmokeHostname: () => Promise<string> } }).store;
    st.getSmokeHostname = () => gate.then(() => 'smoke-self');
    const retry = o.retryPending();
    await new Promise(r => setTimeout(r, 0));
    o.sm.publishDelete(['file'], alicePub, alice);
    release();
    await retry;
    expect(o.tracked.has('file')).toBe(false);
    expect(o.persisted.trackedRecords.has('file')).toBe(false);
    expect((o.sm as unknown as { ownCids: Map<string, unknown> }).ownCids.has('inner')).toBe(false);
    expect(o.cacheRequests).toEqual([]);
  });

  it('nor when a deletion made elsewhere lands while a repair is still preparing its request', async () => {
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }]);
    o.held.add('file');
    await o.sm.distributeContent('file', alicePub, alice);
    o.cacheRequests.length = 0;
    vi.setSystemTime(Date.now() + 3_600_000);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; }), asked = vi.fn(() => gate.then(() => 'smoke-self'));
    (o.sm as unknown as { store: { getSmokeHostname: () => Promise<string> } }).store.getSmokeHostname = asked;
    const repair = (o.sm as unknown as { retryUnconfirmedDistributions(): Promise<void> }).retryUnconfirmedDistributions();
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    o.sm.publishDelete(['file'], alicePub, alice, Date.now() - 1_000);     // the tombstone's own time: the request is newer
    release();
    await repair;
    expect([o.cacheRequests, o.tracked.has('file'), (o.sm as unknown as { pushing: number }).pushing]).toEqual([[], false, 0]);
  });

  it('a deletion is signed after all this device signed about the file, also when the clock was set back', async () => {
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }]);
    o.held.add('file');
    await o.sm.distributeContent('file', alicePub, alice);
    const signed = Date.now();
    vi.setSystemTime(signed - 3_600_000);
    o.sent.length = 0;
    o.sm.publishDelete(['file'], alicePub, alice);
    expect(o.sent.map(m => (m.msg as DeleteRequest).timestamp)).toEqual([signed + 1]);
  });

  it('a fresh upload deleted while its first request is prepared is not tracked or published', async () => {
    const o = node({ pub: alicePub, keys: alice });
    addProvider(o);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const st = (o.sm as unknown as { store: { getSmokeHostname: () => Promise<string> } }).store;
    st.getSmokeHostname = () => gate.then(() => 'smoke-self');
    const dist = o.sm.distributeContent('file', alicePub, alice);
    await new Promise(r => setTimeout(r, 0));
    o.sm.publishDelete(['file'], alicePub, alice);
    release();
    expect((await dist).providers).toEqual([]);
    expect(o.tracked.has('file')).toBe(false);
    expect(o.cacheRequests).toEqual([]);
  });
});

describe('holder: a replayed replace never takes back new content its owner withdrew since', () => {
  it('drops the old content it names, but does not re-take the withdrawn new content', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.cacheRequest(cacheReq(['old'], alice, alicePub, 1_000));
    await h.cacheRequest(cacheReq(['new'], alice, alicePub, 1_500));
    const captured = replaceReq(['old'], ['new'], alice, alicePub, 2_000);   // never reached this holder in time
    await h.del(deleteReq(['new'], alice, alicePub, 3_000));
    await h.replace(captured);
    expect(h.held.has('old')).toBe(false);
    expect(h.held.has('new')).toBe(false);
  });
});

describe('whose withdrawal it is', () => {
  const filesOf = (n: ReturnType<typeof node>) => (n.sm as unknown as { files: { lastWithdrawal(): number; withdrawnAt(cid: string): number | undefined } }).files;

  it('a stranger\'s deletions are no withdrawals of this device\'s accounts: they hold up none of its own lines', async () => {
    const h = node({ pub: holderPub, keys: holder });
    for (let i = 0; i < 5; i++) {
      await h.cacheRequest(cacheReq([`f${i}`], alice, alicePub, 1_000));
      await h.del(deleteReq([`f${i}`], alice, alicePub, 2_000));
    }
    expect([h.held.size, filesOf(h).lastWithdrawal()]).toEqual([0, 0]);
  });

  it('one by another device of the same account is, as of when it was signed', async () => {
    const o = node({ pub: alicePub, keys: alice });
    await o.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000, [alicePub]));
    expect(o.held.has('file')).toBe(true);
    await o.del(deleteReq(['file'], alice, alicePub, 2_000));
    expect([o.held.has('file'), filesOf(o).withdrawnAt('file'), filesOf(o).lastWithdrawal()]).toEqual([false, 2_000, 2_000]);
  });
});

describe('the same bytes published as two files: withdrawing one leaves what the other lists', () => {
  it('owner: the delete names, and returns for local deletion, only what no other own file lists', async () => {
    const o = node({ pub: alicePub, keys: alice });
    await o.sm.distributeContent('m1', alicePub, alice, ['X', 'only-1']);   // staging: no provider
    await o.sm.distributeContent('m2', alicePub, alice, ['X']);
    expect(o.sm.publishDelete(['m1', 'X', 'only-1'], alicePub, alice)).toEqual(['m1', 'only-1']);
    expect(o.tracked.has('m2')).toBe(true);
    expect((o.sm as unknown as { ownCids: Map<string, unknown> }).ownCids.has('X')).toBe(true);
  });

  it('owner: releasing one file\'s copy keeps an inner CID another unreleased own file lists', async () => {
    const holders = Array.from({ length: 10 }, (_, i) => ({ pub: `h${i}`, deviceId: `dev-${i}` }));
    const o = node({ pub: alicePub, keys: alice }, holders);
    for (const c of ['m1', 'm2', 'X']) o.held.add(c);
    await o.sm.distributeContent('m1', alicePub, alice, ['X']);
    await o.sm.distributeContent('m2', alicePub, alice, ['X']);
    const internals = o.sm as unknown as {
      store: Record<string, unknown>;
      trackedCids: Map<string, { confirmedProviders: Set<string> }>;
      releasePublisherCopy(cid: string): Promise<void>;
    };
    internals.store.fetchBlockFromProvider = async () => new Uint8Array([1]);
    internals.trackedCids.get('m1')!.confirmedProviders = new Set(holders.map(h => h.pub));
    await internals.releasePublisherCopy('m1');
    expect(o.held.has('m1')).toBe(false);
    expect(o.held.has('X')).toBe(true);
    expect(o.held.has('m2')).toBe(true);
  });

  it('owner: deleting one own stream file leaves the chunks another own file\'s chunk index lists', async () => {
    const { store } = realStore();
    const deleted: string[] = [];
    Object.assign(store as unknown as Record<string, unknown>, { opfs: { delete: async (c: string) => { deleted.push(c); } } });
    const save = (store as unknown as { saveChunkIndex(m: string, c: string[]): Promise<void> }).saveChunkIndex.bind(store);
    await save('m1', ['X', 'c1']);
    await save('m2', ['X']);
    await store.deleteBlock('m1');
    expect(deleted).toContain('c1');
    expect(deleted).not.toContain('X');
    await store.deleteBlock('m2');
    expect(deleted).toContain('X');                                    // the last file listing it takes it
  });

  it('holder: the owner\'s delete of one root does not cascade into content the other root still lists', async () => {
    const { store } = realStore(['m1', 'm2', 'X']);
    const h = node({ pub: holderPub, keys: holder }, [], { store });
    await h.cacheRequest(cacheReq(['m1', 'X'], alice, alicePub, 1_000));
    await h.cacheRequest(cacheReq(['m2', 'X'], alice, alicePub, 2_000));
    await h.cacheRequest(cacheReq(['m1', 'X'], alice, alicePub, 2_500));   // m1's repair: both raised past m2's publish
    await h.del(deleteReq(['m1'], alice, alicePub, 3_000));             // the UI names only the root of a stream
    expect(await store.isCached('m1')).toBe(false);
    expect(await store.isCached('X')).toBe(true);
    expect(await store.isCached('m2')).toBe(true);
    await h.del(deleteReq(['m2'], alice, alicePub, 4_000));
    expect(await store.listCached()).toEqual([]);
  });
});

describe('holder: a withdrawal that lands while the file is still being taken in', () => {
  /** The real store, with the pull of `slow` held until released (bytes already here: no network). */
  function slowPull(present: string[], slow: string) {
    const { store } = realStore(present);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const cache = store.cache.bind(store);
    (store as unknown as { cache: typeof store.cache }).cache = async (c, ...rest) => {
      if (c === slow) await gate;
      return cache(c, ...rest);
    };
    return { store, release };
  }
  const tick = () => new Promise(r => setTimeout(r, 0));

  it('a streamed file: the delete names only its root; the chunks pulled after it are not kept', async () => {
    const { store, release } = slowPull(['meta', 'c1', 'c2'], 'c1');
    const h = node({ pub: holderPub, keys: holder }, [], { store });
    const taking = h.cacheRequest(cacheReq(['meta', 'c1', 'c2'], alice, alicePub, 1_000));
    await tick(); await tick();
    expect(await store.isCached('meta')).toBe(true);
    await h.del(deleteReq(['meta'], alice, alicePub, 2_000));
    release();
    await taking;
    expect(await store.listCached()).toEqual([]);
    expect(h.receipts.filter(r => r.cid)).toEqual([]);    // a delete re-announces presence: no custody receipt
  });

  it('a small file: content still being pulled when the delete names it is not kept either', async () => {
    const { store, release } = slowPull(['meta', 'content'], 'content');
    const h = node({ pub: holderPub, keys: holder }, [], { store });
    const taking = h.cacheRequest(cacheReq(['meta', 'content'], alice, alicePub, 1_000));
    await tick(); await tick();
    await h.del(deleteReq(['meta', 'content'], alice, alicePub, 2_000));   // content: not held yet
    release();
    await taking;
    expect(await store.listCached()).toEqual([]);
    expect(h.receipts.filter(r => r.cid)).toEqual([]);    // a delete re-announces presence: no custody receipt
  });

  it('a delete naming only a CID the request has not reached yet still withdraws the request', async () => {
    const { store, release } = slowPull(['meta', 'c1', 'c2'], 'c1');
    const h = node({ pub: holderPub, keys: holder }, [], { store });
    const taking = h.cacheRequest(cacheReq(['meta', 'c1', 'c2'], alice, alicePub, 1_000));
    await tick(); await tick();
    await h.del(deleteReq(['c2'], alice, alicePub, 2_000));               // c2: not recorded here yet
    release();
    await taking;
    expect(await store.listCached()).toEqual([]);
    expect(h.receipts.filter(r => r.cid)).toEqual([]);
  });

  it('a push for a request withdrawn since is held for no one, and goes when unclaimed', async () => {
    let fail!: () => void;
    const h = node({ pub: holderPub, keys: holder }, [], { pullGate: new Promise<void>(r => { fail = r; }) });
    const taking = h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    await tick();
    await h.del(deleteReq(['file'], alice, alicePub, 2_000));              // nothing here yet to delete
    await h.push('file');
    expect(h.claims('file')).toBeUndefined();
    fail();
    await taking;
    expect(h.receipts).toEqual([]);
    await h.intake.sweepUnclaimed(Date.now() + UNCLAIMED_TTL_MS);
    expect(h.held.has('file')).toBe(false);
  });

  it('a request NOT withdrawn still completes as before', async () => {
    const { store, release } = slowPull(['meta', 'c1'], 'c1');
    const h = node({ pub: holderPub, keys: holder }, [], { store });
    const taking = h.cacheRequest(cacheReq(['meta', 'c1'], alice, alicePub, 1_000));
    await tick(); await tick();
    await h.del(deleteReq(['other'], alice, alicePub, 2_000));
    await h.del(deleteReq(['meta'], mallory, malloryPub, 2_000));          // not hers: noted for her only
    release();
    await taking;
    expect(await store.listCached()).toEqual(expect.arrayContaining(['meta', 'c1']));
    expect(h.receipts.filter(r => r.cid === 'meta')).toHaveLength(1);
  });
});

describe('holder: pushed bytes nobody claimed are bounded, and go', () => {
  it('a node that is not this device\'s provider refuses a push before anything is written', async () => {
    const h = node({ pub: holderPub, keys: holder });
    expect(await h.intake.admitPush('x', 1)).toBe(true);
    h.providers.get(holderPub)!.deviceId = 'another-device';
    expect(await h.intake.admitPush('x', 1)).toBe(false);
  });

  it('an unclaimed push is deleted once past its time; a claimed one stays', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.push('junk');
    await h.push('file');
    expect(h.held.has('junk')).toBe(true);
    expect(h.intake.unclaimedCount).toBe(2);
    await h.cacheRequest(cacheReq(['file'], alice, alicePub, 1_000));
    expect(h.intake.unclaimedCount).toBe(1);
    await h.intake.sweepUnclaimed(Date.now() + UNCLAIMED_TTL_MS - 60_000);
    expect(h.held.has('junk')).toBe(true);                     // not yet
    await h.intake.sweepUnclaimed(Date.now() + UNCLAIMED_TTL_MS);
    expect(h.held.has('junk')).toBe(false);
    expect(h.held.has('file')).toBe(true);
    expect(h.intake.unclaimedCount).toBe(0);
  });

  it('past the byte budget the oldest unclaimed push makes room; a push past the budget is refused', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.push('old', undefined, MAX_UNCLAIMED_BYTES - 10);
    expect(await h.intake.admitPush('big', MAX_UNCLAIMED_BYTES + 1)).toBe(false);
    expect(await h.intake.admitPush('new', 100)).toBe(true);
    await new Promise(r => setTimeout(r, 0));
    expect(h.held.has('old')).toBe(false);
    expect(h.intake.unclaimedCount).toBe(0);
  });

  it('a push of bytes already here but not held for anyone (a read cache) is refused — they never expire as unclaimed', async () => {
    const { store, files } = realStore(['read']);                       // retrieveWithSource wrote it; no /cached marker
    const h = node({ pub: holderPub, keys: holder }, [], { store });
    if (await h.intake.admitPush('read', 1)) await h.push('read');      // as block-server.ts: received only once admitted
    await h.intake.sweepUnclaimed(Date.now() + UNCLAIMED_TTL_MS);
    expect(files.has('/blocks/read')).toBe(true);
    expect(await store.isCached('read')).toBe(false);
  });

  it('a restarted holder adopts what no request claimed, so it expires too', async () => {
    const persisted = { held: new Set(['orphan', 'owned']), meta: new Map([['owned', { claims: [{ uploaderPub: alicePub, publishedAt: 1 }] }]]), trackedRecords: new Map() };
    const h = node({ pub: holderPub, keys: holder }, [], { persisted });
    (h.sm as unknown as { store: Record<string, unknown> }).store.listCached = async () => [...persisted.held];
    await h.start();
    await vi.waitFor(() => expect(h.intake.unclaimedCount).toBe(1));
    await h.intake.sweepUnclaimed(Date.now() + UNCLAIMED_TTL_MS);
    expect([...persisted.held]).toEqual(['owned']);
  });
});

describe('storage messages go point to point to the parties they name — no topic (D8)', () => {
  const holderAddr = () => `addr-${holderPub.slice(0, 6)}`;

  it('an owner\'s cache request goes to each chosen holder at its address, naming where to reply', async () => {
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }]);
    o.held.add('file');
    const res = await o.sm.distributeContent('file', alicePub, alice);
    expect(res.providers).toEqual([holderPub]);
    expect(o.sent.map(m => [m.to, m.kind])).toEqual([[holderAddr(), 'cache']]);
    expect(o.cacheRequests[0]).toMatchObject({ cid: 'file', targetProviders: [holderPub], replyAddr: 'smoke-self' });
  });

  it('a holder\'s custody receipt goes to the address the request named, and nowhere else', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.sm.onStorageMessage('cache', cacheReq(['file'], alice, alicePub, 1_000, [holderPub], NET, { replyAddr: 'owner-now' }));
    expect(h.held.has('file')).toBe(true);
    expect(h.sent.map(m => [m.to, m.kind])).toEqual([['owner-now', 'receipt']]);
    expect(h.receipts[0]).toMatchObject({ cid: 'file', providerPub: holderPub, success: true });
  });

  it('with no reply address, the receipt goes to the uploader\'s address (an older request)', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.sm.onStorageMessage('cache', cacheReq(['file'], alice, alicePub, 1_000));
    expect(h.sent.map(m => [m.to, m.kind])).toEqual([['smoke-owner', 'receipt']]);
  });

  it('a delete goes to the file\'s holders, read before the owner forgets them', async () => {
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }]);
    o.held.add('file');
    await o.sm.distributeContent('file', alicePub, alice);
    o.sent.length = 0;
    o.sm.publishDelete(['file'], alicePub, alice);
    expect(o.tracked.has('file')).toBe(false);
    expect(o.sent.map(m => [m.to, m.kind])).toEqual([[holderAddr(), 'delete']]);
  });

  it('a replace goes to the old file\'s holders', async () => {
    const o = node({ pub: alicePub, keys: alice }, [{ pub: holderPub, deviceId: 'dev-holder' }]);
    o.held.add('old');
    await o.sm.distributeContent('old', alicePub, alice);
    o.sent.length = 0;
    o.held.add('new');
    await o.sm.replaceContent('old', 'new', alicePub, alice);
    const replace = o.sent.find(m => m.kind === 'replace');
    expect(replace?.to).toBe(holderAddr());
    expect(replace?.msg).toMatchObject({ oldCid: 'old', newCid: 'new', replyAddr: 'smoke-self' });
  });

  it('a delete or replace delivered to a holder is applied — the same handler and rules the topic fed', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.sm.onStorageMessage('cache', cacheReq(['file'], alice, alicePub, 1_000));
    await h.sm.onStorageMessage('delete', deleteReq(['file'], alice, alicePub, 2_000));
    expect(h.held.has('file')).toBe(false);
    await h.sm.onStorageMessage('cache', cacheReq(['a'], alice, alicePub, 3_000));
    await h.sm.onStorageMessage('replace', replaceReq(['a'], ['b'], alice, alicePub, 4_000));
    expect(h.held.has('a')).toBe(false);
    expect(h.held.has('b')).toBe(true);
  });

  it('a malformed message or an unknown kind moves nothing', async () => {
    const h = node({ pub: holderPub, keys: holder });
    await h.sm.onStorageMessage('cache', { cid: 'file' });                    // no signature, no owner
    await h.sm.onStorageMessage('nominate-me', cacheReq(['file'], alice, alicePub, 1_000));
    await h.sm.onStorageMessage('receipt', 'not an object');
    expect(h.held.has('file')).toBe(false);
    expect(h.sent).toEqual([]);
  });

  it('a fresh owner that heard no gossip asks the relays for a provider\'s address, then can store with it', async () => {
    const noAddr = { pub: holderPub, deviceId: 'dev-holder', smokeAddr: undefined } as { pub: string; deviceId: string };
    const o = node({ pub: alicePub, keys: alice }, [noAddr]);
    o.held.add('file');
    // Unreachable: chosen, it could not be sent its request — so not chosen.
    expect((await o.sm.distributeContent('file', alicePub, alice)).providers).toEqual([]);
    expect(o.sent).toEqual([]);
    const beacon = { pub: holderPub, smokeAddr: 'holder-from-relay', ts: Date.now() };
    const env: SignedPresence = { beacon, signature: signStorageMsg(presencePayload(beacon), holder) };
    o.sm.setPresenceTransport({ post: async () => {}, fetch: async (pubs) => (pubs.includes(holderPub) ? [env] : []) });
    expect(await o.sm.refreshPresence()).toBe(1);
    o.held.add('file2');
    expect((await o.sm.distributeContent('file2', alicePub, alice)).providers).toEqual([holderPub]);
    expect(o.sent.map(m => [m.to, m.kind])).toEqual([['holder-from-relay', 'cache']]);
  });

  it('an owner whose provider came up after its last ask asks again on its own retry loop — at most once a minute', async () => {
    const noAddr = { pub: holderPub, deviceId: 'dev-holder', smokeAddr: undefined } as { pub: string; deviceId: string };
    const o = node({ pub: alicePub, keys: alice }, [noAddr]);
    const served: SignedPresence[] = [];
    const fetch = vi.fn(async () => [...served]);
    o.sm.setPresenceTransport({ post: async () => {}, fetch });
    o.held.add('file');
    expect((await o.sm.distributeContent('file', alicePub, alice)).providers).toEqual([]);   // asked: nothing yet
    expect(fetch).toHaveBeenCalledTimes(1);
    const beacon = { pub: holderPub, smokeAddr: 'holder-came-up', ts: Date.now() };
    served.push({ beacon, signature: signStorageMsg(presencePayload(beacon), holder) });
    await o.retryPending();
    expect(fetch).toHaveBeenCalledTimes(1);            // throttled
    expect(o.sent).toEqual([]);
    (o.sm as unknown as { lastPresenceAsk: number }).lastPresenceAsk -= PRESENCE_ASK_MIN_MS;
    await o.retryPending();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(o.sent.map(m => [m.to, m.kind])).toEqual([['holder-came-up', 'cache']]);
  });
});
