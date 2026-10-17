/**
 * Holder side of withdrawal: delete and replace requests off gossip. A valid
 * signature only proves who is ASKING; what they may touch is decided by
 * `provableOwnerOf` (ownership.ts), which fails closed.
 */

import type { KeyPair } from '../../core/crypto';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { Libp2pNetwork } from '../libp2p-network';
import type { SmokeStore } from '../smoke-store';
import { verifyStorageMsg } from '../storage-signing';
import { applyDelete, ownershipRefusal, pickReplaceHolder } from './ownership';
import { signReceipt } from './receipts';
import { deletePayload, replacePayload } from './payloads';
import type { DeleteRequest, ReplaceRequest } from './types';

export interface WithdrawalDeps {
  ledger: Pick<EngineLedger, 'storageProviders'>;
  net: Pick<Libp2pNetwork, 'running' | 'publishStorageReceipt'>;
  store: Pick<SmokeStore, 'isStarted' | 'deleteBlock' | 'isCached' | 'cache' | 'getSmokeHostname'>;
  localKeys: Map<string, KeyPair>;
  ownerOf: (cid: string) => Promise<string | undefined>;
  servesFromThisDevice: (pub: string) => boolean;
  /** Owner of a CID this node tracks, if it tracks it. */
  trackedOwnerOf: (cid: string) => string | undefined;
  /** Stop tracking an own CID and drop its file record. */
  forgetOwned: (cid: string) => void;
  broadcastStorageStats: (pub: string, keys: KeyPair) => Promise<void>;
  broadcastLocalProviders: () => Promise<void>;
  emit: (event: string, ...args: unknown[]) => void;
}

export async function handleDeleteRequest(req: DeleteRequest, deps: WithdrawalDeps): Promise<void> {
  if (!Array.isArray(req.cids) || !req.ownerPub || !req.signature) return;

  const payload = deletePayload(req.cids, req.ownerPub, req.timestamp);
  if (!verifyStorageMsg(req.signature, payload, req.ownerPub)) {
    console.warn('[StorageManager] Rejected delete request - invalid signature');
    return;
  }

  if (!deps.store.isStarted()) return;
  const { deleted, primaryOwned } = await applyDelete(req.cids, req.ownerPub, {
    ownerOf: deps.ownerOf,
    deleteBlock: cid => deps.store.deleteBlock(cid),
  });
  // Bookkeeping is gated on the same proof as the bytes — else a stranger's
  // delete stops the owner's own node tracking and repairing the file.
  if (primaryOwned) deps.forgetOwned(req.cids[0]);
  if (deleted > 0) deps.broadcastLocalProviders().catch(() => {});
}

export async function handleReplaceRequest(req: ReplaceRequest, deps: WithdrawalDeps): Promise<void> {
  const { store, net, localKeys } = deps;
  if (!req.oldCid || !req.newCid || !req.ownerPub || !req.signature) return;

  const payload = replacePayload(req.oldCid, req.newCid, req.ownerPub, req.timestamp);
  if (!verifyStorageMsg(req.signature, payload, req.ownerPub)) {
    console.warn('[StorageManager] Rejected replace request - invalid signature');
    return;
  }

  if (!store.isStarted()) return;

  // ⚠ Same ownership proof as delete (provableOwnerOf) — replace deletes too.
  const owner = await deps.ownerOf(req.oldCid);
  const refusal = ownershipRefusal(owner, req.ownerPub, 'owner unknown here');
  if (refusal) {
    console.warn(`[StorageManager] Rejected replace of ${req.oldCid.slice(0, 16)}: ` + refusal);
    return;
  }

  const oldCids = [req.oldCid, ...(Array.isArray(req.oldAdditionalCids) ? req.oldAdditionalCids : [])];
  const newCids = [req.newCid, ...(Array.isArray(req.newAdditionalCids) ? req.newAdditionalCids : [])];

  // Were we a holder of the old content? Fails closed like every other path
  // (servesFromThisDevice): a provider with no deviceId is not this device.
  const myProviderPub = pickReplaceHolder(localKeys.keys(), deps.servesFromThisDevice,
    pub => deps.ledger.storageProviders.get(pub)?.capacityGB);

  const wasProvider = !!myProviderPub && await store.isCached(req.oldCid);

  for (const cid of oldCids) {
    await store.deleteBlock(cid);
  }

  // Former holders cache the new content.
  if (wasProvider && myProviderPub) {
    try {
      for (const cid of newCids) {
        await store.cache(cid, 600_000, req.uploaderSmokeAddr as string | undefined, req.ownerPub);
      }
      const keys = localKeys.get(myProviderPub);
      if (keys && net.running) {
        const providerSmokeAddr = await store.getSmokeHostname();
        const receipt = signReceipt({
          providerPub: myProviderPub, requesterPub: myProviderPub,
          cid: req.newCid, latencyMs: 0, success: true, timestamp: Date.now(),
        }, keys, { providerSmokeAddr });
        net.publishStorageReceipt(receipt);
      }
      console.log(`[StorageManager] Provider replaced: ${req.oldCid.slice(0, 16)}… → ${req.newCid.slice(0, 16)}…`);
      deps.emit('storage:replaced', { pub: myProviderPub, oldCid: req.oldCid, newCid: req.newCid });
      deps.broadcastStorageStats(myProviderPub, keys!).catch(() => {});
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[StorageManager] Failed to cache replacement ${req.newCid.slice(0, 16)}…: ${msg}`);
    }
  }

  // If we own it, drop the old tracking and file-index entries.
  if (deps.trackedOwnerOf(req.oldCid) === req.ownerPub) deps.forgetOwned(req.oldCid);
}
