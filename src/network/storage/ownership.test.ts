import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { signStorageMsg, verifyReceipt } from '../storage-signing';
import {
  servesFromThisDevice, provableOwnersOf, ownershipOf, applyDelete, pickReplaceHolder,
} from './ownership';
import { handleDeleteRequest, handleReplaceRequest, type WithdrawalDeps } from './delete-replace';
import { replacePayload } from './payloads';
import { WithdrawalClock } from './withdrawal-clock';
import type { DeleteRequest, ReplaceRequest, StorageReceipt } from './types';

/**
 * Delete and replace are the two paths by which a gossip message makes a node
 * destroy bytes. A valid signature proves only who is ASKING (SCREENING.md §15),
 * so each test here is an attempt by someone other than the provable owner.
 */

afterEach(() => vi.restoreAllMocks());

describe('servesFromThisDevice — fails closed', () => {
  it('is true only when both ids are present and equal', () => {
    expect(servesFromThisDevice({ deviceId: 'dev-a' }, 'dev-a')).toBe(true);
    expect(servesFromThisDevice({ deviceId: 'dev-a' }, 'dev-b')).toBe(false);
  });

  it('a provider with no deviceId is not this device', () => {
    expect(servesFromThisDevice({ deviceId: '' }, 'dev-a')).toBe(false);
    expect(servesFromThisDevice({}, 'dev-a')).toBe(false);
  });

  it('an unreadable local id (localStorage blocked → "") matches nothing, not the empty provider id', () => {
    expect(servesFromThisDevice({ deviceId: '' }, '')).toBe(false);
    expect(servesFromThisDevice({ deviceId: 'dev-a' }, '')).toBe(false);
  });

  it('an unknown provider is not served from here', () => {
    expect(servesFromThisDevice(undefined, 'dev-a')).toBe(false);
  });
});

describe('provableOwnersOf', () => {
  const set = (...owners: Array<[string, number]>) => ({ claims: owners.map(([uploaderPub, publishedAt]) => ({ uploaderPub, publishedAt })) });

  it('prefers the owner of a tracked CID over the claimant set', async () => {
    const claims = vi.fn(async () => set(['mallory', 1]));
    expect(await provableOwnersOf('c', () => ({ ownerPub: 'alice', publishedAt: 5 }), claims))
      .toEqual([{ owner: 'alice', publishedAt: 5 }]);
    expect(claims).not.toHaveBeenCalled();
  });

  it('falls back to every claimant recorded at cache time, each with the publish time kept beside it (D18)', async () => {
    expect(await provableOwnersOf('c', () => undefined, async () => set(['bob', 3], ['alice', 7])))
      .toEqual([{ owner: 'bob', publishedAt: 3 }, { owner: 'alice', publishedAt: 7 }]);
  });

  it('is empty when nothing proves an owner — no record, a pinned set with no claim left, or a failing read', async () => {
    expect(await provableOwnersOf('c', () => undefined, async () => null)).toEqual([]);
    expect(await provableOwnersOf('c', () => undefined, async () => ({ claims: [], pinned: true }))).toEqual([]);
    expect(await provableOwnersOf('c', () => undefined, async () => { throw new Error('idb'); })).toEqual([]);
  });
});

describe('ownershipOf', () => {
  it('allows only a proven owner, and hands back that owner\'s own record', () => {
    const owners = [{ owner: 'bob', publishedAt: 1 }, { owner: 'alice', publishedAt: 2 }];
    expect(ownershipOf(owners, 'alice', 'unknown')).toEqual({ record: { owner: 'alice', publishedAt: 2 } });
    expect(ownershipOf(owners, 'mallory', 'unknown')).toEqual({ refusal: 'not a claimant of this copy here' });
    expect(ownershipOf([], 'mallory', 'unknown')).toEqual({ refusal: 'unknown' });
  });
});

describe('applyDelete', () => {
  const owners: Record<string, string | undefined> = { meta: 'alice', content: 'alice', foreign: 'bob' };
  const run = async (cids: string[], by: string) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deleted: string[] = [];
    const res = await applyDelete(cids, by, {
      ownersOf: async cid => (owners[cid] ? [{ owner: owners[cid]! }] : []),
      deleteHeld: async cid => { deleted.push(cid); },
    });
    return { ...res, deletedCids: deleted };
  };

  it('the proven owner deletes everything and owns the primary', async () => {
    const r = await run(['meta', 'content'], 'alice');
    expect(r.deletedCids).toEqual(['meta', 'content']);
    expect(r).toMatchObject({ deleted: 2, primaryOwned: true });
  });

  it('a stranger with a valid signature deletes nothing', async () => {
    const r = await run(['meta', 'content'], 'mallory');
    expect(r.deletedCids).toEqual([]);
    expect(r).toMatchObject({ deleted: 0, primaryOwned: false });
  });

  it('an unknown owner is left alone, with the reason logged', async () => {
    const r = await run(['nobody-knows'], 'alice');
    expect(r.deletedCids).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('owner unknown here — left for the archive withdrawal sweep'));
  });

  it('owning a LATER cid does not grant the primary — bookkeeping stays gated', async () => {
    // Bob owns `foreign`; listing Alice's primary first must not let Bob's
    // request stop Alice's node tracking her file.
    const r = await run(['meta', 'foreign'], 'bob');
    expect(r.deletedCids).toEqual(['foreign']);
    expect(r).toMatchObject({ deleted: 1, primaryOwned: false });
  });

  it('with two claimants, one\'s delete releases only its claim: the bytes stay, its cascade is still gated per member (D18)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const claims: Record<string, string[]> = { root: ['mallory', 'alice'], chunk: ['mallory'], other: ['alice'] };
    const deleted: string[] = [];
    const r = await applyDelete(['root'], 'mallory', {
      ownersOf: async cid => (claims[cid] ?? []).map(owner => ({ owner })),
      release: async (cid, owner) => {
        claims[cid] = claims[cid]!.filter(o => o !== owner);
        return claims[cid]!.length === 0;
      },
      deleteHeld: async cid => { deleted.push(cid); },
      cascadeOf: async cid => (cid === 'root' ? ['chunk', 'other'] : []),
    });
    expect(deleted).toEqual(['chunk']);                  // Alice's root and her `other` stay
    expect(claims).toEqual({ root: ['alice'], chunk: [], other: ['alice'] });
    expect(r).toMatchObject({ releasedCids: ['root', 'chunk'], deletedCids: ['chunk'], primaryOwned: true });
  });
});

describe('pickReplaceHolder', () => {
  const providers: Record<string, { deviceId?: string; capacityGB: number }> = {
    noDevice: { capacityGB: 10 },
    elsewhere: { deviceId: 'other', capacityGB: 10 },
    deregistered: { deviceId: 'here', capacityGB: 0 },
    here: { deviceId: 'here', capacityGB: 10 },
  };
  const servesHere = (pub: string) => servesFromThisDevice(providers[pub], 'here');
  const cap = (pub: string) => providers[pub]?.capacityGB;

  it('skips a provider with no deviceId, one on another device, and one without capacity', () => {
    expect(pickReplaceHolder(['noDevice', 'elsewhere', 'deregistered'], servesHere, cap)).toBeUndefined();
  });

  it('picks the account registered on this device with capacity', () => {
    expect(pickReplaceHolder(['noDevice', 'here'], servesHere, cap)).toBe('here');
  });
});

describe('delete/replace handlers', () => {
  let alice: KeyPair, mallory: KeyPair, holder: KeyPair;
  let alicePub: string, malloryPub: string, holderPub: string;

  beforeAll(async () => {
    [alice, mallory, holder] = await Promise.all([appKeyPair(), appKeyPair(), appKeyPair()]);
    alicePub = engineAccountId(alice.priv);
    malloryPub = engineAccountId(mallory.priv);
    holderPub = engineAccountId(holder.priv);
  });

  /** A holder node: holds `old-meta`/`old-content` uploaded by Alice. */
  function holderNode(opts: { deviceId?: string; trackedOwner?: string } = {}) {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const deleted: string[] = [];
    const cached: string[] = [];
    const forgotten: string[] = [];
    const published: StorageReceipt[] = [];
    const uploader: Record<string, string> = { 'old-meta': alicePub, 'old-content': alicePub };
    const provider = { deviceId: opts.deviceId, capacityGB: 10 };
    const deps: WithdrawalDeps = {
      ledger: { storageProviders: new Map([[holderPub, provider]]), network: 'testnet' } as unknown as WithdrawalDeps['ledger'],
      net: { running: true } as unknown as WithdrawalDeps['net'],
      sendReceipt: (_to: string | undefined, r: StorageReceipt) => { published.push(r); },
      store: {
        isStarted: () => true,
        deleteHeld: async (cid: string) => { deleted.push(cid); },
        cascadeOf: async () => [],
        isCached: async (cid: string) => cid in uploader,
        cache: async (cid: string, _t: number, _addr?: string, owner?: { uploaderPub: string }) => {
          cached.push(cid);
          if (owner && !(cid in uploader)) uploader[cid] = owner.uploaderPub;   // one claimant per CID in this fake
        },
        getClaims: async (cid: string) => (uploader[cid] ? { claims: [{ uploaderPub: uploader[cid], publishedAt: 0 }] } : null),
        saveCacheGroup: async () => {}, taking: async () => {}, tookIn: async () => {},
        storageUsedBytes: async () => 0,
        getSmokeHostname: async () => 'smoke://holder',
      } as unknown as WithdrawalDeps['store'],
      localKeys: new Map([[holderPub, holder]]),
      ownersOf: cid => provableOwnersOf(cid, () => (opts.trackedOwner ? { ownerPub: opts.trackedOwner } : undefined),
        async c => (uploader[c] ? { claims: [{ uploaderPub: uploader[c], publishedAt: 0 }] } : null)),
      releaseClaim: async () => true,                     // one claimant per CID here: the bytes go with it
      servesFromThisDevice: pub => servesFromThisDevice(pub === holderPub ? provider : undefined, 'this-device'),
      trackedOwnerOf: () => opts.trackedOwner,
      forgetOwned: cid => { forgotten.push(cid); },
      isOwnUpload: () => false,
      clock: new WithdrawalClock(),
      takingIn: () => undefined,
      broadcastStorageStats: async () => {},
      broadcastLocalProviders: async () => {},
      emit: () => {},
    };
    return { deps, deleted, cached, forgotten, published };
  }

  const deleteReq = (cids: string[], ownerPub: string, signer: KeyPair): DeleteRequest => {
    const timestamp = 1;
    return { cids, ownerPub, timestamp, signature: signStorageMsg(`delete-v2:testnet:${cids.join(',')}:${ownerPub}:${timestamp}`, signer) };
  };
  const replaceReq = (ownerPub: string, signer: KeyPair): ReplaceRequest => {
    const timestamp = Date.now();
    return {
      oldCid: 'old-meta', oldAdditionalCids: ['old-content'], newCid: 'new-meta', newAdditionalCids: ['new-content'],
      ownerPub, timestamp, uploaderSmokeAddr: 'smoke://alice',
      signature: signStorageMsg(replacePayload('testnet', ['old-meta', 'old-content'], ['new-meta', 'new-content'], ownerPub, timestamp), signer),
    };
  };

  it('a delete naming Alice but signed by Mallory is rejected before anything is read', async () => {
    const n = holderNode();
    await handleDeleteRequest({ ...deleteReq(['old-meta'], alicePub, mallory) }, n.deps);
    expect(n.deleted).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith('[StorageManager] Rejected delete request - invalid signature');
  });

  it('Mallory signing her own valid delete for Alice\'s file deletes nothing and forgets nothing', async () => {
    const n = holderNode({ trackedOwner: alicePub });
    await handleDeleteRequest(deleteReq(['old-meta', 'old-content'], malloryPub, mallory), n.deps);
    expect(n.deleted).toEqual([]);
    expect(n.forgotten).toEqual([]);
  });

  it('Alice\'s own delete removes the bytes and the primary\'s bookkeeping', async () => {
    const n = holderNode({ trackedOwner: alicePub });
    await handleDeleteRequest(deleteReq(['old-meta', 'old-content'], alicePub, alice), n.deps);
    expect(n.deleted).toEqual(['old-meta', 'old-content']);
    expect(n.forgotten).toEqual(['old-meta']);
  });

  it('a completed delete raises storage:deleted with the CIDs removed; a refused one raises nothing', async () => {
    const n = holderNode({ trackedOwner: alicePub });
    const emitted: unknown[][] = [];
    n.deps.emit = (...args: unknown[]) => { emitted.push(args); };
    await handleDeleteRequest(deleteReq(['old-meta', 'old-content'], malloryPub, mallory), n.deps);
    expect(emitted.filter(e => e[0] === 'storage:deleted')).toEqual([]);
    await handleDeleteRequest(deleteReq(['old-meta', 'old-content'], alicePub, alice), n.deps);
    expect(emitted.filter(e => e[0] === 'storage:deleted'))
      .toEqual([['storage:deleted', { ownerPub: alicePub, cids: ['old-meta', 'old-content'] }]]);
  });

  it('a replace by a stranger deletes nothing', async () => {
    const n = holderNode({ deviceId: 'this-device' });
    await handleReplaceRequest(replaceReq(malloryPub, mallory), n.deps);
    expect(n.deleted).toEqual([]);
    expect(n.cached).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Rejected replace of old-meta: not a claimant of this copy here'));
  });

  it('a holder with NO deviceId drops the old bytes but does not claim custody of the new', async () => {
    const n = holderNode({ deviceId: undefined });
    await handleReplaceRequest(replaceReq(alicePub, alice), n.deps);
    expect(n.deleted).toEqual(['old-meta', 'old-content']);
    expect(n.cached).toEqual([]);
    expect(n.published).toEqual([]);
  });

  it('a holder on this device re-caches the new content and publishes a self-receipt that verifies', async () => {
    const n = holderNode({ deviceId: 'this-device' });
    await handleReplaceRequest(replaceReq(alicePub, alice), n.deps);
    expect(n.deleted).toEqual(['old-meta', 'old-content']);
    expect(n.cached).toEqual(['new-meta', 'new-content']);
    expect(n.published).toHaveLength(1);
    expect(n.published[0]).toMatchObject({ cid: 'new-meta', providerPub: holderPub, requesterPub: holderPub });
    expect(verifyReceipt(n.published[0])).toBe(true);
    // Not tracked here, so no bookkeeping to drop.
    expect(n.forgotten).toEqual([]);
  });

  it('the owner\'s own node drops its tracking of the old CID on replace', async () => {
    const n = holderNode({ trackedOwner: alicePub });
    await handleReplaceRequest(replaceReq(alicePub, alice), n.deps);
    expect(n.forgotten).toEqual(['old-meta']);
  });
});
