/**
 * The provider side of custody: taking content in, by pull (a cache request)
 * or by push (the uploader POSTs small blocks), and publishing the
 * self-receipt that confirms it. Owns the in-flight dedup set.
 */

import type { KeyPair } from '../../core/crypto';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { Libp2pNetwork } from '../libp2p-network';
import type { SmokeStore } from '../smoke-store';
import { verifyStorageMsg } from '../storage-signing';
import { askedRedundancyTarget, signReceipt } from './receipts';
import { cachePayload } from './payloads';
import type { CacheRequest } from './types';

export interface IntakeDeps {
  ledger: Pick<EngineLedger, 'storageProviders'>;
  net: Pick<Libp2pNetwork, 'running' | 'publishStorageReceipt'>;
  store: SmokeStore;
  localKeys: Map<string, KeyPair>;
  servesFromThisDevice: (pub: string) => boolean;
  localDeviceId: () => string;
  emit: (event: string, ...args: unknown[]) => void;
}

const errStr = (err: unknown): string => {
  if (err instanceof AggregateError) return '[' + (err.errors as unknown[]).map(e => e instanceof Error ? e.message : String(e)).join('; ') + ']';
  return err instanceof Error ? err.message : (typeof err === 'string' ? err : JSON.stringify(err));
};

export class CacheIntake {
  /** Primary CIDs currently being cached — prevents concurrent duplicate downloads. */
  private readonly cachingInProgress = new Set<string>();

  constructor(private readonly deps: IntakeDeps) {}

  /**
   * A pushed block (POST from the uploader): mark cached and publish a receipt
   * at once. The push path exists because outbound WebRTC from a phone behind
   * strict NAT works where the provider's pull fails. Must stay synchronous.
   */
  onBlockPushed(cid: string, uploaderPub: string | undefined): void {
    const { localKeys, store, net, ledger } = this.deps;
    // Fail closed, like every write path: only the registered device may claim custody.
    const myProviderPub = Array.from(localKeys.keys())
      .find(pub => this.deps.servesFromThisDevice(pub));
    if (!myProviderPub) return;
    const keys = localKeys.get(myProviderPub);
    if (!keys || !net.running) return;

    (async () => {
      try {
        await store.markCached(cid, uploaderPub);
        const updatedStoredBytes = await store.storageUsedBytes();
        const provider = ledger.storageProviders.get(myProviderPub);
        if (provider) provider.lastActualStoredBytes = updatedStoredBytes;

        const providerSmokeAddr = await store.getSmokeHostname();
        const receipt = signReceipt({
          providerPub: myProviderPub, requesterPub: myProviderPub,
          cid, latencyMs: 0, success: true, timestamp: Date.now(),
        }, keys, { providerSmokeAddr, actualStoredBytes: updatedStoredBytes });
        net.publishStorageReceipt(receipt);
        console.log(`[StorageManager] Push-received ${cid.slice(0, 16)}… — receipt published`);
        this.deps.emit('storage:cached', { pub: myProviderPub, cid });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[StorageManager] Push-receive handler failed for ${cid.slice(0, 16)}…: ${msg}`);
      }
    })();
  }

  async handleCacheRequest(req: CacheRequest): Promise<void> {
    const { localKeys, store, net, ledger } = this.deps;
    // Ignore once the owner reports a full live set.
    const askedTarget = askedRedundancyTarget(req);
    if (typeof req.confirmedProviderCount === 'number' && req.confirmedProviderCount >= askedTarget) {
      console.log(`[StorageManager] handleCacheRequest: ${req.cid.slice(0, 20)}… already at ${req.confirmedProviderCount}/${askedTarget} live holders — ignoring`);
      return;
    }

    const myProviderPub = Array.from(localKeys.keys()).find(pub => req.targetProviders.includes(pub));
    console.log(`[StorageManager] handleCacheRequest: cid=${req.cid.slice(0, 20)}… targets=${req.targetProviders.length} additionalCids=${req.additionalCids?.length ?? 0} iAmTarget=${!!myProviderPub}`);
    if (!myProviderPub) {
      return;
    }

    // Every rejection below says WHY (SCREENING.md §2).
    const provider = ledger.storageProviders.get(myProviderPub);
    if (!provider || provider.capacityGB === 0) {
      console.warn(`[StorageManager] Ignoring cache request: ${myProviderPub.slice(0, 12)}… is not a registered provider here`);
      return;
    }

    // Only the registered device serves — two writers fork the chain, which freezes it.
    if (!this.deps.servesFromThisDevice(myProviderPub)) {
      console.warn(`[StorageManager] Ignoring cache request: ${myProviderPub.slice(0, 12)}… is registered on `
        + `device ${provider.deviceId?.slice(0, 8) || '(none)'}…, this is ${this.deps.localDeviceId().slice(0, 8)}…. `
        + `Press Serve here to take over custody.`);
      return;
    }

    const payload = cachePayload(req.cid, req.uploaderPub, req.timestamp);
    if (!verifyStorageMsg(req.signature, payload, req.uploaderPub)) {
      console.warn('[StorageManager] Rejected cache request - invalid signature');
      return;
    }

    if (!store.isStarted()) { console.warn('[StorageManager] SmokeStore not started, cannot cache'); return; }

    // Dedup: re-replication often fires before a slow download completes.
    if (this.cachingInProgress.has(req.cid)) {
      console.log(`[StorageManager] handleCacheRequest: ${req.cid.slice(0, 16)}… already caching, skipping duplicate`);
      return;
    }
    this.cachingInProgress.add(req.cid);

    const allCids = [req.cid, ...(Array.isArray(req.additionalCids) ? req.additionalCids : [])];
    // Never fetch from ourselves (our address can be in the fallback list).
    const myProviderSmokeAddr = await store.getSmokeHostname();
    const providedFallbacks = (Array.isArray(req.confirmedProviderSmokeAddrs) ? req.confirmedProviderSmokeAddrs as string[] : [])
      .filter(a => a !== myProviderSmokeAddr && a !== req.uploaderSmokeAddr);
    console.log(`[StorageManager] handleCacheRequest: starting cache of ${allCids.length} CID(s) via smokeAddr=${req.uploaderSmokeAddr ?? '(none)'}${providedFallbacks.length ? ` + ${providedFallbacks.length} fallback(s)` : ''}`);

    try {
      const start = Date.now();
      // Each CID is independent and held ones are skipped, so retries converge.
      // (One failure aborting the loop once kept a 101 MB file at its manifest forever.)
      const failed: string[] = [];
      for (const c of allCids) {
        if (await store.isCached(c).catch(() => false)) continue;   // keep what we already have
        console.log(`[StorageManager] handleCacheRequest: caching ${c.slice(0, 20)}…`);
        try {
          // 10 min per chunk — an 8 MB chunk at relay speeds (~50 KB/s) needs it.
          await store.cache(c, 600_000, req.uploaderSmokeAddr as string | undefined, req.uploaderPub as string | undefined, providedFallbacks);
        } catch (primaryErr) {
          // Last resort: every other known peer — one may hold it without its
          // receipt having reached anyone.
          const broadFallbacks = store.getAllPeerFallbacks().filter(
            p => p !== req.uploaderSmokeAddr && !providedFallbacks.includes(p),
          );
          try {
            if (broadFallbacks.length === 0) throw primaryErr;
            console.log(`[StorageManager] handleCacheRequest: primary failed (${errStr(primaryErr)}), trying ${broadFallbacks.length} broad fallback(s)`);
            await store.cache(c, 180_000, undefined, req.uploaderPub as string | undefined, broadFallbacks);
          } catch (finalErr) {
            failed.push(c);
            console.warn(`[StorageManager] handleCacheRequest: ${c.slice(0, 20)}… FAILED — ${errStr(finalErr)}`);
            continue;                                  // the next chunk may well succeed
          }
        }
        console.log(`[StorageManager] handleCacheRequest: cached ${c.slice(0, 20)}… OK`);
      }

      // Custody is all-or-nothing: no receipt for a partial file, or the owner
      // would count us and stop retrying. The next round fetches only what is missing.
      if (failed.length > 0) {
        console.warn(`[StorageManager] handleCacheRequest: ${req.cid.slice(0, 16)}… incomplete — `
          + `${allCids.length - failed.length}/${allCids.length} held, ${failed.length} still missing. `
          + `No receipt published; will retry.`);
        return;
      }
      const latencyMs = Date.now() - start;
      console.log(`[StorageManager] Cached ${req.cid.slice(0, 16)}... in ${latencyMs}ms`);

      // Sub-CIDs of this root, so deletes and clearCached() cascade.
      if (req.additionalCids?.length) {
        await store.saveCacheGroup(req.cid, req.additionalCids as string[]);
      }

      const updatedStoredBytes = await store.storageUsedBytes();
      if (provider) provider.lastActualStoredBytes = updatedStoredBytes;

      // Self-receipt: confirms custody and carries our address.
      if (net.running) {
        const keys = localKeys.get(myProviderPub);
        if (keys) {
          const providerSmokeAddr = await store.getSmokeHostname();
          const receipt = signReceipt({
            providerPub: myProviderPub,
            requesterPub: myProviderPub,
            cid: req.cid,
            latencyMs,
            success: true,
            timestamp: Date.now(),   // once: the signed payload and the field must agree
          }, keys, { providerSmokeAddr, actualStoredBytes: updatedStoredBytes });
          net.publishStorageReceipt(receipt);
        }
      }

      this.deps.emit('storage:cached', { pub: myProviderPub, cid: req.cid });
    } catch (err) {
      console.warn(`[StorageManager] Failed to cache ${req.cid.slice(0, 16)}...: ${errStr(err)}`);
    } finally {
      this.cachingInProgress.delete(req.cid);
    }
  }
}
