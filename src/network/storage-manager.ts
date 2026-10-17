/**
 * Storage lifecycle on top of the engine (ARCHITECTURE.md §8–9).
 *
 * Providers register via a storage-register block and announce their address
 * in an OFF-CHAIN presence beacon (routing only, proves nothing). The lease is
 * observed service: spot checks and reads feed `CustodyLiveness`. Payment is a
 * `storage-settle` block carrying reader-signed receipts.
 *
 * To store content, the owner selects providers (`selectProviders`: weighted by
 * capacity × score, spread by region hint and failure domain) up to the CID's
 * replica target, publishes a cache request, and pushes small blocks; holders
 * pull the rest over smoke Http. Gossip receipts update latency/pass-rate —
 * the displayed score, never settlement validation.
 *
 * This class is the façade: it owns the custody state of OWN CIDs and the
 * timers, and delegates each concern to `./storage/`:
 *   selection (pure) · ownership (pure) · receipts · domains · calibration-book
 *   · economy (read receipts + settlement) · presence-routing · own-files
 *   · cache-intake (provider side) · delete-replace · spot-checks · handoff
 */

import { EventEmitter } from '../core/events';
import { EngineLedger } from '../ledger/engine-ledger';
import type { StorageProviderState as StorageProvider } from '../engine/content/provider-ledger';
import { Libp2pNetwork, FileIndexRecord } from './libp2p-network';
import { SmokeStore } from './smoke-store';
import { KeyPair } from '../core/crypto';
import { signStorageMsg, verifyReceipt } from './storage-signing';
import { getDeviceId, getRegionHint } from './node';
// Timing comes from the engine ONLY — a fixed-value copy elsewhere would ignore
// the `fast` dev profile, and two clocks for one thing has bitten three times.
import { STORAGE_TICK_MS, MAX_OFFLINE_MS } from '../engine/content/provider-ledger';
import {
  REDUNDANCY_TARGET, MAX_REPLICA_TARGET, MIN_REPLICAS, mayReleasePublisherCopy,
  CustodySignals, planRepair, planRejoin, pollIntervalMs, liveHolders,
} from '../engine/content/custody';
import { planBySaturation } from '../engine/content/device-capacity';
import type { SignedReceipt } from '../engine/content/read-receipts';
// One builder for signer and verifier (SCREENING.md §3).
import { fileRemovePayload } from '../engine/content/file-index';
import {
  statsRefreshMs, spotCheckBaseMs, receiptWindowMs,
  type StorageReceipt, type CacheRequest, type DeleteRequest, type ReplaceRequest, type TrackedCid,
} from './storage/types';
import { selectionCandidates, pickAcrossRegions, fallbackAddrs } from './storage/selection';
import { servesFromThisDevice, provableOwnerOf } from './storage/ownership';
import { receiptScore } from './storage/receipts';
import { FailureDomains } from './storage/domains';
import { CalibrationBook } from './storage/calibration-book';
import { ReadEconomy } from './storage/economy';
import { ProviderPresence } from './storage/presence-routing';
import { OwnFiles } from './storage/own-files';
import { CacheIntake } from './storage/cache-intake';
import { handleDeleteRequest, handleReplaceRequest, type WithdrawalDeps } from './storage/delete-replace';
import { runSpotChecks, type SpotCheckDeps } from './storage/spot-checks';
import { proveCustody, pushBlocksToProviders } from './storage/handoff';
import { cachePayload, replacePayload } from './storage/payloads';
import { GossipObservations } from './storage/gossip-observations';

export type { StorageReceipt, CacheRequest, DeleteRequest, ReplaceRequest } from './storage/types';

// Replication constants and repair rules live in engine/content/custody.ts —
// pure and tested, which this file is not.

export class StorageManager extends EventEmitter {
  private ledger: EngineLedger;
  private net: Libp2pNetwork;
  private store: SmokeStore;
  private localKeys: Map<string, KeyPair>;
  private spotCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private retryInterval: ReturnType<typeof setInterval> | null = null;
  private statsRefreshInterval: ReturnType<typeof setInterval> | null = null;
  /**
   * CIDs whose published bytes we have handed over (`releasePublisherCopy`).
   * In memory only: after a restart a push just fails and holders serve.
   */
  private releasedCids = new Set<string>();
  private reannounceInterval: ReturnType<typeof setInterval> | null = null;
  private reannounceDebounce: ReturnType<typeof setTimeout> | null = null;

  /** Own CIDs tracked for redundancy. `confirmedProviders` is "ever confirmed" — count live via liveHolderCount. */
  private trackedCids: Map<string, TrackedCid> = new Map();

  /**
   * Third-party receipt windows per KNOWN provider (the displayed score) and
   * holder addresses per TRACKED CID (targeted retrieval) — outsider-keyed, so
   * admitted for known parties only, capped, and swept (gossip-observations.ts).
   */
  private readonly observed: GossipObservations;

  /**
   * Own CID → holder → address from that holder's OWN signed receipt, so the
   * owner can prove custody before discovery has the holder. Bounded by own
   * CIDs × holders; untracked CIDs are swept in `sweepObservations`.
   */
  private readonly holderAddrs = new Map<string, Map<string, string>>();

  /** CIDs that found no providers at upload time, retried when one registers. */
  private pendingCids: Map<string, { ownerPub: string; additionalCids: string[] }> = new Map();

  /** Consecutive re-replication cycles each CID has stayed short — drives the backoff. */
  private cidStuckCount: Map<string, number> = new Map();

  /**
   * Demand and per-holder failure evidence for use-driven repair (custody.ts).
   * In memory: this node's own observations, so unbiasable and bounded.
   */
  private readonly signals = new CustodySignals();

  private readonly domains: FailureDomains;
  private readonly calibration: CalibrationBook;
  private readonly economy: ReadEconomy;
  private readonly presence: ProviderPresence;
  private readonly files: OwnFiles;
  private readonly intake: CacheIntake;
  private readonly withdrawal: WithdrawalDeps;
  private readonly spotCheckDeps: SpotCheckDeps;

  private started = false;
  /** Start time — `selectProviders` skips the lease filter for one tick after it. */
  private startedAt = 0;

  constructor(
    ledger: EngineLedger,
    net: Libp2pNetwork,
    store: SmokeStore,
    localKeys: Map<string, KeyPair>,
  ) {
    super();
    this.ledger = ledger;
    this.net = net;
    this.store = store;
    this.localKeys = localKeys;

    const emit = (event: string, ...args: unknown[]) => this.emit(event, ...args);
    const broadcastStorageStats = (pub: string, keys: KeyPair) => this.broadcastStorageStats(pub, keys);
    const servesHere = (pub: string) => this.servesFromThisDevice(pub);

    this.domains = new FailureDomains({
      knownProviders: () => this.ledger.storageProviders.keys(),
      providerOf: pub => this.providerOf(pub),
    });
    this.observed = new GossipObservations({
      isKnownProvider: pub => !!this.providerOf(pub),
      isTracked: cid => this.trackedCids.has(cid),
      knownAddrOf: pub => this.providerOf(pub)?.smokeAddr,
      windowMs: receiptWindowMs,
    });
    this.calibration = new CalibrationBook({
      providerOf: pub => this.providerOf(pub),
      store,
      proberId: () => this.localPubForProbes(),
    });
    this.files = new OwnFiles({ net, localKeys, emit, broadcastStorageStats });
    this.economy = new ReadEconomy({
      localKeys, ledger, store,
      providerBySmokeAddr: addr => this.providerBySmokeAddr(addr),
      ownFileRecords: () => this.files.ownRecords(),
    });
    this.presence = new ProviderPresence({
      ledger, net, store,
      regionHint: getRegionHint,
      onReachable: () => this.onProviderReachable(),
    });
    this.intake = new CacheIntake({
      ledger, net, store, localKeys, emit,
      servesFromThisDevice: servesHere,
      localDeviceId: getDeviceId,
    });
    this.withdrawal = {
      ledger, net, store, localKeys, emit, broadcastStorageStats,
      ownerOf: cid => this.provableOwnerOf(cid),
      servesFromThisDevice: servesHere,
      trackedOwnerOf: cid => this.trackedCids.get(cid)?.ownerPub,
      forgetOwned: cid => this.forgetOwnedCid(cid),
      broadcastLocalProviders: () => this.broadcastStorageStatsForLocalProviders(),
    };
    this.spotCheckDeps = {
      ledger, net, store, localKeys,
      trackedCids: this.trackedCids,
      cidStuckCount: this.cidStuckCount,
      signals: this.signals,
      recordCoFailure: (pub, ok) => this.domains.record(pub, ok),
      recordProbe: (pub, level, ok, latencyMs) => this.calibration.recordProbe(pub, level, ok, latencyMs),
      liveHolderCount: confirmed => this.liveHolderCount(confirmed),
      handleReceipt: receipt => this.handleReceipt(receipt),
      localDeviceId: getDeviceId,
    };
  }

  /**
   * How many holders this CID should have: by saturation (measured holder
   * capacity vs observed concurrent demand, device-capacity.ts); the read-rate
   * curve is only the fallback while there is no capacity evidence.
   */
  private targetFor(cid: string, holders: Iterable<string>, now: number): number {
    const live = liveHolders(holders, pub => this.ledger.isProviderLive(pub, now));
    const capacities = live.map(pub => this.calibration.capacity(pub, now));
    const demand = this.signals.concurrentReads(cid, now);
    if (capacities.length === 0 || demand <= 0) {
      return Math.min(this.signals.targetFor(cid, now), MAX_REPLICA_TARGET);
    }
    const plan = planBySaturation({
      holderCapacities: capacities,
      demandConcurrent: demand,
      floor: REDUNDANCY_TARGET,
      cap: MAX_REPLICA_TARGET,
    });
    return plan.target;
  }

  /**
   * Drop calibration and co-failure history for providers that no longer exist —
   * the maps are keyed by provider keys, which outsiders choose (SCREENING.md §1).
   */
  private sweepProviderState(): void {
    this.economy.rollReadWindow();
    const dropped = this.calibration.sweep(this.ledger.storageProviders);
    for (const pub of dropped) this.domains.forget(pub);
    if (dropped.length > 0) {
      // Say why, rather than returning silently (SCREENING.md §2).
      console.log(`[StorageManager] Swept calibration/co-failure history for ${dropped.length} departed provider(s)`);
      this.domains.invalidate();
    }
  }

  /** Settle, if this account's slot has come round and enough is owed. */
  private async settleIfDue(): Promise<void> {
    if (!this.started) return;
    await this.economy.settleIfDue();
  }

  /** Which registered provider is behind a smoke address. */
  private providerBySmokeAddr(addr: string): string | undefined {
    for (const p of this.ledger.storageProviders.values()) {
      if (p.smokeAddr === addr) return p.pub;
    }
    return undefined;
  }

  /**
   * `provider`'s receipts for its next settlement: newest per reader, most
   * unsettled credit first, capped at `MAX_RECEIPTS_PER_SETTLEMENT` (the rest
   * roll over — baselines move only on settlement).
   */
  settlementReceipts(provider: string): SignedReceipt[] {
    return this.economy.settlementReceipts(provider);
  }

  /**
   * Announce where this provider can be reached — a signed presence beacon,
   * off-chain because an address is ephemeral. ⚠ Rides the GLOBAL
   * storage/receipts topic (ARCHITECTURE.md §13 S5).
   */
  async broadcastStorageStats(pub: string, keys: KeyPair): Promise<void> {
    return this.presence.broadcast(pub, keys);
  }

  /**
   * Retire per-counterparty state nobody can still need — each structure is
   * keyed by a party an outsider chooses, so each needs a remover (SCREENING.md §1).
   */
  private sweepObservations(now: number): void {
    this.presence.sweep(now);
    // Two leases of silence: forgetting cannot revive it (a re-noted
    // registration starts from its chain time).
    this.ledger.providerLedger.liveness.sweep(now, 2 * MAX_OFFLINE_MS);
    this.economy.sweep(now);
    for (const cid of [...this.holderAddrs.keys()]) {
      if (!this.trackedCids.has(cid)) this.holderAddrs.delete(cid);
    }
    this.observed.sweep(now);
    // Co-failure history: silent past retention, or no longer a known provider.
    // `sweepProviderState` only ever forgot CALIBRATED providers.
    const forgotten = this.domains.sweep(now);
    if (forgotten > 0) {
      // Say why (SCREENING.md §2).
      console.log(`[StorageManager] Swept co-failure history for ${forgotten} silent or unknown holder(s)`);
    }
  }

  /** Debounced: a burst of beacons after a relay flap triggers one retry, not N. */
  private reachableRetry: ReturnType<typeof setTimeout> | null = null;
  private onProviderReachable(): void {
    if (this.reachableRetry) return;
    this.reachableRetry = setTimeout(() => {
      this.reachableRetry = null;
      this.cidStuckCount.clear();
      this.retryUnconfirmedDistributions();
    }, 2_000);
  }

  /** Walk the concurrency ladder against one provider (calibration-book.ts). */
  async calibrateProvider(pub: string, cid: string, maxLevel = 16): Promise<void> {
    return this.calibration.calibrate(pub, cid, maxLevel);
  }

  /** Our identity as a prober, so samples carry who measured them. */
  private localPubForProbes(): string {
    return [...this.localKeys.keys()][0] ?? 'self';
  }

  /** Wire the archive query used to confirm announcements actually landed. */
  setArchiveProbe(probe: (cid: string) => Promise<{ present: boolean; removed: boolean }>): void {
    this.files.setArchiveProbe(probe);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    // Lets SmokeStore's two-stage fetch try the cache mesh before custody.
    this.store.setProviderClassifier((addr) => !!this.providerBySmokeAddr(addr));
    if (this.started) return;
    this.started = true;
    this.startedAt = Date.now();

    this.store.setBlockPushHandler((cid, uploaderPub) => this.intake.onBlockPushed(cid, uploaderPub));

    // Tracked CIDs survive restarts.
    const persisted = await this.net.loadTrackedCids();
    for (const rec of persisted) {
      this.trackedCids.set(rec.cid, {
        ownerPub: rec.ownerPub,
        confirmedProviders: new Set(rec.confirmedProviders),
        additionalCids: rec.additionalCids,
        lastDistributed: rec.lastDistributed,
      });
    }

    // Every node, not just providers, learns the uploader's address as a fetch fallback.
    this.net.watchCacheRequests(async (req) => {
      const r = req as unknown as CacheRequest;
      if (r.uploaderSmokeAddr) this.store.addPeerFallback(r.uploaderSmokeAddr);
      await this.intake.handleCacheRequest(r);
    });

    // Read receipts arrive point to point on the smoke channel, not by gossip.
    this.store.onReadReceipt = (env) => this.economy.acceptReadReceipt(env);
    this.net.watchStorageReceipts((msg) => {
      // Presence beacons and cache receipts share this topic; presence is tried first.
      if (this.presence.accept(msg)) return;
      this.handleGossipReceipt(msg as unknown as StorageReceipt);
    });

    this.net.watchDeleteRequests(async (req) => {
      await handleDeleteRequest(req as unknown as DeleteRequest, this.withdrawal);
    });

    this.net.watchReplaceRequests(async (req) => {
      await handleReplaceRequest(req as unknown as ReplaceRequest, this.withdrawal);
    });

    await this.files.load();

    // Keep records for our OWN files only (own-files.ts).
    this.net.watchFileAnnouncements((ann) => this.files.onAnnouncement(ann));

    // Re-announce own files once the mesh forms, so archives that missed one learn it.
    setTimeout(() => this.files.reannounce(), 5_000);

    // Announce presence at once on start, so peers can route to us.
    setTimeout(async () => {
      for (const [pub, keys] of this.localKeys) {
        const provider = this.ledger.storageProviders.get(pub);
        if (!provider || provider.capacityGB === 0) continue;
        await this.broadcastStorageStats(pub, keys).catch(() => {});
      }
    }, 5_000);

    // Re-announce own files when a peer connects (debounced).
    this.net.on('peer:connected', () => {
      if (this.reannounceDebounce) clearTimeout(this.reannounceDebounce);
      this.reannounceDebounce = setTimeout(() => this.files.reannounce(), 3_000);
    });

    // Relay addresses (re)appeared: providers can reach us now, so clear the
    // backoff and retry distributions published before then.
    this.net.on('relay:addresses-ready', () => {
      this.cidStuckCount.clear();
      setTimeout(() => this.retryUnconfirmedDistributions(), 3_000);
    });

    // A new provider registered — retry CIDs that found none at upload time.
    this.ledger.on('storage:registered', () => {
      setTimeout(() => this.retryPendingDistributions(), 2_000);
    });

    // ("Provider reachable again" arrives as a beacon — presence.accept → onProviderReachable.)

    // Retry unconfirmed distributions every 30 s: a cache request published into
    // an unformed mesh is simply lost (SCREENING.md §7).
    this.retryInterval = setInterval(() => this.retryUnconfirmedDistributions(), 30_000);

    this.scheduleNextSpotCheck();

    // Sweep observations and re-emit so time-based figures stay current.
    this.statsRefreshInterval = setInterval(() => {
      this.sweepObservations(Date.now());
      this.emit('storage:providers-updated');
    }, statsRefreshMs());

    // Re-announce own files every 5 min — the backstop for confirmAnnouncement.
    this.reannounceInterval = setInterval(() => this.files.reannounce(), 5 * 60 * 1000);

    console.log('[StorageManager] Started');
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    if (this.spotCheckTimer) { clearTimeout(this.spotCheckTimer); this.spotCheckTimer = null; }
    if (this.statsRefreshInterval) { clearInterval(this.statsRefreshInterval); this.statsRefreshInterval = null; }
    if (this.reannounceInterval) { clearInterval(this.reannounceInterval); this.reannounceInterval = null; }
    if (this.retryInterval) { clearInterval(this.retryInterval); this.retryInterval = null; }
    if (this.reannounceDebounce) { clearTimeout(this.reannounceDebounce); this.reannounceDebounce = null; }
    console.log('[StorageManager] Stopped');
  }

  /** Wipe all in-memory distribution state — call on testnet reset before page reload. */
  resetState(): void {
    this.trackedCids.clear();
    this.cidStuckCount.clear();
    this.observed.clear();
    this.files.index.clear();
    this.signals.clear();
  }

  // ── Message signing ───────────────────────────────────────────────────────
  // ENGINE key, verified against the engine id — see storage-signing.ts for
  // why nothing here may sign or verify by hand.

  /** @see network/storage-signing — one definition, so signer and verifier cannot drift. */
  private signMsg(payload: string, keys: KeyPair): string {
    return signStorageMsg(payload, keys);
  }

  // ── Custody: who counts, and what to do about it ──────────────────────────

  /**
   * Live-lease holders of a CID, counted by failure DOMAIN — the ONLY count
   * that may satisfy a redundancy target (ARCHITECTURE.md §8.2 rule 3).
   * `confirmedProviders` alone includes holders long gone.
   */
  private liveHolderCount(confirmed: Iterable<string>, now = Date.now()): number {
    return this.domains.liveHolderCount(confirmed, pub => this.ledger.isProviderLive(pub, now));
  }

  /** One provider by key — a Map lookup; never scan the fleet (SCREENING.md §9). */
  private providerOf(pub: string): StorageProvider | undefined {
    // Held chain first, else discovery (ProviderLedger.get).
    return this.ledger.providerLedger.get(pub);
  }

  /**
   * Re-apply the freshest beacon to every known provider — each discovery refresh
   * replaces records wholesale, without addresses. Routing only.
   */
  applyKnownPresence(now: number = Date.now()): void {
    this.presence.applyKnown(now);
  }

  /**
   * A read failed outside `retrieve()` (the UI's availability check) — treat it
   * as one, or "Content not found" never triggers repair.
   */
  reportReadFailure(cid: string): void {
    this.repairOnReadFailure(cid);
  }

  /**
   * Repair driven by a failed read, not a watcher — `O(actual use)` instead of
   * `O(watchers × watched)` (ARCHITECTURE.md §11, principle 3). Any node forgets
   * the sources that failed; only the OWNER can re-place, so it skips the backoff.
   */
  private repairOnReadFailure(cid: string): void {
    this.observed.forgetCid(cid);            // every known source failed; re-learn them

    // Say why, always (SCREENING.md §2).
    const tracked = this.trackedCids.get(cid);
    if (!tracked) {
      console.warn(`[StorageManager] Read failed for ${cid.slice(0, 16)}… — not repairing: `
        + `this node tracks no such CID (only the owner can re-place a file). `
        + `Tracked: [${[...this.trackedCids.keys()].map(c => c.slice(0, 16)).join(', ')}]`);
      return;
    }
    if (!this.localKeys.has(tracked.ownerPub)) {
      console.warn(`[StorageManager] Read failed for ${cid.slice(0, 16)}… — not repairing: `
        + `owned by ${tracked.ownerPub.slice(0, 12)}…, which is not a local account`);
      return;
    }

    this.cidStuckCount.delete(cid);          // a real failure outranks any backoff
    tracked.lastDistributed = 0;
    console.warn(`[StorageManager] Read failed for ${cid.slice(0, 16)}… — repairing now `
      + `(${this.liveHolderCount(tracked.confirmedProviders)} live holder(s))`);
    setTimeout(() => this.retryUnconfirmedDistributions(), 1_000);
  }

  /**
   * On return, report whether this provider's lease lapsed while away. Deletes
   * nothing for being away: a lapsed lease stops copies COUNTING, not existing
   * (custody.ts → planRejoin). Owner-withdrawn content is swept separately
   * (`NeuronNode.sweepWithdrawnContent`), so no `released` set is passed.
   */
  async reclaimLapsedLeases(): Promise<void> {
    if (!this.store.isStarted()) return;
    const now = Date.now();

    for (const [pub, keys] of this.localKeys) {
      const provider = this.ledger.storageProviders.get(pub);
      if (!provider || provider.capacityGB === 0) continue;
      if (!this.servesFromThisDevice(pub)) continue;   // fails closed — see servesFromThisDevice

      // THE lease clock (ProviderLedger.leaseClock), never a private copy of it.
      const since = this.ledger.providerLedger.leaseClock(pub) || provider.registeredAt;
      const plan = planRejoin({ offlineMs: now - since, held: await this.store.listCached() });
      // Logged even when nothing is discarded — the normal case now.
      if (plan.lapsed) console.log(`[StorageManager] Rejoin ${pub.slice(0, 12)}…: ${plan.reason}`);
      if (plan.discard.length === 0) continue;

      // `listCached()` is foreign content only, so own uploads are never touched.
      for (const cid of plan.discard) {
        await this.store.deleteBlock(cid).catch(() => {});
        this.signals.forget(cid);
      }
      // Free space changed — announce now.
      await this.broadcastStorageStats(pub, keys).catch(() => {});
      this.emit('storage:providers-updated');
    }
  }

  /**
   * Reschedule the spot-check sweep (then calibration, then settlement) at a
   * population-scaled, jittered cadence — a fixed timer is a thundering herd at
   * scale (ARCHITECTURE.md §11, principle 5; custody.ts → pollIntervalMs).
   */
  private scheduleNextSpotCheck(): void {
    if (!this.started) return;
    const population = this.ledger.getStorageProviders().length;
    const delay = pollIntervalMs(spotCheckBaseMs(), population);
    this.spotCheckTimer = setTimeout(() => {
      runSpotChecks(this.spotCheckDeps)
        .then(() => this.runDueCalibration())
        .then(() => this.settleIfDue())
        .catch(() => {})
        .finally(() => this.scheduleNextSpotCheck());
    }, delay);
  }

  /** Calibrate ONE stale provider per sweep, on the spot-check timer (calibration-book.ts). */
  private async runDueCalibration(): Promise<void> {
    if (!this.started) return;
    await this.calibration.runDue(this.trackedCids);
  }

  /** Broadcast presence for every local provider (when pub/keys are not in scope). */
  async broadcastStorageStatsForLocalProviders(): Promise<void> {
    for (const [pub, keys] of this.localKeys) {
      const provider = this.ledger.storageProviders.get(pub);
      if (!provider || provider.capacityGB === 0) continue;
      await this.broadcastStorageStats(pub, keys).catch(() => {});
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  /** Fallback sources for a CacheRequest (selection.ts → fallbackAddrs). */
  private buildFallbackAddrs(cid: string, excludeAddr?: string): string[] {
    return fallbackAddrs(this.observed.addrsFor(cid), this.ledger.getStorageProviders(), getDeviceId(), excludeAddr);
  }

  // ── Provider selection ────────────────────────────────────────────────────

  /**
   * Select up to `count` live providers, maximising distinct regions
   * (selection.ts): this device excluded, at most one per declared failure domain.
   */
  selectProviders(count: number): StorageProvider[] {
    const allProviders = this.ledger.getStorageProviders();
    const now = Date.now();
    // Selection is a CUSTODY question, so the filter is the LEASE. For one tick
    // after start nothing has been observed yet, so the filter is skipped rather
    // than excluding live providers.
    const inWarmup = this.startedAt > 0 && now - this.startedAt < STORAGE_TICK_MS;
    const candidates = selectionCandidates(allProviders, {
      localDeviceId: getDeviceId(), now, inWarmup,
      isLive: (pub, t) => this.ledger.isProviderLive(pub, t),
    });

    console.log(`[StorageManager] selectProviders: ${allProviders.length} total, ${candidates.length} remote candidates (want ${count})`);
    if (candidates.length > 0) {
      console.log(`[StorageManager] selectProviders candidates:`, candidates.map(p =>
        `${p.pub.slice(0, 12)}… cap=${p.capacityGB}GB score=${p.score.toFixed(3)} country=${p.countryCode ?? '?'}`));
    }

    return pickAcrossRegions(candidates, count);
  }

  // ── Content distribution ──────────────────────────────────────────────────

  /** Retry distribution for CIDs that failed earlier because no providers existed. */
  private async retryPendingDistributions(): Promise<void> {
    if (this.pendingCids.size === 0) return;
    if (this.selectProviders(1).length === 0) return;

    for (const [cid, { ownerPub, additionalCids }] of this.pendingCids) {
      const keys = this.localKeys.get(ownerPub);
      if (!keys) continue;
      const result = await this.distributeContent(cid, ownerPub, keys, additionalCids);
      if (result.providers.length > 0) {
        this.pendingCids.delete(cid);
        console.log(`[StorageManager] Retried distribution for ${cid.slice(0, 16)}... → ${result.providers.length} providers`);
      }
    }
  }

  /** Resend cache requests for CIDs that have no confirmed provider yet, or are under-replicated. */
  private async retryUnconfirmedDistributions(): Promise<void> {
    // Removers for windowed state, on a loop that already runs (SCREENING.md §1).
    this.signals.sweepDemand();
    this.sweepProviderState();
    if (this.trackedCids.size === 0) return;
    if (this.selectProviders(1).length === 0) return;
    const now = Date.now();
    for (const [cid, tracked] of this.trackedCids) {
      // Durability counts LIVE leases only.
      const target = this.targetFor(cid, tracked.confirmedProviders, now);
      const live = this.liveHolderCount(tracked.confirmedProviders, now);

      if (live >= target) {
        // Demand fell: release the surplus (custody.ts → `planRepair.release`),
        // never below REDUNDANCY_TARGET. Release deletes nothing — the holder
        // keeps an uncounted spare, so re-leasing usually costs no transfer.
        const shed = planRepair({
          holders: tracked.confirmedProviders,
          isLive: pub => this.ledger.isProviderLive(pub, now),
          candidates: [],
          target,
          domainOf: this.domains.domainOf(),
        }).release;
        if (shed.length > 0) {
          for (const pub of shed) tracked.confirmedProviders.delete(pub);
          this.net.saveTrackedCid({
            cid, ownerPub: tracked.ownerPub,
            confirmedProviders: Array.from(tracked.confirmedProviders),
            additionalCids: tracked.additionalCids,
            lastDistributed: tracked.lastDistributed,
          });
          console.log(`[StorageManager] Demand fell for ${cid.slice(0, 16)}… — releasing `
            + `${shed.length} surplus holder(s), now ${live - shed.length}/${target} `
            + `(reads/window=${this.signals.reads(cid, now)}); bytes stay as spare redundancy`);
          this.emit('storage:providers-updated', { cid, count: tracked.confirmedProviders.size });
        }
        continue;
      }

      // Exponential backoff from 25 s, capped at 5 min.
      const stuckCount = this.cidStuckCount.get(cid) ?? 0;
      const minWaitMs = Math.min(25_000 * Math.pow(2, stuckCount), 5 * 60_000);
      if (now - tracked.lastDistributed < minWaitMs) continue;

      const keys = this.localKeys.get(tracked.ownerPub);
      if (!keys) continue;

      // `planRepair` drops lapsed holders (or the set grows without bound) and
      // picks what the shortfall needs. Select ONCE — it is randomised, so a
      // second call would offer a different set than the plan names.
      const offered = this.selectProviders(target);
      const plan = planRepair({
        holders: tracked.confirmedProviders,
        isLive: pub => this.ledger.isProviderLive(pub, now),
        candidates: offered.map(p => p.pub),
        target,
        domainOf: this.domains.domainOf(),
      });
      for (const gone of plan.drop) tracked.confirmedProviders.delete(gone);
      if (plan.drop.length > 0) {
        console.log(`[StorageManager] Lease lapsed for ${plan.drop.length} holder(s) of ${cid.slice(0, 16)}… — re-homing`);
      }
      const chosen = new Set(plan.add);
      const additional = offered.filter(p => chosen.has(p.pub));
      if (additional.length === 0) continue;

      tracked.lastDistributed = now;
      const request = await this.buildCacheRequest(cid, tracked.ownerPub, keys, tracked.additionalCids, additional, live, target);
      const fallbackCount = request.confirmedProviderSmokeAddrs?.length ?? 0;
      this.net.publishCacheRequest(request);
      pushBlocksToProviders(this.store, cid, tracked.additionalCids, additional, tracked.ownerPub).catch(() => {});
      console.log(`[StorageManager] Re-replication: ${cid.slice(0, 16)}... at ${live}/${target} live `
        + `(${tracked.confirmedProviders.size} confirmed ever) → adding ${additional.length} providers `
        + `(${fallbackCount} fallback addr(s), wait was ${(minWaitMs / 1000).toFixed(0)}s)`);

      // Still short: grow the backoff. `handleReceipt` clears it the moment a
      // new holder confirms.
      this.cidStuckCount.set(cid, stuckCount + 1);
    }
  }

  /**
   * A signed cache request naming `targets`. Once released we are not a
   * source, so our address is left out — offering ourselves makes every
   * provider time out on us first.
   */
  private async buildCacheRequest(
    cid: string, uploaderPub: string, keys: KeyPair, additionalCids: string[],
    targets: StorageProvider[], live: number, target: number,
  ): Promise<CacheRequest> {
    const ts = Date.now();
    const signature = this.signMsg(cachePayload(cid, uploaderPub, ts), keys);
    const uploaderSmokeAddr = this.releasedCids.has(cid) ? undefined : await this.store.getSmokeHostname();
    const fallbacks = this.buildFallbackAddrs(cid, uploaderSmokeAddr);
    return {
      cid,
      additionalCids: additionalCids.length > 0 ? additionalCids : undefined,
      targetProviders: targets.map(p => p.pub),
      uploaderPub,
      uploaderSmokeAddr,
      timestamp: ts,
      signature,
      confirmedProviderCount: live,
      redundancyTarget: target,
      confirmedProviderSmokeAddrs: fallbacks.length > 0 ? fallbacks : undefined,
    };
  }

  /**
   * Distribute a CID (primary/meta, plus bundled `additionalCids`) to providers,
   * up to its replica target. Returning does NOT mean the content is safe: until
   * `MIN_REPLICAS` live leases confirm it is *staging* (see `awaitHandoff`).
   */
  async distributeContent(
    cid: string,
    uploaderPub: string,
    keys: KeyPair,
    additionalCids: string[] = [],
  ): Promise<{ providers: string[]; error?: string }> {
    console.log(`[StorageManager] distributeContent: cid=${cid.slice(0, 20)}… additionalCids=${additionalCids.length} uploader=${uploaderPub.slice(0, 12)}…`);

    const existing = this.trackedCids.get(cid);
    const target = this.targetFor(cid, existing?.confirmedProviders ?? [], Date.now());
    const alreadyLive = existing ? this.liveHolderCount(existing.confirmedProviders) : 0;

    // Already at target — by live leases, not confirmations ever received.
    if (alreadyLive >= target) {
      console.log(`[StorageManager] distributeContent: ${cid.slice(0, 16)}... already at ${alreadyLive}/${target} live — skipping`);
      return { providers: Array.from(existing!.confirmedProviders) };
    }

    const providers = this.selectProviders(target);
    console.log(`[StorageManager] distributeContent: ${providers.length} provider(s) selected for ${cid.slice(0, 16)}…`);
    if (providers.length === 0) {
      // Staging, not failure: record durably — the bytes exist only here and
      // must survive a tab close.
      console.warn(`[StorageManager] distributeContent: no live providers — ${cid.slice(0, 16)}… is STAGING on this device only`);
      this.pendingCids.set(cid, { ownerPub: uploaderPub, additionalCids });
      this.stage(cid, uploaderPub, additionalCids);
      return { providers: [], error: 'No storage providers available - content stored locally only' };
    }

    // Once released we are not a source, and have nothing to push.
    const released = this.releasedCids.has(cid);
    const request = await this.buildCacheRequest(cid, uploaderPub, keys, additionalCids, providers, alreadyLive, target);
    console.log(`[StorageManager] distributeContent: uploaderSmokeAddr=${request.uploaderSmokeAddr ?? '(none)'} publishing CacheRequest to ${providers.length} providers: ${providers.map(p => p.pub.slice(0, 12)).join(', ')}`);

    this.net.publishCacheRequest(request);

    // Push too (unawaited) — see pushBlocksToProviders.
    if (!released) {
      pushBlocksToProviders(this.store, cid, additionalCids, providers, uploaderPub).catch(() => {});
    }

    // Keep existing confirmed providers on re-distribution.
    const entry = existing ?? { ownerPub: uploaderPub, confirmedProviders: new Set<string>(), additionalCids, lastDistributed: Date.now() };
    entry.lastDistributed = Date.now();
    this.trackedCids.set(cid, entry);
    this.net.saveTrackedCid({ cid, ownerPub: uploaderPub, confirmedProviders: Array.from(entry.confirmedProviders), additionalCids, lastDistributed: entry.lastDistributed });

    console.log(`[StorageManager] Cache request published for ${cid.slice(0, 16)}... (+${additionalCids.length} extra) to ${providers.length} providers`);
    return { providers: providers.map(p => p.pub) };
  }

  // ── Publish handoff ───────────────────────────────────────────────────────
  // Complete only when `MIN_REPLICAS` LIVE holders confirm; until then the CID
  // is *staging* and persisted. Authorship grants no custody (ARCHITECTURE.md §8.2).

  /** Record a CID as staging: owned, held only here, and needing retry across restarts. */
  private stage(cid: string, ownerPub: string, additionalCids: string[]): void {
    const entry = this.trackedCids.get(cid)
      ?? { ownerPub, confirmedProviders: new Set<string>(), additionalCids, lastDistributed: 0 };
    this.trackedCids.set(cid, entry);
    this.net.saveTrackedCid({
      cid, ownerPub, additionalCids,
      confirmedProviders: Array.from(entry.confirmedProviders),
      lastDistributed: entry.lastDistributed,
    });
    this.emit('storage:staging', { cid, live: this.liveHolderCount(entry.confirmedProviders) });
  }

  /**
   * Has the network taken custody? True once `MIN_REPLICAS` live holders
   * confirm — the point where losing the uploader stops being fatal. Not
   * `REDUNDANCY_TARGET`, which a small fleet may never reach.
   */
  isHandedOff(cid: string): boolean {
    const tracked = this.trackedCids.get(cid);
    if (!tracked) return false;
    return this.liveHolderCount(tracked.confirmedProviders) >= MIN_REPLICAS;
  }

  /**
   * Delete our own copy once the network has taken custody — "the publisher
   * keeps no copy by default". ⚠ Local-only: NEVER via the withdrawal path,
   * which would erase the file network-wide at the moment of handoff. Liveness
   * is re-checked here and custody PROVEN, not trusted from the caller.
   */
  private async releasePublisherCopy(cid: string): Promise<void> {
    const tracked = this.trackedCids.get(cid);
    if (!tracked) return;
    if (!this.localKeys.has(tracked.ownerPub)) return;   // not ours to release
    if (this.releasedCids.has(cid)) return;

    const live = this.liveHolderCount(tracked.confirmedProviders);
    if (!mayReleasePublisherCopy(live)) return;

    // A RECEIPT IS A CLAIM, NOT PROOF OF CUSTODY (SCREENING.md §13): holders
    // must serve the root before we delete ours. The root suffices because a
    // holder publishes no receipt until every chunk arrived.
    const proven = await proveCustody(cid, tracked.confirmedProviders, {
      isLive: pub => this.ledger.isProviderLive(pub),
      addrOf: pub => this.providerOf(pub)?.smokeAddr ?? this.holderAddrs.get(cid)?.get(pub),
      fetch: (addr, c) => this.store.fetchBlockFromProvider(addr, c, 8_000),
    });
    if (!mayReleasePublisherCopy(proven)) {
      console.warn(`[StorageManager] Not releasing ${cid.slice(0, 16)}… — `
        + `${proven}/${live} claimed holder(s) could actually serve it. Keeping our copy.`);
      return;   // no releasedCids entry: the next receipt retries this
    }

    this.releasedCids.add(cid);
    try {
      // The root cascades to chunks via the chunk index.
      for (const c of [cid, ...tracked.additionalCids]) {
        await this.store.deleteBlock(c).catch(() => { /* already gone */ });
      }
      console.log(`[StorageManager] Released own copy of ${cid.slice(0, 16)}… `
        + `— ${live} live holder(s) have custody (authorship is not custody)`);
      this.emit('storage:publisher-released', { cid, live });
    } catch (err) {
      // Keeping the bytes is the safe failure.
      this.releasedCids.delete(cid);
      console.warn(`[StorageManager] Could not release own copy of ${cid.slice(0, 16)}… — ${String(err)}`);
    }
  }

  /** CIDs this node owns that the network has not taken custody of yet. */
  stagingCids(): string[] {
    return [...this.trackedCids.keys()].filter(cid => !this.isHandedOff(cid));
  }

  /**
   * Resolve once the network has taken custody, or on timeout. `handedOff: false`
   * means "still only on this device", not an error — retries continue either way.
   */
  async awaitHandoff(cid: string, timeoutMs = 60_000): Promise<{ handedOff: boolean; live: number }> {
    const deadline = Date.now() + timeoutMs;
    const live = () => this.liveHolderCount(this.trackedCids.get(cid)?.confirmedProviders ?? []);
    while (Date.now() < deadline) {
      const n = live();
      if (n >= MIN_REPLICAS) {
        this.emit('storage:handoff-complete', { cid, live: n });
        return { handedOff: true, live: n };
      }
      await new Promise(r => setTimeout(r, 1_000));
    }
    return { handedOff: false, live: live() };
  }

  // ── Delete / replace ──────────────────────────────────────────────────────

  /** Who uploaded this CID, as far as THIS node can prove (ownership.ts). */
  private provableOwnerOf(cid: string): Promise<string | undefined> {
    return provableOwnerOf(cid,
      c => this.trackedCids.get(c)?.ownerPub,
      c => this.store.getCachedMeta(c));
  }

  /** Stop tracking an own CID and drop its file record — after a PROVEN owner withdrew it. */
  private forgetOwnedCid(cid: string): void {
    this.trackedCids.delete(cid);
    this.net.deleteTrackedCid(cid);
    this.signals.forget(cid);
    void this.files.forget(cid);
    this.emit('file:index-updated');
  }

  /**
   * Replace content: broadcast a signed ReplaceRequest (holders of the old CID
   * drop it and cache the new one), then distribute the new CID. Store the new
   * content first (storeContent / storeContentPublic) to obtain newCid.
   */
  async replaceContent(
    oldCid: string,
    newCid: string,
    ownerPub: string,
    keys: KeyPair,
    oldAdditionalCids: string[] = [],
    newAdditionalCids: string[] = [],
  ): Promise<{ providers: string[]; error?: string }> {
    const ts = Date.now();
    const signature = this.signMsg(replacePayload(oldCid, newCid, ownerPub, ts), keys);
    const uploaderSmokeAddr = await this.store.getSmokeHostname();

    const request: ReplaceRequest = {
      oldCid,
      oldAdditionalCids: oldAdditionalCids.length > 0 ? oldAdditionalCids : undefined,
      newCid,
      newAdditionalCids: newAdditionalCids.length > 0 ? newAdditionalCids : undefined,
      ownerPub,
      uploaderSmokeAddr,
      timestamp: ts,
      signature,
    };
    this.net.publishReplaceRequest(request as unknown as Record<string, unknown>);

    // Stop tracking the old CID so retries don't re-distribute it.
    this.trackedCids.delete(oldCid);
    this.net.deleteTrackedCid(oldCid);
    this.signals.forget(oldCid);
    this.observed.moveCid(oldCid, newCid);

    const result = await this.distributeContent(newCid, ownerPub, keys, newAdditionalCids);
    console.log(`[StorageManager] Replace broadcast: ${oldCid.slice(0, 16)}… → ${newCid.slice(0, 16)}… (${result.providers.length} providers)`);
    return result;
  }

  // ── Receipt handling ──────────────────────────────────────────────────────

  /**
   * A receipt over gossip, which anyone can publish into: dropped unless signed
   * by its named requester — a forged one could complete a handoff and make the
   * uploader release its only copy (ARCHITECTURE.md §13 S1).
   */
  private handleGossipReceipt(receipt: StorageReceipt): void {
    if (!verifyReceipt(receipt)) {
      console.warn(`[StorageManager] Dropped receipt for ${String(receipt?.cid).slice(0, 16)}… — invalid or unsigned`);
      return;
    }
    this.handleReceipt(receipt).catch(() => {});
  }

  /** Apply a receipt whose signature has already been checked (or that we signed). */
  async handleReceipt(receipt: StorageReceipt): Promise<void> {
    console.log(`[StorageManager] handleReceipt: cid=${receipt.cid.slice(0, 20)}… provider=${receipt.providerPub.slice(0, 12)}… success=${receipt.success} latency=${receipt.latencyMs}ms`);
    if (receipt.success) {
      const tracked = this.trackedCids.get(receipt.cid);
      // Record the address BEFORE anything below can trigger a release, since
      // `proveCustody` reads it. Only a SELF-receipt may speak for the provider's
      // address — and a cross-shard holder may have no other source yet.
      if (receipt.providerSmokeAddr && receipt.requesterPub === receipt.providerPub) {
        const holder = this.providerOf(receipt.providerPub);
        if (holder) holder.smokeAddr = receipt.providerSmokeAddr;
        if (tracked) {
          let byHolder = this.holderAddrs.get(receipt.cid);
          if (!byHolder) this.holderAddrs.set(receipt.cid, (byHolder = new Map()));
          byHolder.set(receipt.providerPub, receipt.providerSmokeAddr);
        }
      }
      if (tracked) {
        const prevSize = tracked.confirmedProviders.size;
        const wasHandedOff = this.isHandedOff(receipt.cid);
        tracked.confirmedProviders.add(receipt.providerPub);
        this.signals.recordSuccess(receipt.cid, receipt.providerPub);
        this.domains.record(receipt.providerPub, true);
        this.ledger.providerLedger.liveness.record(receipt.providerPub, true);
        this.cidStuckCount.delete(receipt.cid); // new confirmation — reset backoff
        const live = this.liveHolderCount(tracked.confirmedProviders);
        console.log(`[StorageManager] handleReceipt: ${receipt.cid.slice(0, 20)}… now ${live} live holder(s) of ${tracked.confirmedProviders.size} confirmed`);
        if (!wasHandedOff && live >= MIN_REPLICAS) {
          console.log(`[StorageManager] Handoff complete for ${receipt.cid.slice(0, 16)}… (${live} live holders) — safe to close`);
          this.emit('storage:handoff-complete', { cid: receipt.cid, live });
        }
        // Try on EVERY qualifying receipt, not just the transition: a release
        // declined for unproven custody must be retried.
        if (live >= MIN_REPLICAS) void this.releasePublisherCopy(receipt.cid);
        // Still short: make it eligible again ~5 s from now (the backoff was just cleared).
        if (live < this.targetFor(receipt.cid, tracked.confirmedProviders, Date.now())) {
          tracked.lastDistributed = Date.now() - 20_000;
        }
        this.net.saveTrackedCid({ cid: receipt.cid, ownerPub: tracked.ownerPub, confirmedProviders: Array.from(tracked.confirmedProviders), additionalCids: tracked.additionalCids, lastDistributed: tracked.lastDistributed });
        if (tracked.confirmedProviders.size !== prevSize) {
          this.emit('storage:providers-updated', { cid: receipt.cid, count: tracked.confirmedProviders.size });
        }
      }
      // Learn the address for fallback and per-CID targeted retrieval — only a
      // KNOWN provider's address as we already hold it (the field is unsigned),
      // and per-CID only for CIDs we track (gossip-observations.ts).
      const addr = this.observed.routableAddr(receipt);
      if (addr) {
        this.store.addPeerFallback(addr);
        this.observed.learnAddr(receipt.cid, addr);
      }
    }

    // A byte count applies only from a self-receipt — only the provider may
    // speak for its own disk. Display-only.
    if (typeof receipt.actualStoredBytes === 'number' && receipt.requesterPub === receipt.providerPub) {
      const p = this.ledger.storageProviders.get(receipt.providerPub);
      if (p) p.lastActualStoredBytes = receipt.actualStoredBytes;
    }

    // Self-receipts acknowledge only; third-party receipts drive latency and pass rate.
    if (receipt.requesterPub === receipt.providerPub) return;

    // Keep one window of receipts — for KNOWN providers only, capped.
    const list = this.observed.recordScore(receipt);
    if (!list) return;

    const provider = this.ledger.storageProviders.get(receipt.providerPub);
    if (provider) {
      const score = receiptScore(list);
      provider.spotCheckPassRate = score.passRate;
      if (score.avgLatencyMs !== undefined) provider.avgLatencyMs = score.avgLatencyMs;
    }
  }

  // ── Queries ───────────────────────────────────────────────────────────────

  getReceipts(providerPub: string): StorageReceipt[] {
    return this.observed.receiptsFor(providerPub);
  }

  getTrackedCids(): Map<string, { ownerPub: string; confirmedProviders: Set<string> }> {
    return this.trackedCids;
  }

  /**
   * Holders of a CID as the two counts never to conflate (SCREENING.md §6):
   * `live` (current leases, by domain — the only durability figure) and `ever`
   * (confirmations received). Returned together so a display can show both.
   */
  holderCounts(cid: string): { live: number; ever: number } {
    const tracked = this.trackedCids.get(cid);
    if (!tracked) return { live: 0, ever: 0 };
    return {
      live: this.liveHolderCount(tracked.confirmedProviders),
      ever: tracked.confirmedProviders.size,
    };
  }

  /**
   * File records for files this node OWNS — not a view of the network.
   * For anything else, ask the archives (`node.lookupFiles`).
   */
  getFileIndex(): Map<string, FileIndexRecord> {
    return this.files.index;
  }

  /** Drop other accounts' file records — the one-time migration off the global index (own-files.ts). */
  async pruneForeignFileIndex(): Promise<void> {
    return this.files.prune();
  }

  async announceFile(cid: string, sizeBytes: number, mimeType: string | undefined, uploaderPub: string, keys: KeyPair): Promise<void> {
    return this.files.announce(cid, sizeBytes, mimeType, uploaderPub, keys);
  }

  async removeFileAnnouncement(cid: string, ownerPub: string, keys: KeyPair): Promise<void> {
    const timestamp = Date.now();
    const signature = this.signMsg(fileRemovePayload(cid, ownerPub, timestamp), keys);
    await this.files.forget(cid);
    this.trackedCids.delete(cid);
    this.net.deleteTrackedCid(cid);
    this.observed.forgetCid(cid);
    this.signals.forget(cid);
    const tombstone = { cid, uploaderPub: ownerPub, sizeBytes: 0, timestamp, removed: true, signature };
    this.net.publishFileAnnouncement(tombstone);
    this.emit('file:index-updated');
    // A withdrawal must be LEARNABLE from an archive, or a holder that missed
    // the tombstone keeps serving withdrawn content.
    void this.files.confirm(cid, true, () => this.net.publishFileAnnouncement(tombstone));
    this.broadcastStorageStats(ownerPub, keys).catch(() => {});
  }

  /** Return known provider smoke addresses for a specific CID, for targeted retrieval. */
  getCidSmokeAddrs(cid: string): string[] {
    return Array.from(this.observed.addrsFor(cid) ?? []);
  }

  /**
   * Retrieve a block, trying this CID's known holders first. Also the repair
   * trigger: a success is demand (may raise the target) and credits the server;
   * a failure means every known source failed, so re-place now.
   */
  async retrieve(cid: string, timeoutMs?: number): Promise<Uint8Array> {
    const start = Date.now();
    try {
      const data = await this.store.retrieve(cid, timeoutMs, this.getCidSmokeAddrs(cid));
      // Captured on the first line after the await and handed to the credit as
      // THIS read's server. ⚠ `lastServedBy` is still one field on SmokeStore,
      // so two reads settling in the same microtask turn can still swap it;
      // closing that needs `retrieve` to return its server (smoke-store.ts).
      const servedBy = this.store.lastServedBy;
      // Rate × service time = concurrency (Little's Law, custody.ts →
      // `concurrentReads`), which drives replication.
      this.signals.recordRead(cid, Date.now(), Date.now() - start);
      // Unawaited: keep it off the read path; the next receipt supersedes a lost one.
      void this.economy.creditServingPeer(cid, data.byteLength, Date.now() - start, servedBy);
      return data;
    } catch (err) {
      this.repairOnReadFailure(cid);
      throw err;
    }
  }

  /** Is this account registered as a storage provider (on any device)? */
  isServing(pub: string): boolean {
    const provider = this.ledger.storageProviders.get(pub);
    return !!provider && provider.capacityGB > 0;
  }

  /**
   * Registered as a provider, but on a DIFFERENT device. Custody is per-device,
   * so such an account is inert here — the UI must say so. Re-registering here
   * rebinds it (`createStorageRegister` stamps the current `getDeviceId()`).
   */
  registeredOnAnotherDevice(pub: string): boolean {
    const provider = this.ledger.storageProviders.get(pub);
    return !!provider && provider.capacityGB > 0 && !this.servesFromThisDevice(pub);
  }

  /** May THIS device act as this account's provider? Fails CLOSED (ownership.ts). */
  private servesFromThisDevice(pub: string): boolean {
    const provider = this.ledger.storageProviders.get(pub);
    if (!provider) return false;
    return servesFromThisDevice(provider, getDeviceId());
  }
}
