import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { signStorageMsg } from '../storage-signing';
import {
  servesFromThisDevice, provableOwnersOf, ownershipOf, applyDelete,
} from './ownership';
import { handleDeleteRequest, type WithdrawalDeps } from './delete-replace';
import { WithdrawalClock } from './withdrawal-clock';
import type { DeleteRequest } from './types';

/**
 * A delete is the one message that makes a node destroy bytes. A valid signature proves only who is ASKING (SCREENING.md §15),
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

describe('the delete handler', () => {
  let alice: KeyPair, mallory: KeyPair;
  let alicePub: string, malloryPub: string;

  beforeAll(async () => {
    [alice, mallory] = await Promise.all([appKeyPair(), appKeyPair()]);
    alicePub = engineAccountId(alice.priv);
    malloryPub = engineAccountId(mallory.priv);
  });

  /** A holder node: holds `old-meta`/`old-content` uploaded by Alice. */
  function holderNode(opts: { trackedOwner?: string } = {}) {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const deleted: string[] = [];
    const forgotten: string[] = [];
    const uploader: Record<string, string> = { 'old-meta': alicePub, 'old-content': alicePub };
    const deps: WithdrawalDeps = {
      ledger: { network: 'testnet' },
      store: {
        isStarted: () => true,
        deleteHeld: async (cid: string) => { deleted.push(cid); },
        cascadeOf: async () => [],
      },
      ownersOf: cid => provableOwnersOf(cid, () => (opts.trackedOwner ? { ownerPub: opts.trackedOwner } : undefined),
        async c => (uploader[c] ? { claims: [{ uploaderPub: uploader[c], publishedAt: 0 }] } : null)),
      releaseClaim: async () => true,                     // one claimant per CID here: the bytes go with it
      forgetOwned: cid => { forgotten.push(cid); },
      clock: new WithdrawalClock(),
      takingIn: () => undefined,
      broadcastLocalProviders: async () => {},
      emit: () => {},
    };
    return { deps, deleted, forgotten };
  }

  const deleteReq = (cids: string[], ownerPub: string, signer: KeyPair): DeleteRequest => {
    const timestamp = 1;
    return { cids, ownerPub, timestamp, signature: signStorageMsg(`delete-v2:testnet:${cids.join(',')}:${ownerPub}:${timestamp}`, signer) };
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
});
