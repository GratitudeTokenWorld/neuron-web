/**
 * Holder side of withdrawal: delete and replace requests, delivered to this
 * holder by the owner (DECISIONS.md D8) — or a withdrawal learned from the
 * archives' tombstones when it was not listening. A valid
 * signature only proves who is ASKING; what they may touch is decided by
 * `provableOwnersOf` (ownership.ts), which fails closed — CID by CID — and a
 * valid signature never expires, so each withdrawal must also be newer than
 * the owner's own records this node acted on (withdrawal-clock.ts). A
 * withdrawal removes only its signer's claim; the bytes go with the last one
 * (claims.ts, DECISIONS.md D18).
 */

import type { KeyPair } from '../../core/crypto';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { Libp2pNetwork } from '../libp2p-network';
import type { SmokeStore } from '../smoke-store';
import { verifyStorageMsg } from '../storage-signing';
import { applyDelete, ownershipOf, pickReplaceHolder, type OwnerRecord } from './ownership';
import { attestedClaimant } from './claims';
import { confirmCustody, type SendReceipt } from './cache-intake';
import { cacheRequestExpired, deletePayload, replacePayload, requestCids, MAX_REQUEST_CIDS } from './payloads';
import { staleCacheRequest, staleWithdrawal, type WithdrawalClock } from './withdrawal-clock';
import type { DeleteRequest, ReplaceRequest } from './types';

export interface WithdrawalDeps {
  ledger: Pick<EngineLedger, 'storageProviders' | 'identityPolicy' | 'network'>;
  net: Pick<Libp2pNetwork, 'running'>;
  sendReceipt: SendReceipt;
  store: Pick<SmokeStore, 'isStarted' | 'deleteHeld' | 'cascadeOf' | 'isCached' | 'cache' | 'getSmokeHostname'
    | 'getClaims' | 'saveCacheGroup' | 'storageUsedBytes' | 'taking' | 'tookIn'>;
  localKeys: Map<string, KeyPair>;
  /** The provable owners, each with the publish time persisted beside it (ownership.ts). */
  ownersOf: (cid: string) => Promise<readonly OwnerRecord[]>;
  /** Remove `owner`'s claim on `cid`; true when the bytes go with it (SmokeStore.releaseClaim; own uploads: always). */
  releaseClaim: (cid: string, owner: string) => Promise<boolean>;
  servesFromThisDevice: (pub: string) => boolean;
  /** Owner of a CID this node tracks, if it tracks it. */
  trackedOwnerOf: (cid: string) => string | undefined;
  /** Stop tracking a CID `owner` withdrew at `at`, and drop its file record if that is an account of this device. */
  forgetOwned: (cid: string, owner: string, at: number) => void;
  /**
   * Is this CID part of a file this node uploaded and tracks? Never taken in
   * for another key — as at intake (cache-intake.ts → IntakeDeps.isOwnUpload).
   */
  isOwnUpload: (cid: string) => boolean;
  /** As IntakeDeps.refuses; and what came of a file while it was refused goes (RefusedFiles.dropAll). */
  refuses?: (cid: string) => boolean;
  dropRefused?: () => Promise<void>;
  /** The owner-signed records this node acted on — shared with the cache-request intake. */
  clock: Pick<WithdrawalClock, 'newest' | 'note' | 'newestWithdrawal'>;
  /** The publish time of `owner`'s request still taking `cid` in, if any (CacheIntake.takingInFor). */
  takingIn: (cid: string, owner: string) => number | undefined;
  broadcastStorageStats: (pub: string, keys: KeyPair) => Promise<void>;
  broadcastLocalProviders: () => Promise<void>;
  emit: (event: string, ...args: unknown[]) => void;
}

/**
 * The CIDs a valid withdrawal must be remembered for: those it released, and
 * any it names that this node acted on a publish of for that owner signed
 * before it, or that a request of that owner's signed before it is still taking
 * in (cache-intake.ts re-checks the clock after each CID, and drops what that
 * request recorded). Only CIDs already known for that owner: a stranger's
 * delete cannot grow the clock.
 */
function withdrawnHere(named: readonly string[], released: readonly string[], owner: string, ts: number,
  deps: Pick<WithdrawalDeps, 'clock' | 'takingIn'>): string[] {
  const out = new Set(released);
  for (const c of named) {
    const known = [deps.clock.newest(c, owner), deps.takingIn(c, owner)].filter((t): t is number => t !== undefined);
    if (known.length > 0 && Math.max(...known) < ts) out.add(c);
  }
  return [...out];
}

export async function handleDeleteRequest(req: DeleteRequest, deps: WithdrawalDeps): Promise<void> {
  if (!Array.isArray(req.cids) || req.cids.length > MAX_REQUEST_CIDS) return;
  if (!req.cids.every(c => typeof c === 'string' && c)) return;
  if (!req.ownerPub || !req.signature) return;

  const payload = deletePayload(deps.ledger.network, req.cids, req.ownerPub, req.timestamp);
  if (!verifyStorageMsg(req.signature, payload, req.ownerPub)) {
    console.warn('[StorageManager] Rejected delete request - invalid signature');
    return;
  }

  if (!deps.store.isStarted()) return;
  const { deleted: deletedCids } = await applyWithdrawal(req.cids, req.ownerPub, req.timestamp, deps);
  if (deletedCids.length > 0) {
    deps.emit('storage:deleted', { ownerPub: req.ownerPub, cids: deletedCids });
    deps.broadcastLocalProviders().catch(() => {});
  }
}

/**
 * Carry out `ownerPub`'s withdrawal of `cids`, signed at `timestamp` and already
 * verified — a gossip delete, or an archive tombstone (node/withdrawal-sweep.ts).
 * Returns the CIDs whose claim by `ownerPub` it removed, and of those the CIDs
 * whose bytes went with it (no claimant left).
 */
export async function applyWithdrawal(
  cids: readonly string[], ownerPub: string, timestamp: number,
  deps: Pick<WithdrawalDeps, 'store' | 'ownersOf' | 'releaseClaim' | 'clock' | 'takingIn' | 'forgetOwned'>,
): Promise<{ released: string[]; deleted: string[] }> {
  const { deletedCids, releasedCids, primaryOwned } = await applyDelete(cids, ownerPub, {
    ownersOf: deps.ownersOf,
    release: deps.releaseClaim,
    deleteHeld: cid => deps.store.deleteHeld(cid),
    cascadeOf: cid => deps.store.cascadeOf(cid, ownerPub),
    staleReason: (cid, record) => staleWithdrawal(deps.clock, cid, ownerPub, timestamp, record),
  });
  // Remembered, so this withdrawal cannot act twice, and a replayed older cache
  // request cannot bring the content back (cache-intake.ts).
  deps.clock.note(withdrawnHere(cids, releasedCids, ownerPub, timestamp, deps), ownerPub, timestamp, 'withdrawal');
  // Bookkeeping is gated on the same proof as the bytes — else a stranger's
  // delete stops the owner's own node tracking and repairing the file.
  if (primaryOwned) deps.forgetOwned(cids[0], ownerPub, timestamp);
  return { released: releasedCids, deleted: deletedCids };
}

export async function handleReplaceRequest(req: ReplaceRequest, deps: WithdrawalDeps): Promise<void> {
  const { store, localKeys } = deps;
  const oldCids = requestCids(req.oldCid, req.oldAdditionalCids);
  const newCids = requestCids(req.newCid, req.newAdditionalCids);
  if (!oldCids || !newCids || !req.ownerPub || !req.signature) return;

  const payload = replacePayload(deps.ledger.network, oldCids, newCids, req.ownerPub, req.timestamp);
  if (!verifyStorageMsg(req.signature, payload, req.ownerPub)) {
    console.warn('[StorageManager] Rejected replace request - invalid signature');
    return;
  }
  if (cacheRequestExpired(req.timestamp, Date.now())) {   // it brings a file in, like a cache request
    console.warn(`[StorageManager] Rejected replace of ${req.oldCid.slice(0, 16)}…: signed too long ago — a replay`);
    return;
  }

  if (!store.isStarted()) return;

  // ⚠ Same ownership proof and replay guard as delete — replace deletes too. A
  // stale replace is dropped whole: replayed, it would re-take-in the new version.
  const own = ownershipOf(await deps.ownersOf(req.oldCid), req.ownerPub, 'owner unknown here');
  const refusal = own.refusal ?? staleWithdrawal(deps.clock, req.oldCid, req.ownerPub, req.timestamp, own.record);
  if (refusal) {
    console.warn(`[StorageManager] Rejected replace of ${req.oldCid.slice(0, 16)}: ` + refusal);
    return;
  }

  // Were we a holder of the old content? Fails closed like every other path
  // (servesFromThisDevice): a provider with no deviceId is not this device.
  const myProviderPub = pickReplaceHolder(localKeys.keys(), deps.servesFromThisDevice,
    pub => deps.ledger.storageProviders.get(pub)?.capacityGB);

  const wasProvider = !!myProviderPub && await store.isCached(req.oldCid);
  // The new content is a publish by this request, so a replayed replace must
  // not re-take what its owner has withdrawn since — as for a replayed cache
  // request (cache-intake.ts). Judged before the old CIDs' withdrawal is noted:
  // a CID in both lists (same bytes, new meta) is not withdrawn by this request.
  const staleNew = staleCacheRequest(deps.clock, newCids, req.ownerPub, req.timestamp);

  // A CID in both lists (same bytes, new meta) is published by this request, not withdrawn.
  const republished = new Set(newCids);
  // Every old CID is gated like a delete — owning the primary proves nothing
  // about the others listed beside it.
  const { releasedCids } = await applyDelete(oldCids, req.ownerPub, {
    ownersOf: deps.ownersOf,
    release: deps.releaseClaim,
    deleteHeld: cid => store.deleteHeld(cid),
    cascadeOf: cid => store.cascadeOf(cid, req.ownerPub),
    staleReason: (cid, rec) => staleWithdrawal(deps.clock, cid, req.ownerPub, req.timestamp, rec),
    keep: cid => republished.has(cid),
  });
  deps.clock.note(withdrawnHere(oldCids.filter(c => !republished.has(c)), releasedCids, req.ownerPub, req.timestamp, deps),
    req.ownerPub, req.timestamp, 'withdrawal');

  // A replace's new content is a cache request in all but name: naming this
  // node's own upload as it would record the signer as owner of the uploader's
  // own (maybe only) copy, and the signer's tombstone would then delete it.
  const ownUploads = newCids.filter(c => deps.isOwnUpload(c));
  const refused = (): boolean => newCids.some(c => deps.refuses?.(c));
  if (refused()) {
    console.log(`[StorageManager] Replace of ${req.oldCid.slice(0, 16)}…: its new content is refused on this device`);
  } else if (wasProvider && myProviderPub && staleNew) {
    console.warn(`[StorageManager] Replace of ${req.oldCid.slice(0, 16)}…: not taking in its new content — ${staleNew}`);
  } else if (wasProvider && myProviderPub && ownUploads.length > 0) {
    console.warn(`[StorageManager] Replace of ${req.oldCid.slice(0, 16)}…: not taking in its new content for `
      + `${req.ownerPub.slice(0, 12)}… — ${ownUploads.length} CID(s) are this node's own upload. No receipt`);
  } else if (wasProvider && myProviderPub) {
    // Former holders cache the new content, published at the replace's own timestamp.
    deps.clock.note(newCids, req.ownerPub, req.timestamp, 'publish');
    const owner = {
      uploaderPub: req.ownerPub, publishedAt: req.timestamp,
      attested: attestedClaimant(req.ownerOpen, req.ownerPub, deps.ledger.identityPolicy),
    };
    let whole = false, noted: string[] = [];
    try {
      noted = await store.taking(req.newCid, req.ownerPub, newCids);
      for (const cid of newCids) {
        await store.cache(cid, 600_000, req.uploaderSmokeAddr as string | undefined, cid === req.newCid ? { ...owner, file: true } : owner);
        if (refused()) throw new Error('refused on this device');
      }
      const keys = localKeys.get(myProviderPub);
      const replyTo = typeof req.replyAddr === 'string' ? req.replyAddr : req.uploaderSmokeAddr as string | undefined;
      const why = await confirmCustody(deps, newCids, req.ownerPub, { pub: myProviderPub, keys }, 0, replyTo);
      whole = !why;
      if (why) {
        console.warn(`[StorageManager] Replaced ${req.oldCid.slice(0, 16)}…, but no receipt for ${req.newCid.slice(0, 16)}…: ${why}`);
      } else {
        console.log(`[StorageManager] Provider replaced: ${req.oldCid.slice(0, 16)}… → ${req.newCid.slice(0, 16)}…`);
        deps.emit('storage:replaced', { pub: myProviderPub, oldCid: req.oldCid, newCid: req.newCid });
      }
      if (keys) deps.broadcastStorageStats(myProviderPub, keys).catch(() => {});
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[StorageManager] Failed to cache replacement ${req.newCid.slice(0, 16)}…: ${msg}`);
    } finally {
      await store.tookIn(req.newCid, req.ownerPub, newCids, whole, deps.isOwnUpload, noted).catch(err => console.warn(`[StorageManager] ${req.newCid.slice(0, 16)}…: what came of it is not filed:`, err));
      if (refused()) await deps.dropRefused?.();
    }
  }

  // If we own it, drop the old tracking and file-index entries.
  if (deps.trackedOwnerOf(req.oldCid) === req.ownerPub) deps.forgetOwned(req.oldCid, req.ownerPub, req.timestamp);
}
