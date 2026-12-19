/**
 * Owner-side spot checks: fetch each own CID from its holders and hash-check
 * it. The results are the evidence everything else runs on — liveness (the
 * lease), co-failure (domains), calibration level 1, the displayed score —
 * because only the owner's own observations count (DECISIONS.md D7). The
 * receipt it publishes is, to everyone else, only a nomination.
 */

import type { KeyPair } from '../../core/crypto';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { Libp2pNetwork } from '../libp2p-network';
import type { SmokeStore } from '../smoke-store';
import { REDUNDANCY_TARGET, type CustodySignals } from '../../engine/content/custody';
import { signReceipt } from './receipts';
import { isOtherDevice } from './selection';
import type { StorageReceipt, TrackedCid } from './types';

export interface SpotCheckDeps {
  ledger: Pick<EngineLedger, 'storageProviders' | 'getStorageProviders' | 'providerLedger'>;
  net: Pick<Libp2pNetwork, 'publishStorageReceipt'>;
  store: Pick<SmokeStore, 'isStarted' | 'fetchBlockFromProvider' | 'verifyBlockIntegrity'>;
  localKeys: Map<string, KeyPair>;
  trackedCids: Map<string, TrackedCid>;
  /** Re-replication backoff per CID; cleared on eviction so repair runs promptly. */
  cidStuckCount: Map<string, number>;
  signals: CustodySignals;
  recordCoFailure: (pub: string, ok: boolean) => void;
  recordProbe: (pub: string, level: number, ok: boolean, latencyMs: number) => void;
  liveHolderCount: (confirmed: Iterable<string>) => number;
  handleReceipt: (receipt: StorageReceipt) => Promise<void>;
  localDeviceId: () => string;
}

/**
 * Spot-check the holders of each own CID in parallel (fetch + hash check);
 * arrival order ranks them. Under-replicated CIDs also probe unconfirmed providers.
 */
export async function runSpotChecks(deps: SpotCheckDeps): Promise<void> {
  const { store, localKeys, ledger, signals, cidStuckCount } = deps;
  if (!store.isStarted()) return;

  const myPub = Array.from(localKeys.keys())[0];
  const myKeys = myPub ? localKeys.get(myPub) : undefined;
  if (!myPub || !myKeys) return;

  const localDeviceId = deps.localDeviceId();
  for (const [cid, tracked] of deps.trackedCids) {
    const confirmedEntries = Array.from(tracked.confirmedProviders)
      .map(pub => ({ pub, provider: ledger.storageProviders.get(pub) }))
      .filter((e): e is { pub: string; provider: NonNullable<typeof e.provider> } =>
        !!e.provider?.smokeAddr);

    // Under-replicated: also probe unconfirmed providers, which may hold it
    // without their receipt having reached us.
    const unconfirmedEntries = deps.liveHolderCount(tracked.confirmedProviders) < REDUNDANCY_TARGET
      ? ledger.getStorageProviders()
          .filter(p => p.smokeAddr && !tracked.confirmedProviders.has(p.pub) && isOtherDevice(p, localDeviceId))
          .map(p => ({ pub: p.pub, provider: p }))
      : [];

    const providerEntries = [...confirmedEntries, ...unconfirmedEntries];

    if (providerEntries.length === 0) continue;

    const totalProviders = confirmedEntries.length; // rank is relative to confirmed only
    let rankCounter = 0;

    await Promise.allSettled(providerEntries.map(async ({ pub, provider }) => {
      // Snapshot BEFORE the check: an eviction below removes the holder, and
      // the receipt guard must still see that it WAS a confirmed holder — or
      // the very failure that evicted it is never recorded or published.
      const wasConfirmed = tracked.confirmedProviders.has(pub);
      const start = Date.now();
      let latencyMs = 9999;
      let success = false;
      let responseRank: number | undefined;

      try {
        const fetchedBytes = await store.fetchBlockFromProvider(provider.smokeAddr!, cid, 8_000);

        // The CID is the hash, so no local copy is needed to verify.
        const integrous = await store.verifyBlockIntegrity(cid, fetchedBytes);
        if (!integrous) {
          // Wrong bytes are proof, not a flaky link — evict at once.
          console.warn(`[StorageManager] CID integrity failure from ${pub.slice(0, 12)}… - block is tampered`);
          if (wasConfirmed) {
            // Recorded like any failure (streak, lease, co-failure), then evicted.
            signals.recordFailure(cid, pub);
            ledger.providerLedger.liveness.record(pub, false);
            deps.recordCoFailure(pub, false);
          }
          tracked.confirmedProviders.delete(pub);
          cidStuckCount.delete(cid);
          tracked.lastDistributed = 0;
          // fall through to receipt with success=false and latencyMs=9999
        } else {
          latencyMs = Date.now() - start;
          success = true;
          responseRank = ++rankCounter; // atomic: only one microtask runs at a time
          signals.recordSuccess(cid, pub);
          deps.recordCoFailure(pub, true);
          // Observed service renews the lease.
          ledger.providerLedger.liveness.record(pub, true);
          // A free level-1 calibration sample.
          deps.recordProbe(pub, 1, true, latencyMs);
          if (!wasConfirmed) {
            console.log(`[StorageManager] Spot-check discovered unconfirmed provider ${pub.slice(0, 12)}… has ${cid.slice(0, 16)}… `
              + `— counted once its own receipt says it holds it for this owner`);
          }
        }
      } catch {
        // Only a confirmed holder can be evicted (an unconfirmed probe failing is
        // expected), and only after FAILURES_BEFORE_EVICTION consecutive failures —
        // one flaky WebRTC dial is not evidence.
        if (wasConfirmed) {
          const streak = signals.recordFailure(cid, pub);
          ledger.providerLedger.liveness.record(pub, false);
          deps.recordCoFailure(pub, false);
          if (signals.shouldEvict(cid, pub)) {
            console.warn(`[StorageManager] Evicting ${pub.slice(0, 12)}… from ${cid.slice(0, 16)}… after ${streak} consecutive failures`);
            tracked.confirmedProviders.delete(pub);
            // Clear the backoff so repair runs promptly.
            cidStuckCount.delete(cid);
            tracked.lastDistributed = 0;
          }
        }
      }

      if (!success && !wasConfirmed) return; // unconfirmed probe failed — skip receipt

      const receipt = signReceipt(
        { providerPub: pub, requesterPub: myPub, cid, latencyMs, success, timestamp: Date.now(), providerSmokeAddr: provider.smokeAddr },
        myKeys,
        { responseRank, totalProviders },
      );
      deps.net.publishStorageReceipt(receipt);
      await deps.handleReceipt(receipt);
    }));
  }
}
