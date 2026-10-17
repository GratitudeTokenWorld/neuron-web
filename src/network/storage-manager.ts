/**
 * Decentralised Storage Manager
 *
 * Manages the lifecycle of NeuronChain's built-in storage ledger:
 *
 *   Providers register with a capacity (GB) via a storage-register block and
 *   announce where they can be reached with a signed, OFF-CHAIN presence beacon
 *   (routing only — it proves nothing about custody). Liveness is observed
 *   service: spot checks and reads feed `CustodyLiveness`. Payment is claimed
 *   in bulk by a `storage-settle` block carrying the reader-signed receipts it
 *   is priced from (content/read-receipts.ts, content/storage-settlement.ts).
 *
 *   When a user stores content, StorageManager selects up to 10 providers from
 *   the ledger (weighted random by capacityGB × score), publishes a cache request,
 *   and those providers fetch and cache the CID via smoke Http (HTTP over WebRTC).
 *
 *   Off-chain retrieval receipts (signed by the requesting peer) are collected
 *   and used to update latency and spot-check metrics in the provider's ledger
 *   profile. These affect the displayed score but never settlement validation.
 */

import { EventEmitter } from '../core/events';
import { EngineLedger } from '../ledger/engine-ledger';
import type { StorageProviderState as StorageProvider } from '../engine/content/provider-ledger';
import { Libp2pNetwork, FileIndexRecord } from './libp2p-network';
import { SmokeStore } from './smoke-store';
import { AccountBlock } from '../core/dag-block';
import { KeyPair } from '../core/crypto';
import { signStorageMsg, verifyStorageMsg, receiptSigningPayload, verifyReceipt } from './storage-signing';
import { getDeviceId, getCountryCode } from './node';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
// Timing comes from the engine, never from `core/dag-block`'s legacy copies of
// the same numbers: those are fixed at production values, so under the `fast`
// dev profile a timer here would run at production speed while the ledger ran
// compressed. Two clocks measuring the same thing is the bug this file has now
// hit in three different guises.
import { STORAGE_TICK_MS, STORAGE_EPOCH_MS, MAX_OFFLINE_MS } from '../engine/content/provider-ledger';
import {
  REDUNDANCY_TARGET, MAX_REPLICA_TARGET, MIN_REPLICAS, mayReleasePublisherCopy,
  CustodySignals, planRepair, planRejoin, pollIntervalMs, liveHolders,
} from '../engine/content/custody';
import { FailureCorrelation, inferDomains } from '../engine/content/failure-domain';
import { planBySaturation, DEFAULT_CONCURRENCY, type DeviceClass } from '../engine/content/device-capacity';
import { CalibrationRun, effectiveCapacity, LADDER } from '../engine/content/calibration';
import {
  ReaderReceiptBook, ReceiptLedger, receiptPayload, MAX_RECEIPTS_PER_SETTLEMENT,
  type SignedReceipt,
} from '../engine/content/read-receipts';
import { readCredit, DEFAULT_TAPER, readCreditWindowMs } from '../engine/content/read-credit';
import {
  settlementDue, settlementPeriodMs, publishRecordRoot, serviceRecordRoot, STORE_SERVE_RATIO,
  storedBytesOf, MIN_SETTLE_BYTES,
} from '../engine/content/storage-settlement';
import { PresenceStore, presencePayload, type SignedPresence } from '../engine/content/presence';
import type { Block as EngineBlock } from '../engine/core/block';

// Every cadence here is a FRACTION of the timing profile, not a wall-clock
// constant. Under the `fast` dev profile an epoch is 12 minutes, and a
// 30-minute poll would simply never fire inside one — the compressed profile
// would look broken while behaving correctly.
/** How often scores are re-emitted to the UI so time-based figures stay current. */
const statsRefreshMs = () => Math.max(5_000, STORAGE_EPOCH_MS / 48);   // 30 min at production timing
const spotCheckBaseMs = () => Math.max(10_000, STORAGE_EPOCH_MS / 24); // 1 h at production timing
const receiptWindowMs = () => STORAGE_EPOCH_MS;                // one epoch of rolling receipts

// REDUNDANCY_TARGET, MIN_REPLICAS and the repair rules live in
// engine/content/custody.ts — pure, and covered by tests, which this file is not.

export interface StorageReceipt {
  [key: string]: unknown;
  /** Provider that served the content */
  providerPub: string;
  /** Peer that retrieved and signed the receipt */
  requesterPub: string;
  cid: string;
  latencyMs: number;
  success: boolean;
  timestamp: number;
  /** ECDSA signature by requesterPub over canonical payload */
  signature: string;
  /** Smoke Hub address of the provider - other nodes use this for Http.fetch fallback */
  providerSmokeAddr?: string;
  /** 1-indexed response rank among all providers checked in this spot-check round (1 = fastest) */
  responseRank?: number;
  /** Total number of providers checked in this spot-check round */
  totalProviders?: number;
  /** Actual bytes stored by this provider after caching — lets other nodes update free-space stats immediately */
  actualStoredBytes?: number;
}

export interface CacheRequest {
  [key: string]: unknown;
  cid: string;
  /** Additional CIDs that must also be cached (e.g. contentCid inside a meta envelope) */
  additionalCids?: string[];
  /**
   * Holders with a LIVE lease that this CID already has. Providers reject the
   * request once it reaches `redundancyTarget`. Live, not merely confirmed:
   * a count that includes lapsed holders reports an object as replicated while
   * the first honest failure would take it below the threshold.
   */
  confirmedProviderCount?: number;
  /**
   * Assigned holders this CID is aiming for — `REDUNDANCY_TARGET`, plus a
   * sub-linear surplus if the owner is seeing real demand (custody.ts →
   * `replicaTarget`). Carried in the request rather than read from a local
   * constant because demand is observed by the OWNER; every other node sees a
   * different slice of it and would compute a different target for the same
   * object. Receivers clamp it to MAX_REPLICA_TARGET — it is a number an
   * attacker writes.
   */
  redundancyTarget?: number;
  /** Smoke addresses of providers that already confirmed holding this CID — new providers use these as fallback fetch sources if the uploader is unavailable */
  confirmedProviderSmokeAddrs?: string[];
  /** Public keys of providers selected to cache this CID */
  targetProviders: string[];
  uploaderPub: string;
  /** Smoke Hub address of the uploader - providers use Http.fetch to pull blocks via WebRTC */
  uploaderSmokeAddr?: string;
  timestamp: number;
  signature: string;
}

export interface DeleteRequest {
  /** All CIDs to delete (meta + content) */
  cids: string[];
  ownerPub: string;
  timestamp: number;
  /** ECDSA signature by ownerPub over `delete:<cids.join(',')>:<ownerPub>:<timestamp>` */
  signature: string;
}

export interface ReplaceRequest {
  [key: string]: unknown;
  /** Primary old CID being replaced */
  oldCid: string;
  /** Additional old CIDs to drop (e.g. old inner contentCid) */
  oldAdditionalCids?: string[];
  /** New primary CID to cache */
  newCid: string;
  /** Additional new CIDs to cache (e.g. new inner contentCid) */
  newAdditionalCids?: string[];
  ownerPub: string;
  /** Smoke Hub address of the owner - providers use this to fetch new blocks via WebRTC */
  uploaderSmokeAddr?: string;
  timestamp: number;
  /** ECDSA signature by ownerPub over `replace:<oldCid>:<newCid>:<ownerPub>:<timestamp>` */
  signature: string;
}

export class StorageManager extends EventEmitter {
  private ledger: EngineLedger;
  private net: Libp2pNetwork;
  private store: SmokeStore;
  private localKeys: Map<string, KeyPair>;
  private spotCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private retryInterval: ReturnType<typeof setInterval> | null = null;
  private statsRefreshInterval: ReturnType<typeof setInterval> | null = null;
  /**
   * CIDs whose bytes we published and have since handed over (see
   * `releasePublisherCopy`). In memory only: after a restart the blocks are
   * simply gone, so the push path below fails harmlessly and providers fall
   * back to fetching from the holders, which is the path that has to work
   * anyway.
   */
  private releasedCids = new Set<string>();
  /**
   * Ask the archives whether they hold a file record yet. Injected by `node.ts`
   * (which owns the relay bases) so this module keeps no transport knowledge.
   */
  private archiveProbe?: (cid: string) => Promise<{ present: boolean; removed: boolean }>;
  private reannounceInterval: ReturnType<typeof setInterval> | null = null;
  private reannounceDebounce: ReturnType<typeof setTimeout> | null = null;

  /** Rolling 24h receipts per provider (off-chain, in-memory only) */
  private receipts: Map<string, StorageReceipt[]> = new Map();

  /** CIDs we're tracking for redundancy: cid → { owner, confirmedProviders, additionalCids, lastDistributed } */
  private trackedCids: Map<string, { ownerPub: string; confirmedProviders: Set<string>; additionalCids: string[]; lastDistributed: number }> = new Map();

  /** Known providers for each CID (from receipts) - used for targeted retrieval */
  private cidToSmokeAddrs: Map<string, Set<string>> = new Map();

  /**
   * Own CID → holder → the address that holder gave in its OWN signed receipt
   * for that CID. How the owner reaches a holder it has not discovered yet
   * (another shard, discovery not refreshed) to prove custody before releasing
   * its copy. Bounded by own CIDs × their holders; entries for a CID this node
   * no longer tracks are dropped in `sweepObservations`.
   */
  private readonly holderAddrs = new Map<string, Map<string, string>>();

  /** CIDs that failed distribution (no providers at upload time): primaryCid → { ownerPub, additionalCids } */
  private pendingCids: Map<string, { ownerPub: string; additionalCids: string[] }> = new Map();

  /** How many re-replication cycles each CID has been stuck at the same confirmed count */
  private cidStuckCount: Map<string, number> = new Map();

  /**
   * Demand and per-holder failure evidence — the input to use-driven repair
   * (custody.ts). Deliberately in-memory: these are this node's own observations
   * of its own usage, which is what makes them unbiasable and bounded.
   */
  private readonly signals = new CustodySignals();
  /**
   * Observed co-failure between holders — how independence is actually judged.
   *
   * Fed from the spot checks and reads that already happen, so it costs nothing
   * extra. `deviceId` is only a hint to it: a self-assigned UUID cannot
   * establish that two replicas sit on different machines, but watching them
   * fail together can (failure-domain.ts).
   */
  private readonly failureCorrelation = new FailureCorrelation();

  /**
   * What this node has read from each provider — the attesting side.
   *
   * One book per local account, because a receipt is signed by a reader and
   * this browser may hold several.
   */
  private readonly readerBooks = new Map<string, ReaderReceiptBook>();

  /**
   * Reads of each CID by this node in the CURRENT credit window, for the
   * per-file taper.
   *
   * Two things here were defects, both fixed 2026-09-22, and both are pattern
   * repeats this codebase has paid for before:
   *
   * - **It was a lifetime counter.** After ~11 reads the taper pinned credit
   *   at zero for that CID *forever*, so an honest re-read a year later paid
   *   the provider nothing. Exactly the bug `custody.ts` fixed when demand went
   *   from a lifetime counter to a sliding window — a counter that only rises
   *   can never come back down.
   * - **Nothing removed an entry.** Keyed by CID, which an outsider chooses,
   *   so it grew with every distinct file this node ever read
   *   (ARCHITECTURE.md → *The invariant has two dimensions*). The sustained-load
   *   harness would have caught it, but this map was never made a subject.
   *
   * The window is `readCreditWindowMs`, which is derived from the store/serve
   * ratio rather than chosen — see that function for why it may not be
   * shortened.
   */
  private readsPerCid = new Map<string, number>();
  /** Start of the window `readsPerCid` counts within. */
  private readWindowStartedAt = Date.now();

  /**
   * Receipts OTHERS have handed us, waiting to be settled.
   *
   * Verified on arrival, so nothing unsigned is ever stored, and bounded by
   * distinct readers rather than by reads.
   */
  /**
   * Where providers say they can be reached — off-chain, replacing the
   * heartbeat block's only remaining job (`content/presence.ts`).
   */
  private readonly presence = new PresenceStore();

  private readonly inboundReceipts = new ReceiptLedger();
  private readonly pendingEnvelopes = new Map<string, SignedReceipt>();
  /**
   * Per-provider calibration evidence, from probes WE performed.
   *
   * Our own measurements only — a provider's opinion of its own speed is the
   * self-report this replaces. Bounded by the provider set and cleared with it.
   */
  private readonly calibrations = new Map<string, CalibrationRun>();
  private readonly calibratedAt = new Map<string, number>();
  /**
   * How long a calibration stands before it is an assumption again. Derived
   * from the storage tick so it compresses with `STORAGE_TIMING`; a laptop that
   * moves from ethernet to a train has a different capacity within the hour.
   */
  private calibrationTtlMs(): number { return STORAGE_TICK_MS * 6; }

  /**
   * Concurrent reads a provider can serve, measured where possible.
   *
   * Mandatory calibration (Lucian, 2026-09-22) is enforced HERE rather than in
   * `validate()`: an uncalibrated provider is credited the smallest rung
   * whatever it declared, so it may still register, hold replicas and count
   * toward the durability floor — Principle 1 — while the network refuses to
   * plan bandwidth against a number nobody verified. Putting the requirement in
   * consensus would reject existing register blocks mid-chain and strand every
   * block behind them, for a rule that is a local planning decision and needs
   * no agreement at all.
   */
  private holderCapacity(pub: string, now = Date.now()): number {
    const provider = this.providerOf(pub);
    const declaredClass = provider?.deviceClass as DeviceClass | undefined;
    const declared = provider?.declaredConcurrency
      ?? (declaredClass ? DEFAULT_CONCURRENCY[declaredClass] : undefined);
    const run = this.calibrations.get(pub);
    return effectiveCapacity({
      measured: run?.analyze(),
      measuredAt: this.calibratedAt.get(pub) ?? 0,
      declared,
      now,
      ttlMs: this.calibrationTtlMs(),
      requireMeasured: true,
    }).capacity;
  }

  /**
   * How many holders this CID should have.
   *
   * Saturation first (device-capacity.ts): the holders' MEASURED aggregate
   * capacity against observed concurrent demand, which is the quantity that
   * actually decides whether a reader waits. The read-rate curve survives only
   * as the fallback for when there is no capacity evidence yet — it maps a rate
   * to a holder count through a curve calibrated on nothing, which is exactly
   * what calibration exists to retire.
   */
  private targetFor(cid: string, holders: Iterable<string>, now: number): number {
    const live = liveHolders(holders, pub => this.ledger.isProviderLive(pub, now));
    const capacities = live.map(pub => this.holderCapacity(pub, now));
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
   * Drop calibration and co-failure history for providers that no longer
   * exist.
   *
   * Both maps are keyed by a provider public key, and anyone may register as a
   * provider — so the key is chosen by an outsider and the maps grow with
   * everyone who ever appeared. That is the shape SCREENING.md → 1 is about,
   * and it was written into the code that measures capacity while the same
   * document was being edited. Every keyed structure that outlives a request
   * names what removes an entry, or it is an attack surface rather than a
   * cache.
   */
  /**
   * Start a fresh per-file credit window once the old one has elapsed.
   *
   * Replace, don't accumulate: the whole map is dropped rather than decayed,
   * because the rule is "one paid read per file per window" and a window that
   * carries residue is not a window. Dropping it is also what bounds the map —
   * the remover SCREENING.md → 1 asks every keyed structure to name.
   */
  private rollReadWindow(now: number = Date.now()): void {
    const windowMs = readCreditWindowMs(settlementPeriodMs(STORAGE_EPOCH_MS), STORE_SERVE_RATIO);
    if (now - this.readWindowStartedAt < windowMs) return;
    if (this.readsPerCid.size > 0) {
      console.log(`[StorageManager] read-credit window rolled; cleared ${this.readsPerCid.size} CID counter(s)`);
    }
    this.readsPerCid = new Map();
    this.readWindowStartedAt = now;
  }

  private sweepProviderState(): void {
    this.rollReadWindow();
    const known = this.ledger.storageProviders;
    let dropped = 0;
    for (const pub of [...this.calibrations.keys()]) {
      if (known.has(pub)) continue;
      this.calibrations.delete(pub);
      this.calibratedAt.delete(pub);
      this.failureCorrelation.forget(pub);
      dropped++;
    }
    if (dropped > 0) {
      // Say why, rather than returning silently (SCREENING.md → 2).
      console.log(`[StorageManager] Swept calibration/co-failure history for ${dropped} departed provider(s)`);
      this.domainCache = undefined;
    }
  }

  /**
   * Sign a read receipt for the peer that just served us, and hand it over.
   *
   * The per-file taper is applied HERE, by the reader, because the reader is
   * the only party that knows how often it has fetched this file
   * (`content/read-credit.ts`). A repeat inside the cache window credits
   * nothing and produces no receipt at all.
   */
  private async creditServingPeer(cid: string, bytes: number, latencyMs: number): Promise<void> {
    const peer = this.store.lastServedBy;
    if (!peer) return;                              // served from our own disk
    const provider = this.providerBySmokeAddr(peer);
    if (!provider) return;                          // not a registered provider
    // A read is the cheapest custody proof there is — it was going to happen
    // anyway, and the bytes hashed to the CID or `retrieve` would have thrown.
    this.ledger.providerLedger.liveness.record(provider, true);

    this.rollReadWindow();
    const nth = (this.readsPerCid.get(cid) ?? 0) + 1;
    this.readsPerCid.set(cid, nth);
    const credited = Math.round(bytes * readCredit(nth, DEFAULT_TAPER));
    if (credited <= 0) return;                      // tapered out — nothing owed

    for (const [pub, keys] of this.localKeys) {
      if (pub === provider) continue;               // never vouch for ourselves
      let book = this.readerBooks.get(pub);
      if (!book) { book = new ReaderReceiptBook(pub); this.readerBooks.set(pub, book); }
      const receipt = book.record({ provider, creditedBytes: credited, latencyMs });
      if (!receipt) continue;
      const envelope: SignedReceipt = {
        receipt,
        signature: this.signMsg(receiptPayload(receipt), keys),
      };
      await this.store.sendReadReceipt(peer, envelope).catch(err => {
        // Say why. A silent failure here is indistinguishable from a provider
        // that never served anyone.
        console.warn(`[StorageManager] read receipt to ${peer.slice(0, 12)}… not delivered:`,
          err instanceof Error ? err.message : String(err));
      });
      break;                                        // one reader identity is enough
    }
  }

  /**
   * Settle, if this account's slot has come round and there is enough owed.
   *
   * Rides the spot-check timer rather than owning one, for the same reason
   * calibration does: that cadence already scales with population and jitters,
   * and a settlement that fires on a fixed wall-clock would put the whole
   * network's traffic in the same minute.
   */
  private async settleIfDue(): Promise<void> {
    if (!this.started) return;
    const now = Date.now();
    const periodMs = settlementPeriodMs(STORAGE_EPOCH_MS);

    for (const [pub, keys] of this.localKeys) {
      const provider = this.ledger.storageProviders.get(pub);
      if (!provider || provider.capacityGB === 0) continue;

      const envelopes = this.settlementReceipts();
      if (envelopes.length === 0) continue;
      const pendingBytes = this.inboundReceipts.earnings(pub).payableBytes;

      const due = settlementDue({
        accountId: pub, now, periodMs,
        lastSettledPeriod: provider.lastSettledPeriod ?? -1,
        pendingBytes,
      });
      if (!due.due) continue;

      // The two roots: what we store, and what we have served. Both are
      // commitments to records that live off-chain, so the block stays one
      // block whatever they contain.
      const own = this.ownFileRecords();
      const roots = {
        publishRoot: publishRecordRoot(own),
        serviceRoot: serviceRecordRoot(this.ledger.providerLedger.settledFor(pub)),
        // What this account STORES, which is what the settlement burns. Taken
        // from the same records the publishRoot commits to, so the figure a
        // validator re-derives is the figure that was signed.
        storedBytes: storedBytesOf(own),
      };

      const res = await this.ledger.createStorageSettle(pub, keys, envelopes, due.periodIndex, roots);
      if (res.error) {
        // Say why: a settlement that silently does not happen is
        // indistinguishable from a provider nobody read from.
        console.warn(`[StorageManager] settlement for ${pub.slice(0, 12)}… refused: ${res.error}`);
        continue;
      }
      console.log(`[StorageManager] Settled period ${due.periodIndex} for ${pub.slice(0, 12)}…: `
        + `${envelopes.length} reader receipt(s), +${res.block?.amount ?? 0n}`);
      // Settled receipts have moved the baselines, so the pending set is spent.
      this.pendingEnvelopes.clear();
    }
  }

  /** This node's own published files, for the publish record. */
  private ownFileRecords(): Array<{ cid: string; sizeBytes: number }> {
    const out: Array<{ cid: string; sizeBytes: number }> = [];
    // The file index already holds own-file records with their sizes
    // (`content/file-index.ts` keeps ours only), so the publish record is a
    // projection of it rather than a second source of truth that could drift.
    for (const rec of this.fileIndex.values()) {
      if (!this.localKeys.has(rec.uploaderPub)) continue;
      out.push({ cid: rec.cid, sizeBytes: rec.sizeBytes ?? 0 });
    }
    return out;
  }

  /** Which registered provider is behind a smoke address. */
  private providerBySmokeAddr(addr: string): string | undefined {
    for (const p of this.ledger.storageProviders.values()) {
      if (p.smokeAddr === addr) return p.pub;
    }
    return undefined;
  }

  /**
   * A reader handed us a receipt. Verify it now, store it if it supersedes.
   *
   * Verified on arrival rather than at settlement so nothing unsigned is ever
   * held, and so a forged one is rejected while the sender is still around to
   * be told.
   */
  private acceptReadReceipt(raw: unknown): void {
    const env = raw as SignedReceipt | undefined;
    if (!env?.receipt || typeof env.signature !== 'string') return;
    const err = this.inboundReceipts.record(env.receipt, r =>
      this.verifyMsg(env.signature, receiptPayload(r), r.reader));
    if (err) {
      console.warn(`[StorageManager] read receipt refused: ${err}`);
      return;
    }
    this.pendingEnvelopes.set(`${env.receipt.reader}`, env);
  }

  /**
   * The receipts to put in the next settlement block, newest per reader.
   *
   * Capped at `MAX_RECEIPTS_PER_SETTLEMENT`; the rest roll over, since a
   * reader's baseline only moves when it is actually settled.
   */
  settlementReceipts(): SignedReceipt[] {
    return [...this.pendingEnvelopes.values()].slice(0, MAX_RECEIPTS_PER_SETTLEMENT);
  }

  /**
   * Announce where this provider can be reached.
   *
   * Replaces the heartbeat block's last remaining job, and the old "stats"
   * message that abused the receipt shape (`cid: pub, providerPub: pub,
   * requesterPub: pub`) to carry something that was not a receipt.
   *
   * Off-chain by design: an address is ephemeral and wrong the moment a
   * provider reconnects, so putting it on a permanent chain cost 2,555 blocks
   * a year to distribute a string that changes.
   */
  async broadcastStorageStats(pub: string, keys: KeyPair): Promise<void> {
    if (!this.store.isStarted() || !this.net.running) return;
    const actualBytes = await this.store.storageUsedBytes();
    const provider = this.ledger.storageProviders.get(pub);
    if (provider) provider.lastActualStoredBytes = actualBytes;
    const beacon = {
      pub,
      smokeAddr: await this.store.getSmokeHostname(),
      countryCode: provider?.countryCode,
      capacityGB: provider?.capacityGB,
      storedBytes: actualBytes,
      ts: Date.now(),
    };
    const envelope: SignedPresence = { beacon, signature: this.signMsg(presencePayload(beacon), keys) };
    this.net.publishStorageReceipt(envelope as unknown as Record<string, unknown>);
  }

  /**
   * A provider announced itself. Verify, store, apply the routing details.
   *
   * Nothing here touches custody or payment: a beacon says "I am reachable",
   * which is exactly what a provider holding nothing would also say.
   */
  private acceptPresence(raw: unknown): boolean {
    const env = raw as SignedPresence | undefined;
    if (!env?.beacon?.pub || typeof env.signature !== 'string') return false;
    const err = this.presence.record(
      env,
      (payload, sig, pub) => this.verifyMsg(sig, payload, pub),
      Date.now(),
      60_000,
    );
    if (err) {
      console.warn(`[StorageManager] ${err}`);
      return true;   // handled, just refused
    }
    // Any provider we know of — including one only DISCOVERED via GET /providers,
    // i.e. on another shard, which is almost every provider. Until 2026-09-26
    // this looked only at chains this node holds, so a cross-shard holder never
    // got an address: the uploader could not spot-check it or prove custody,
    // and never released its own copy (T9 step 3, a regression from the
    // heartbeat deletion, when discovery stopped carrying the address).
    const p = this.ledger.providerLedger.get(env.beacon.pub);
    if (p) {
      // A changed address is the signal that a provider is reachable again
      // after a relay reconnect — the job the heartbeat block's
      // `storage:heartbeat` event used to do. Retry what was stuck on it now,
      // rather than after the backoff, because the retry finally has a chance.
      if (env.beacon.smokeAddr && env.beacon.smokeAddr !== p.smokeAddr) {
        p.smokeAddr = env.beacon.smokeAddr;
        this.onProviderReachable();
      }
      if (env.beacon.countryCode) p.countryCode = env.beacon.countryCode;
      // Self-reported, kept for display only — it meters nothing.
      if (typeof env.beacon.storedBytes === 'number') p.lastActualStoredBytes = env.beacon.storedBytes;
    }
    return true;
  }

  /**
   * Retire per-counterparty state nobody can still need. Every structure here
   * is keyed by a party an outsider chooses, so each needs a remover
   * (SCREENING.md → 1). All four had a tested `sweep()` and no production caller
   * until 2026-09-26, so each grew for as long as the tab stayed open.
   */
  private sweepObservations(now: number): void {
    // A beacon older than one lease cannot be dialled with any confidence.
    this.presence.sweep(now, MAX_OFFLINE_MS);
    // Two leases of silence: the provider is long past counting, and forgetting
    // it cannot revive it — a re-noted registration starts from its chain time.
    this.ledger.providerLedger.liveness.sweep(now, 2 * MAX_OFFLINE_MS);
    // Receipts: quiet for a whole settlement period AND owing less than a
    // settlement is worth. Anything still payable is kept.
    const period = settlementPeriodMs(STORAGE_EPOCH_MS);
    this.inboundReceipts.sweep(now, period, MIN_SETTLE_BYTES);
    for (const book of this.readerBooks.values()) book.sweep(now, period);
    for (const cid of [...this.holderAddrs.keys()]) {
      if (!this.trackedCids.has(cid)) this.holderAddrs.delete(cid);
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

  /** Record one probe of a provider — the prober side of calibration. */
  private recordProbe(pub: string, level: number, ok: boolean, latencyMs: number): void {
    let run = this.calibrations.get(pub);
    if (!run) { run = new CalibrationRun(); this.calibrations.set(pub, run); }
    run.add({ level, size: 'small', ok, latencyMs, prober: this.localPubForProbes() });
    this.calibratedAt.set(pub, Date.now());
  }

  /**
   * Walk the concurrency ladder against one provider and record what happened.
   *
   * This is the prober half of calibration: issue N simultaneous fetches of
   * content the provider is supposed to hold, time every one, and stop at the
   * first rung that degrades. The knee is that provider's measured capacity
   * (`content/calibration.ts`).
   *
   * Three properties that are deliberate rather than incidental:
   *
   * - **It probes a provider of content we already care about**, using a CID it
   *   already holds, so it needs no new message type and cannot be aimed at a
   *   third party. "Everybody fetch from that address" would be a reflected DoS
   *   with the network as amplifier.
   * - **It stops at the first degraded rung.** The cost of the probe is the
   *   thing being measured, so running the whole ladder against a node that
   *   fell over at 2 would be a small denial of service dressed as diligence.
   * - **The numbers are ours.** We timed these fetches; the provider is not
   *   consulted about its own speed, which is the self-report this replaces.
   */
  async calibrateProvider(pub: string, cid: string, maxLevel = 16): Promise<void> {
    const provider = this.providerOf(pub);
    if (!provider?.smokeAddr) return;
    for (const level of LADDER) {
      if (level > maxLevel) break;
      const results = await Promise.allSettled(
        Array.from({ length: level }, async () => {
          const t0 = Date.now();
          await this.store.fetchBlockFromProvider(provider.smokeAddr!, cid, 8_000);
          return Date.now() - t0;
        }),
      );
      let failures = 0;
      for (const r of results) {
        if (r.status === 'fulfilled') this.recordProbe(pub, level, true, r.value);
        else { this.recordProbe(pub, level, false, 9999); failures++; }
      }
      // Degraded — stop climbing. Continuing would measure how hard we can
      // push a node that has already said no.
      if (failures / level > 0.1) break;
    }
    const result = this.calibrations.get(pub)?.analyze();
    if (result) {
      console.log(`[StorageManager] Calibrated ${pub.slice(0, 12)}…: ${result.reason} `
        + `(${result.samples} sample(s), ${result.distinctProbers} prober(s), `
        + `${result.confident ? 'confident' : 'NOT confident — needs more probers'})`);
    }
  }

  /** Our identity as a prober, so samples carry who measured them. */
  private localPubForProbes(): string {
    return [...this.localKeys.keys()][0] ?? 'self';
  }

  /** Primary CIDs currently being cached — prevents concurrent duplicate downloads */
  private cachingInProgress = new Set<string>();

  /**
   * File records for the files this node OWNS. Not a network index.
   *
   * It used to be one: every node subscribed to a global `files` topic, ingested
   * every announcement on the network and persisted the lot to IndexedDB —
   * `O(total files)` per node, the same violation as G1's `accounts` topic and
   * G3's `keyblobs` topic, and the last one left in storage. Announcements still
   * gossip (that is how archives learn them), but a client no longer *keeps*
   * other people's: it holds its own, which is bounded by its own behaviour, and
   * ASKS the archives for anything else (`GET /files`, verified client-side —
   * `node.lookupFiles`). See engine/content/file-index.ts.
   */
  private fileIndex: Map<string, FileIndexRecord> = new Map();

  private started = false;
  /** Wall-clock time this manager started, used to grace-skip the lease filter
   *  until at least one storage tick has had time to refresh our view of peers. */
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
  }

  /** Wire the archive query used to confirm announcements actually landed. */
  setArchiveProbe(probe: (cid: string) => Promise<{ present: boolean; removed: boolean }>): void {
    this.archiveProbe = probe;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    // Tell the store which peers are registered providers, so `retrieve` can
    // try the cache mesh before billing custody (SmokeStore → two-stage fetch).
    // The store has no ledger and must not grow one, so the classifier is
    // injected rather than looked up there.
    this.store.setProviderClassifier((addr) => !!this.providerBySmokeAddr(addr));
    if (this.started) return;
    this.started = true;
    this.startedAt = Date.now();

    // When a block arrives via push (POST from uploader), write the cached marker and
    // publish a StorageReceipt immediately — without waiting for the CacheRequest pull.
    // This is the critical path for mobile uploaders behind strict NAT: outbound WebRTC
    // (mobile→desktop) succeeds, so the push delivers the block; the pull model fails.
    this.store.setBlockPushHandler((cid, uploaderPub) => {
      // Same fail-closed rule as every other write path: accepting a pushed
      // block makes this device a holder and publishes a receipt saying so, and
      // a device that is not the registered one must not claim custody.
      const myProviderPub = Array.from(this.localKeys.keys())
        .find(pub => this.servesFromThisDevice(pub));
      if (!myProviderPub) return;
      const keys = this.localKeys.get(myProviderPub);
      if (!keys || !this.net.running) return;

      // Fire-and-forget async work (handler must be sync)
      (async () => {
        try {
          await this.store.markCached(cid, uploaderPub);
          const updatedStoredBytes = await this.store.storageUsedBytes();
          const provider = this.ledger.storageProviders.get(myProviderPub);
          if (provider) provider.lastActualStoredBytes = updatedStoredBytes;

          const providerSmokeAddr = await this.store.getSmokeHostname();
          const unsigned = {
            providerPub: myProviderPub, requesterPub: myProviderPub,
            cid, latencyMs: 0, success: true, timestamp: Date.now(),
          };
          const receipt: StorageReceipt = {
            ...unsigned,
            signature: this.signMsg(receiptSigningPayload(unsigned), keys),
            providerSmokeAddr, actualStoredBytes: updatedStoredBytes,
          };
          this.net.publishStorageReceipt(receipt);
          console.log(`[StorageManager] Push-received ${cid.slice(0, 16)}… — receipt published`);
          this.emit('storage:cached', { pub: myProviderPub, cid });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[StorageManager] Push-receive handler failed for ${cid.slice(0, 16)}…: ${msg}`);
        }
      })();
    });

    // P7: load persisted trackedCids from IDB so redundancy checks survive restarts
    const persisted = await this.net.loadTrackedCids();
    for (const rec of persisted) {
      this.trackedCids.set(rec.cid, {
        ownerPub: rec.ownerPub,
        confirmedProviders: new Set(rec.confirmedProviders),
        additionalCids: rec.additionalCids,
        lastDistributed: rec.lastDistributed,
      });
    }

    // Watch for incoming cache requests from other nodes.
    // Every node - not just providers - registers the uploader's smoke address so
    // retrieve() can fetch directly from the uploader via WebRTC if needed.
    this.net.watchCacheRequests(async (req) => {
      const r = req as unknown as CacheRequest;
      if (r.uploaderSmokeAddr) this.store.addPeerFallback(r.uploaderSmokeAddr);
      await this.handleCacheRequest(r);
    });

    // Watch for retrieval receipts from peers
    // Read receipts arrive point to point on the smoke channel, not by gossip.
    this.store.onReadReceipt = (env) => this.acceptReadReceipt(env);
    this.net.watchStorageReceipts((msg) => {
      // Presence beacons and cache receipts share this channel. Presence is
      // tried first and claims the message if it is one.
      if (this.acceptPresence(msg)) return;
      this.handleGossipReceipt(msg as unknown as StorageReceipt);
    });

    // Watch for content delete requests - any node that holds the blocks drops them
    this.net.watchDeleteRequests(async (req) => {
      await this.handleDeleteRequest(req as unknown as DeleteRequest);
    });

    // Watch for content replace requests - providers holding old content swap to the new version
    this.net.watchReplaceRequests(async (req) => {
      await this.handleReplaceRequest(req as unknown as ReplaceRequest);
    });

    // Load persisted file index from IDB
    const persistedIndex = await this.net.loadFileIndex();
    for (const rec of persistedIndex) this.fileIndex.set(rec.cid, rec);

    // File announcements are still published — that is how the archives learn
    // them — but a client only KEEPS records for its own files. Ingesting every
    // other account's was `O(total files)` per node; a withdrawal of somebody
    // else's file is likewise not this node's business to remember. Anything
    // beyond our own is asked for on demand (`node.lookupFiles`).
    this.net.watchFileAnnouncements((ann) => {
      const a = ann as unknown as FileIndexRecord & { removed?: boolean };
      if (!this.localKeys.has(a.uploaderPub)) return;
      if (a.removed) {
        this.fileIndex.delete(a.cid);
        this.net.deleteFileIndexRecord(a.cid);
      } else {
        const record: FileIndexRecord = { cid: a.cid, sizeBytes: a.sizeBytes, mimeType: a.mimeType, timestamp: a.timestamp, uploaderPub: a.uploaderPub };
        this.fileIndex.set(record.cid, record);
        this.net.saveFileIndexRecord(record);
      }
      this.emit('file:index-updated');
    });

    // Kick off country-code lookup early so it's ready before the first presence beacon.
    getCountryCode().catch(() => {});

    // Re-announce own tracked files after mesh forms so late joiners get the index
    setTimeout(() => this.reannounceTrackedFiles(), 5_000);

    // On restart, announce presence (address + live storage stats) at once, so
    // peers can route to us and price free space without waiting for a trigger.
    setTimeout(async () => {
      for (const [pub, keys] of this.localKeys) {
        const provider = this.ledger.storageProviders.get(pub);
        if (!provider || provider.capacityGB === 0) continue;
        await this.broadcastStorageStats(pub, keys).catch(() => {});
      }
    }, 5_000);

    // Re-announce file index whenever a new peer connects so late-joining nodes
    // build their index without waiting for the next node restart.
    this.net.on('peer:connected', () => {
      if (this.reannounceDebounce) clearTimeout(this.reannounceDebounce);
      this.reannounceDebounce = setTimeout(() => this.reannounceTrackedFiles(), 3_000);
    });

    // When circuit-relay addresses first become available, re-trigger distribution
    // for any CIDs that were published before the relay was established. Providers
    // couldn't reach the uploader via WebRTC until the relay reservation completed.
    // Also reset stuck-count backoff so files that accumulated retries before the relay
    // was ready get retried promptly instead of waiting up to 5 minutes.
    this.net.on('relay:addresses-ready', () => {
      this.cidStuckCount.clear();
      setTimeout(() => this.retryUnconfirmedDistributions(), 3_000);
    });

    // Retry pending CIDs whenever a new provider registers (covers the case where
    // files were uploaded before any provider was available).
    this.ledger.on('storage:registered', () => {
      setTimeout(() => this.retryPendingDistributions(), 2_000);
    });

    // "A provider is reachable again" now arrives as a presence beacon with a
    // new address — see acceptPresence → onProviderReachable.

    // Retry all unconfirmed distributions every 30s. Covers the case where the
    // GossipSub mesh wasn't fully formed when the cache request was first published
    // (fire-and-forget messages are lost if no peers were in the mesh at that moment).
    this.retryInterval = setInterval(() => this.retryUnconfirmedDistributions(), 30_000);

    // Spot checks reschedule themselves at a population-scaled, jittered cadence
    // rather than on a fixed timer — see scheduleNextSpotCheck.
    this.scheduleNextSpotCheck();

    // Re-emit every 30 min so time-based figures (lease state, "seen … ago")
    // stay current without waiting for an event to arrive.
    this.statsRefreshInterval = setInterval(() => {
      this.sweepObservations(Date.now());
      this.emit('storage:providers-updated');
    }, statsRefreshMs());

    // Periodically re-announce own files so any peer that missed the original gossip
    // receives it without needing a page reload or reconnect.
    this.reannounceInterval = setInterval(() => this.reannounceTrackedFiles(), 5 * 60 * 1000);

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
    this.cidToSmokeAddrs.clear();
    this.cidStuckCount.clear();
    this.receipts.clear();
    this.fileIndex.clear();
    this.signals.clear();
  }

  // ── Message signing ───────────────────────────────────────────────────────
  //
  // Storage gossip is signed with the ENGINE key, verified against the account's
  // engine id — the `026ed9e5…` compressed-hex pub that is the account's actual
  // identity everywhere else in the system.
  //
  // It used to use the app's `signData`/`verifySignature`, whose verifier
  // imports the pub as a base64 JWK. Once accounts moved onto the engine, every
  // `uploaderPub`/`ownerPub`/`providerPub` on the wire became engine hex, and
  // `atob(hex)` cannot yield a JWK — so EVERY signed storage message failed
  // verification, silently, in a `catch` that returned "invalid signature".
  //
  // What that actually broke: providers rejected every CacheRequest, so no
  // content was ever distributed to anyone; relays rejected every file
  // announcement, so the file index stayed empty; and nodes rejected every
  // receipt, so latency and spot-check never left "—". Found 2026-08-16 while
  // Lucian was asking why a 101 MB upload never reached the second device.
  //
  // The signature itself was always fine: the app and engine keys are the same
  // P-256 scalar and signatures interoperate in both directions
  // (`key-bridge.test.ts`). Only the key FORMAT the verifier was handed was
  // wrong, which is why nothing threw — it just never matched.

  /** @see network/storage-signing — one definition, so signer and verifier cannot drift. */
  private signMsg(payload: string, keys: KeyPair): string {
    return signStorageMsg(payload, keys);
  }

  private verifyMsg(signature: unknown, payload: string, enginePub: string): boolean {
    return verifyStorageMsg(signature, payload, enginePub);
  }

  // ── Custody: who counts, and what to do about it ──────────────────────────

  /**
   * Holders of a CID whose custody lease is live.
   *
   * The ONLY count allowed to satisfy a redundancy target. `confirmedProviders`
   * accumulates everyone who ever confirmed holding the CID, and a provider that
   * stopped renewing its lease half a day ago is still in there — counting it
   * reports the object as replicated while the network has already re-homed its
   * share, so the first real failure drops below the threshold that was supposedly
   * met. See ARCHITECTURE.md → "Only verified-live replicas count toward the target".
   */
  private liveHolderCount(confirmed: Iterable<string>, now = Date.now()): number {
    const live = liveHolders(confirmed, pub => this.ledger.isProviderLive(pub, now));
    // Counted by FAILURE DOMAIN, not by key (Lucian, 2026-09-22): "two accounts
    // on one machine must not count as separate replicas". Counting keys here
    // while `planRepair` counts domains would be the classic split — two things
    // measuring different things, one of them reporting a redundancy the other
    // knows is fictional.
    const domain = this.domainOf(live);
    return new Set(live.map(domain)).size;
  }

  /**
   * The independent-failure domain a provider belongs to.
   *
   * `deviceId` is what we can observe today: it already distinguishes machines
   * for custody and settlement purposes, so two accounts registered from one
   * browser share it. Falls back to the pub when a provider registered without
   * one — old registrations carry no deviceId, and treating an absent id as a
   * shared domain would collapse every legacy provider into a single slot and
   * destroy real redundancy.
   *
   * **Known ceiling, stated rather than implied:** this catches two accounts on
   * one machine. It does NOT catch one operator running many machines, nor a
   * hundred VMs in one datacentre — those are the same failure domain and look
   * entirely independent from here. Closing that needs evidence we do not
   * collect (ASN, network topology, attested hardware), so it is a real residual
   * risk, not a solved problem.
   */
  /**
   * One provider by key. `storageProviders` is already a Map, so the `.find()`
   * this replaced was a linear scan over the whole fleet — run once per holder,
   * inside a loop over every tracked CID, i.e. O(cids x holders x providers) per
   * repair cycle. An O(N) path reintroduced by convenience, which is exactly
   * what SCREENING.md → 9 is about.
   */
  private providerOf(pub: string): StorageProvider | undefined {
    // Held chain first, else what discovery taught us — the same record every
    // selection and liveness question already reads (ProviderLedger.get).
    return this.ledger.providerLedger.get(pub);
  }

  /**
   * Re-apply the freshest beacon we hold to every known provider.
   *
   * Discovery replaces its records wholesale on each refresh
   * (`ProviderLedger.setDiscovered`), and a discovered record starts with no
   * address, since addresses are off-chain. Without this, every refresh erased
   * the addresses presence had supplied. Routing only: nothing here renews a
   * lease or counts a holder.
   */
  applyKnownPresence(now: number = Date.now()): void {
    for (const p of this.ledger.providerLedger.allProviders()) {
      const b = this.presence.get(p.pub, now, MAX_OFFLINE_MS);
      if (!b) continue;
      if (b.smokeAddr) p.smokeAddr = b.smokeAddr;
      if (b.countryCode) p.countryCode = b.countryCode;
      if (typeof b.storedBytes === 'number') p.lastActualStoredBytes = b.storedBytes;
    }
  }

  private providerDomain(pub: string): string {
    const p = this.providerOf(pub);
    return p?.deviceId ? `dev:${p.deviceId}` : `pub:${pub}`;
  }

  /**
   * Group a set of providers into inferred failure domains.
   *
   * The self-asserted `deviceId` can only MERGE holders here; it can never
   * split them, because claiming to be a separate machine is free. What
   * separates them is observed co-failure — two holders that go down together
   * count once, however distinct their identifiers (failure-domain.ts).
   */
  private domainCache?: { map: Map<string, string>; at: number };

  /**
   * Domain inference is CACHED node-wide, not computed per CID.
   *
   * The first version called `inferDomains` on every `liveHolderCount` — eleven
   * call sites, several inside a loop over every tracked CID — and the sweep is
   * quadratic in holders with failure history. Measured at 41 ms a call for 240
   * such holders, which a thousand tracked CIDs would turn into 41 seconds of
   * arithmetic per repair cycle. That is an O(N) path reintroduced for
   * convenience inside the code written to police them.
   *
   * Caching is safe because of what is being measured: co-failure accumulates
   * over a retention window of a week, so the answer cannot change materially
   * between refreshes. Recomputing it per CID was never buying freshness, only
   * cost.
   */
  private domainOf(pubs: Iterable<string>): (pub: string) => string {
    const now = Date.now();
    const ttl = STORAGE_TICK_MS / 4;
    if (!this.domainCache || now - this.domainCache.at > ttl) {
      // Inferred over everyone we know about, once, rather than over each CID's
      // holders separately — the union is what the cache is for.
      this.domainCache = {
        at: now,
        map: inferDomains({
          holders: [...this.ledger.storageProviders.keys()],
          correlation: this.failureCorrelation,
          declared: pub => {
            const p = this.providerOf(pub);
            return p?.deviceId ? `dev:${p.deviceId}` : undefined;
          },
        }),
      };
    }
    const map = this.domainCache.map;
    // `pubs` is accepted so callers read naturally and so a holder we have no
    // record of still gets a stable identity of its own.
    void pubs;
    return pub => map.get(pub) ?? this.providerDomain(pub);
  }

  /**
   * Repair driven by a failed read, not by a watcher.
   *
   * Continuous monitoring of every holder costs `O(watchers × watched)`;
   * noticing at the moment a fetch fails costs `O(actual use)` and finds exactly
   * the failures a reader cares about (ARCHITECTURE.md → Fan-IN, principle 3).
   *
   * Two different nodes can be here. The OWNER holds the bytes and can re-place
   * them, so it clears the backoff and re-replicates immediately. A reader holds
   * nothing and cannot repair anything — what it can do is stop routing to a
   * source that just failed it, which is the other half of verifying on use.
   */
  /**
   * A read failed somewhere other than `retrieve()` — treat it as one.
   *
   * The UI checks availability BEFORE retrieving, and when that check comes
   * back empty it renders "Content not found" and returns. That early exit is
   * the exact moment repair is wanted — a read that found nothing is the
   * cheapest possible evidence that every holder we knew is unreachable — and
   * because it never reached `retrieve()`, repair was never triggered. The
   * owner was left looking at "not found" while the one node able to re-place
   * the content did nothing about it.
   */
  reportReadFailure(cid: string): void {
    this.repairOnReadFailure(cid);
  }

  private repairOnReadFailure(cid: string): void {
    this.cidToSmokeAddrs.delete(cid);        // every known source failed; re-learn them

    // Say why, always. A silent return here is indistinguishable from "the
    // read never happened", and telling those apart is what the last three
    // debugging rounds in this file were actually spent on.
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
   * Report, on return, whether this provider's lease lapsed while it was away.
   *
   * Replaced an auto-deregister on a private 24h rule, and since 2026-09-21 it
   * deletes nothing for having been away: a lapsed lease stops the copies
   * COUNTING, not existing, so they stay as uncounted spare redundancy and keep
   * serving (custody.ts → planRejoin). Space is reclaimed under real pressure by
   * `planEviction`. Content its owner released is swept separately, against the
   * archives' withdrawal tombstones (`NeuronNode.sweepWithdrawnContent`, on the
   * discovery poll) — which is why no `released` set is passed here.
   */
  async reclaimLapsedLeases(): Promise<void> {
    if (!this.store.isStarted()) return;
    const now = Date.now();

    for (const [pub, keys] of this.localKeys) {
      const provider = this.ledger.storageProviders.get(pub);
      if (!provider || provider.capacityGB === 0) continue;
      if (!this.servesFromThisDevice(pub)) continue;   // fails closed — see servesFromThisDevice

      // The lease runs from the last observed service, or from registration if
      // there has been none — the same clock `ProviderLedger.isLive` reads,
      // taken from it rather than re-derived (a private copy of this line kept
      // reading the deleted heartbeat and measured time since registration).
      const since = this.ledger.providerLedger.leaseClock(pub) || provider.registeredAt;
      const plan = planRejoin({ offlineMs: now - since, held: await this.store.listCached() });
      // Say what happened even when nothing is deleted. Since the reversal
      // (2026-09-21) a lapsed lease KEEPS its bytes as uncounted spare
      // redundancy, so "nothing to discard" is the normal, interesting case —
      // and a silent return here would make a rejoin indistinguishable from a
      // node that never came back.
      if (plan.lapsed) console.log(`[StorageManager] Rejoin ${pub.slice(0, 12)}…: ${plan.reason}`);
      if (plan.discard.length === 0) continue;

      // `listCached()` is foreign content only — a node's own uploads live under
      // /blocks/ without a /cached/ marker — so this never touches the CIDs this
      // node is the owner and distributor of.
      for (const cid of plan.discard) {
        await this.store.deleteBlock(cid).catch(() => {});
        this.signals.forget(cid);
      }
      // Free space changed; peers price selection on it, so say so now rather
      // than at the next announcement.
      await this.broadcastStorageStats(pub, keys).catch(() => {});
      this.emit('storage:providers-updated');
    }
  }

  /**
   * Reschedule the spot-check sweep at a cadence that scales with the provider
   * population, jittered.
   *
   * A fixed timer is fine on a two-relay dev network and is exactly the shape
   * that must not survive contact with scale: every client on the same 60-minute
   * interval synchronises into a thundering herd against the same providers, and
   * the load a popular provider must ANSWER grows with the network even though
   * nothing it HOLDS does. See custody.ts → pollIntervalMs.
   */
  private scheduleNextSpotCheck(): void {
    if (!this.started) return;
    const population = this.ledger.getStorageProviders().length;
    const delay = pollIntervalMs(spotCheckBaseMs(), population);
    this.spotCheckTimer = setTimeout(() => {
      this.runSpotChecks()
        .then(() => this.runDueCalibration())
        .then(() => this.settleIfDue())
        .catch(() => {})
        .finally(() => this.scheduleNextSpotCheck());
    }, delay);
  }

  /**
   * Calibrate ONE provider whose measurement is missing or stale.
   *
   * Rides the spot-check timer rather than owning one: that timer already
   * scales with population and jitters (`pollIntervalMs`), which is exactly
   * what a probe needs — a million clients calibrating on a fixed interval is
   * the thundering herd this codebase keeps warning about, except here every
   * request is deliberately expensive.
   *
   * One provider per sweep, not all of them. The probe's cost IS the thing
   * being measured, so calibrating the whole fleet each round would be a
   * self-inflicted load test on other people's machines.
   */
  private async runDueCalibration(): Promise<void> {
    if (!this.started) return;
    const now = Date.now();
    const ttl = this.calibrationTtlMs();

    // Only providers we have a reason to measure: ones holding content we
    // track. Probing strangers would be work for someone else's benefit and an
    // easy way to be pointed at a victim.
    const holders = new Set<string>();
    for (const tracked of this.trackedCids.values()) {
      for (const pub of tracked.confirmedProviders) holders.add(pub);
    }
    if (holders.size === 0) return;

    const due = [...holders].filter(pub => {
      const at = this.calibratedAt.get(pub) ?? 0;
      if (now - at <= ttl) return false;
      return !!this.providerOf(pub)?.smokeAddr;
    });
    if (due.length === 0) return;

    // Round-robin by staleness, so one unreachable provider cannot starve the
    // rest of the fleet of measurements.
    due.sort((a, b) => (this.calibratedAt.get(a) ?? 0) - (this.calibratedAt.get(b) ?? 0));
    const target = due[0]!;

    const cid = [...this.trackedCids.entries()]
      .find(([, t]) => t.confirmedProviders.has(target))?.[0];
    if (!cid) return;

    console.log(`[StorageManager] Calibrating ${target.slice(0, 12)}… against ${cid.slice(0, 16)}…`);
    await this.calibrateProvider(target, cid).catch(err => {
      // Say why. A silent return here is indistinguishable from the timer not
      // firing (SCREENING.md → 2).
      console.warn(`[StorageManager] Calibration of ${target.slice(0, 12)}… failed:`,
        err instanceof Error ? err.message : String(err));
    });
  }

  /** Broadcast storage stats for all local providers. Used when pub/keys are not in scope. */
  async broadcastStorageStatsForLocalProviders(): Promise<void> {
    for (const [pub, keys] of this.localKeys) {
      const provider = this.ledger.storageProviders.get(pub);
      if (!provider || provider.capacityGB === 0) continue;
      await this.broadcastStorageStats(pub, keys).catch(() => {});
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  /**
   * Build the list of smoke addresses to include as fallback sources in a CacheRequest.
   * Combines confirmed-provider addresses (from receipts) with the smoke addresses of
   * ALL registered providers so that a provider who missed the uploader can still pull
   * from any peer that already cached the content — even if its receipt never arrived.
   * Excludes the uploader's own address and any provider on this physical device to
   * prevent a provider from trying to fetch a block from itself.
   */
  private buildFallbackAddrs(cid: string, excludeAddr?: string): string[] {
    const confirmed = Array.from(this.cidToSmokeAddrs.get(cid) ?? []);
    const localDeviceId = getDeviceId();
    const allProviderAddrs = this.ledger.getStorageProviders()
      .filter(p => p.smokeAddr && p.smokeAddr !== excludeAddr &&
        (!p.deviceId || p.deviceId !== localDeviceId))
      .map(p => p.smokeAddr!);
    const combined = [...new Set([...confirmed, ...allProviderAddrs])];
    return excludeAddr ? combined.filter(a => a !== excludeAddr) : combined;
  }

  /**
   * Push blocks directly to providers via outbound WebRTC (uploader→provider).
   * Outbound connections from a device behind strict NAT succeed because the
   * provider (typically a desktop) has a STUN-reachable address, whereas
   * inbound connections to mobile fail (provider cannot initiate back to mobile).
   * This is the primary mechanism for distributing content from mobile uploaders.
   */
  private async pushBlocksToProviders(
    cid: string,
    additionalCids: string[],
    providers: StorageProvider[],
    ownerPub?: string,
    perBlockTimeoutMs = 20_000,
  ): Promise<void> {
    // Smoke HTTP POST times out for large payloads (~4s internal limit).
    // Only push small blocks (manifest JSON, small content). Large chunks
    // (8 MB OPFS slices) must be pulled by the provider via GET instead.
    const MAX_PUSH_BYTES = 1 * 1024 * 1024; // 1 MB
    const allCids = [cid, ...additionalCids];
    await Promise.allSettled(providers.map(async provider => {
      if (!provider.smokeAddr) return;
      for (const c of allCids) {
        const data = await this.store.getBlock(c);
        if (!data) { console.warn(`[StorageManager] Push: block ${c.slice(0, 16)}… not found locally`); continue; }
        if (data.byteLength > MAX_PUSH_BYTES) {
          console.log(`[StorageManager] Push: skipping ${c.slice(0, 16)}… (${(data.byteLength / 1_048_576).toFixed(1)} MB — provider will pull)`);
          continue;
        }
        try {
          await this.store.pushBlock(provider.smokeAddr, c, data, ownerPub, perBlockTimeoutMs);
          console.log(`[StorageManager] Pushed ${c.slice(0, 16)}… to ${provider.pub.slice(0, 12)}`);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.warn(`[StorageManager] Push to ${provider.pub.slice(0, 12)} failed: ${msg}`);
        }
      }
    }));
  }

  // ── Provider selection ────────────────────────────────────────────────────

  /**
   * Select up to `count` storage providers with geographic diversity priority.
   *
   * Strategy: round-robin across distinct country codes, picking one provider
   * per country per round (weighted random within each country group). Once
   * every country has contributed a provider, a second round begins — and so on
   * until `count` is reached or all candidates are exhausted. Providers whose
   * country is unknown are grouped together and treated as a single bucket.
   *
   * This maximises the number of distinct countries in the result set before
   * filling remaining slots with same-country providers.
   *
   * Weight = min(capacityGB, 100) × max(0.1, score). Local device excluded.
   */
  selectProviders(count: number): StorageProvider[] {
    const localDeviceId = getDeviceId();
    const allProviders = this.ledger.getStorageProviders();
    const now = Date.now();
    // Selection is a CUSTODY question — these providers are being asked to take
    // responsibility for a replica — so the filter is the LEASE, not a private
    // 24h staleness rule. A node nobody has seen serving is not somewhere
    // content can live, whatever capacity it once declared.
    //
    // Right after start we haven't observed a full tick of service yet,
    // so a provider loaded from IDB can look lapsed while actually being online.
    // Skip the filter during a one-interval warmup rather than wrongly excluding
    // live providers; discovery (GET /providers) usually refreshes this sooner.
    const inWarmup = this.startedAt > 0 && now - this.startedAt < STORAGE_TICK_MS;
    const candidates = allProviders.filter(p => {
      if (p.deviceId && p.deviceId === localDeviceId) return false;
      if (!inWarmup && !this.ledger.isProviderLive(p.pub, now)) return false;
      return true;
    });

    console.log(`[StorageManager] selectProviders: ${allProviders.length} total, ${candidates.length} remote candidates (want ${count})`);
    if (candidates.length > 0) {
      console.log(`[StorageManager] selectProviders candidates:`, candidates.map(p =>
        `${p.pub.slice(0, 12)}… cap=${p.capacityGB}GB score=${p.score.toFixed(3)} country=${p.countryCode ?? '?'}`));
    }

    if (candidates.length === 0) return [];

    const take = Math.min(count, candidates.length);

    // Group candidates by country; unknown country gets its own '__' bucket.
    const byCountry = new Map<string, StorageProvider[]>();
    for (const p of candidates) {
      const cc = p.countryCode ?? '__';
      const group = byCountry.get(cc) ?? [];
      group.push(p);
      byCountry.set(cc, group);
    }

    // Weighted-random pick from a group, skipping already-selected pubs AND
    // any machine already represented: a second copy has to be a second NODE,
    // so offering two keys from one device would hand repair a candidate that
    // adds a name and no redundancy.
    const usedPubs = new Set<string>();
    const usedDomains = new Set<string>();
    const pickWeighted = (group: StorageProvider[]): StorageProvider | undefined => {
      const pool = group.filter(p => !usedPubs.has(p.pub)
        && !usedDomains.has(p.deviceId ? `dev:${p.deviceId}` : `pub:${p.pub}`));
      if (pool.length === 0) return undefined;
      const weights = pool.map(p => Math.max(0.01, Math.min(p.capacityGB, 100) * Math.max(0.1, p.score)));
      const total = weights.reduce((a, b) => a + b, 0);
      let r = Math.random() * total;
      for (let i = 0; i < pool.length; i++) {
        r -= weights[i];
        if (r <= 0) return pool[i];
      }
      return pool[pool.length - 1];
    };

    // Round-robin: each round picks one provider per distinct country.
    const selected: StorageProvider[] = [];
    while (selected.length < take) {
      let addedThisRound = 0;
      for (const group of byCountry.values()) {
        if (selected.length >= take) break;
        const picked = pickWeighted(group);
        if (picked) {
          selected.push(picked);
          usedPubs.add(picked.pub);
          usedDomains.add(picked.deviceId ? `dev:${picked.deviceId}` : `pub:${picked.pub}`);
          addedThisRound++;
        }
      }
      if (addedThisRound === 0) break; // all candidates exhausted
    }

    return selected;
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
    // Demand is a sliding window, so CIDs nobody reads any more fall to zero
    // and their entries are dropped here. Doing it in a loop that already runs
    // avoids a timer whose only job is to prevent a leak (SCREENING.md → 1).
    this.signals.sweepDemand();
    this.sweepProviderState();
    if (this.trackedCids.size === 0) return;
    if (this.selectProviders(1).length === 0) return;
    const now = Date.now();
    for (const [cid, tracked] of this.trackedCids) {
      // Durability is measured on LIVE leases only. `confirmedProviders` never
      // shrinks by itself, so counting it would keep reporting a full replica set
      // long after the holders in it stopped renewing — and the object would sit
      // one honest failure away from loss while looking healthy.
      const target = this.targetFor(cid, tracked.confirmedProviders, now);
      const live = this.liveHolderCount(tracked.confirmedProviders, now);

      if (live >= target) {
        // Demand fell, so the surplus this CID's popularity conscripted goes
        // back (custody.ts → `planRepair.release`). Releasing is the cheap
        // direction and re-placing is not, hence the hysteresis band; nothing
        // is released below `REDUNDANCY_TARGET`, because that is durability
        // rather than bandwidth.
        //
        // What release does NOT do is delete anything. The lease obligation
        // ends and the holder keeps the bytes as an uncounted spare, evictable
        // only under real space pressure — the same rule as a lapsed rejoin
        // (CLAUDE.md → Storage custody rules). So if demand returns, the copy
        // is usually still there and costs no transfer to re-lease.
        const shed = planRepair({
          holders: tracked.confirmedProviders,
          isLive: pub => this.ledger.isProviderLive(pub, now),
          candidates: [],
          target,
          domainOf: this.domainOf(tracked.confirmedProviders),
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

      // Exponential backoff: each cycle without new confirmations doubles the wait,
      // capping at 5 min. This prevents flooding providers that consistently fail.
      const stuckCount = this.cidStuckCount.get(cid) ?? 0;
      const minWaitMs = Math.min(25_000 * Math.pow(2, stuckCount), 5 * 60_000);
      if (now - tracked.lastDistributed < minWaitMs) continue;

      const keys = this.localKeys.get(tracked.ownerPub);
      if (!keys) continue;

      // `planRepair` decides both halves: which holders' leases have lapsed (drop
      // them, or the set grows without bound as the fleet churns) and how many of
      // the offered candidates the shortfall actually needs. Selection runs ONCE —
      // it is randomised (weighted by capacity × score, spread by country), so a
      // second call would return a different set and the plan would name providers
      // that are no longer on offer.
      const offered = this.selectProviders(target);
      const plan = planRepair({
        holders: tracked.confirmedProviders,
        isLive: pub => this.ledger.isProviderLive(pub, now),
        candidates: offered.map(p => p.pub),
        target,
        domainOf: this.domainOf([...tracked.confirmedProviders, ...offered.map(p => p.pub)]),
      });
      for (const gone of plan.drop) tracked.confirmedProviders.delete(gone);
      if (plan.drop.length > 0) {
        console.log(`[StorageManager] Lease lapsed for ${plan.drop.length} holder(s) of ${cid.slice(0, 16)}… — re-homing`);
      }
      const chosen = new Set(plan.add);
      const additional = offered.filter(p => chosen.has(p.pub));
      if (additional.length === 0) continue;

      tracked.lastDistributed = now;
      const ts = Date.now();
      const payload = `cache:${cid}:${tracked.ownerPub}:${ts}`;
      const sig = this.signMsg(payload, keys);
      // Once our copy is released we are not a source, and saying otherwise
      // makes every provider try us first and time out before reaching a real
      // holder.
      const uploaderSmokeAddr = this.releasedCids.has(cid)
        ? undefined
        : await this.store.getSmokeHostname();
      // Include ALL registered provider smoke addresses, not just confirmed ones.
      // This lets providers pull from any peer that already cached the content even
      // if that peer's receipt hasn't reached us yet (e.g. due to relay instability).
      const fallbackAddrs = this.buildFallbackAddrs(cid, uploaderSmokeAddr);
      this.net.publishCacheRequest({
        cid,
        additionalCids: tracked.additionalCids.length > 0 ? tracked.additionalCids : undefined,
        targetProviders: additional.map(p => p.pub),
        uploaderPub: tracked.ownerPub,
        uploaderSmokeAddr,
        timestamp: ts,
        signature: sig,
        confirmedProviderCount: live,
        redundancyTarget: target,
        confirmedProviderSmokeAddrs: fallbackAddrs.length > 0 ? fallbackAddrs : undefined,
      });
      // Push blocks directly — critical when pull model fails due to NAT
      this.pushBlocksToProviders(cid, tracked.additionalCids, additional, tracked.ownerPub).catch(() => {});
      console.log(`[StorageManager] Re-replication: ${cid.slice(0, 16)}... at ${live}/${target} live `
        + `(${tracked.confirmedProviders.size} confirmed ever) → adding ${additional.length} providers `
        + `(${fallbackAddrs.length} fallback addr(s), wait was ${(minWaitMs / 1000).toFixed(0)}s)`);

      // Grow the backoff on every cycle that ends here. A cycle only ends here
      // when the CID is still short of its target, and `handleReceipt` clears the
      // counter the moment a new holder confirms — so the wait stretches exactly
      // while nothing is working, and snaps back as soon as something does.
      this.cidStuckCount.set(cid, stuckCount + 1);
    }
  }

  /**
   * Distribute stored CIDs to up to `replicaTarget` providers.
   * `cid` is the primary (meta) CID; `additionalCids` are bundled in the same cache
   * request so providers cache both the envelope and the content block together.
   *
   * Returning does NOT mean the content is safe — see `awaitHandoff`. Until
   * `MIN_REPLICAS` live leases confirm, the uploader's copy is the only one and
   * this CID is *staging*.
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

    // Already fully replicated — nothing to do. Live leases, not confirmations
    // ever received: the second is a memory, only the first is custody.
    if (alreadyLive >= target) {
      console.log(`[StorageManager] distributeContent: ${cid.slice(0, 16)}... already at ${alreadyLive}/${target} live — skipping`);
      return { providers: Array.from(existing!.confirmedProviders) };
    }

    const providers = this.selectProviders(target);
    console.log(`[StorageManager] distributeContent: ${providers.length} provider(s) selected for ${cid.slice(0, 16)}…`);
    if (providers.length === 0) {
      // Staging, not failure. The bytes exist only here, so the CID must be
      // recorded durably and retried — a purely in-memory note is destroyed by
      // the tab close that this whole handoff exists to survive.
      console.warn(`[StorageManager] distributeContent: no live providers — ${cid.slice(0, 16)}… is STAGING on this device only`);
      this.pendingCids.set(cid, { ownerPub: uploaderPub, additionalCids });
      this.stage(cid, uploaderPub, additionalCids);
      return { providers: [], error: 'No storage providers available - content stored locally only' };
    }

    const ts = Date.now();
    const payload = `cache:${cid}:${uploaderPub}:${ts}`;
    const signature = this.signMsg(payload, keys);

    // Once our copy is released we are not a source: offering ourselves makes
    // every provider try us first and time out before reaching a real holder,
    // and pushing blocks we no longer have is a guaranteed failure.
    const released = this.releasedCids.has(cid);
    const uploaderSmokeAddr = released ? undefined : await this.store.getSmokeHostname();
    console.log(`[StorageManager] distributeContent: uploaderSmokeAddr=${uploaderSmokeAddr ?? '(none)'} publishing CacheRequest to ${providers.length} providers: ${providers.map(p => p.pub.slice(0, 12)).join(', ')}`);

    const confirmedSmokeAddrs = this.buildFallbackAddrs(cid, uploaderSmokeAddr);
    const request: CacheRequest = {
      cid,
      additionalCids: additionalCids.length > 0 ? additionalCids : undefined,
      targetProviders: providers.map(p => p.pub),
      uploaderPub,
      uploaderSmokeAddr,
      timestamp: ts,
      signature,
      confirmedProviderCount: alreadyLive,
      redundancyTarget: target,
      confirmedProviderSmokeAddrs: confirmedSmokeAddrs.length > 0 ? confirmedSmokeAddrs : undefined,
    };

    this.net.publishCacheRequest(request);

    // Push blocks directly to every provider — fire and forget, don't await.
    // Outbound WebRTC (uploader→provider) works even from mobile behind strict NAT;
    // the pull model (provider→uploader) fails when the uploader is behind a relay
    // that drops before the WebRTC data channel is established.
    if (!released) {
      this.pushBlocksToProviders(cid, additionalCids, providers, uploaderPub).catch(() => {});
    }

    // Preserve existing confirmed providers — don't reset them on re-distribution.
    const entry = existing ?? { ownerPub: uploaderPub, confirmedProviders: new Set<string>(), additionalCids, lastDistributed: Date.now() };
    entry.lastDistributed = Date.now();
    this.trackedCids.set(cid, entry);
    this.net.saveTrackedCid({ cid, ownerPub: uploaderPub, confirmedProviders: Array.from(entry.confirmedProviders), additionalCids, lastDistributed: entry.lastDistributed });

    console.log(`[StorageManager] Cache request published for ${cid.slice(0, 16)}... (+${additionalCids.length} extra) to ${providers.length} providers`);
    return { providers: providers.map(p => p.pub) };
  }

  // ── Publish handoff ───────────────────────────────────────────────────────
  //
  // A publish is not complete when the upload finishes. It is complete when the
  // network confirms `MIN_REPLICAS` LIVE holders. Until then the uploader's copy
  // is the only one in existence, so the content is *staging*: it must be
  // recorded durably and retried, or closing the tab right after an upload
  // destroys it. After the handoff the author's device may vanish permanently
  // with no loss — which is the entire point of the arrangement, and the reason
  // authorship grants no custody exemption (ARCHITECTURE.md → §8.2).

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
   * Has the network taken custody of this CID? True once `MIN_REPLICAS` holders
   * with a LIVE lease have confirmed it.
   *
   * `MIN_REPLICAS` rather than `REDUNDANCY_TARGET`: the target is where repair
   * steadies out, this is the point at which losing the uploader stops being
   * fatal. Waiting for the full target before releasing the uploader would block
   * on a fleet that may simply not be that large yet.
   */
  isHandedOff(cid: string): boolean {
    const tracked = this.trackedCids.get(cid);
    if (!tracked) return false;
    return this.liveHolderCount(tracked.confirmedProviders) >= MIN_REPLICAS;
  }

  /**
   * Delete our own copy once the network has taken custody of it.
   *
   * This is what "the publisher keeps no copy by default" actually means. Until
   * this ran, handoff logged `safe to close` and changed nothing on disk: the
   * publisher stopped being COUNTED as a replica while still storing every byte
   * it had ever uploaded, forever. Two consequences, one visible and one not —
   * a publisher's disk grew without bound, and repair-on-read could never fire
   * for the only node allowed to trigger it (`repairOnReadFailure` returns early
   * unless the node owns the cid, and the owner always had the bytes), which is
   * why TESTPLAN T9 step 3 was unreachable.
   *
   * Local-only. It must NEVER go through the withdrawal path: a delete request
   * is a signed instruction to every holder to drop the content, and using it
   * here would erase the file from the network at the exact moment the network
   * took responsibility for it.
   *
   * Liveness is re-checked at the moment of deletion rather than trusted from
   * the caller: between the receipt that triggered this and the delete, a lease
   * can lapse, and releasing against a stale count drops the last real copy.
   */
  /**
   * How many live holders can actually SERVE this cid right now?
   *
   * Bounded and parallel: one short HTTP fetch per holder, and a holder that
   * does not answer quickly is simply not counted — this is a gate on deleting
   * data, so the safe failure is to count fewer and keep the bytes.
   */
  private async proveCustody(cid: string, confirmed: ReadonlySet<string>): Promise<number> {
    const live = [...confirmed].filter(pub => this.ledger.isProviderLive(pub));
    const addrs = live
      .map(pub => this.providerOf(pub)?.smokeAddr ?? this.holderAddrs.get(cid)?.get(pub))
      .filter((addr): addr is string => !!addr);
    const results = await Promise.all(addrs.map(addr => this.store.fetchBlockFromProvider(addr, cid, 8_000)
      .then(bytes => bytes.length > 0)
      .catch(() => false)));
    const proven = results.filter(Boolean).length;
    // Say which half failed: "no address" and "asked and got nothing" have
    // different causes, and an unexplained 0 cost a debugging cycle.
    if (proven < live.length) {
      console.log(`[StorageManager] proveCustody ${cid.slice(0, 16)}…: ${live.length} live, `
        + `${live.length - addrs.length} with no address, ${addrs.length - proven} fetch(es) failed, ${proven} proven`);
    }
    return proven;
  }

  private async releasePublisherCopy(cid: string): Promise<void> {
    const tracked = this.trackedCids.get(cid);
    if (!tracked) return;
    if (!this.localKeys.has(tracked.ownerPub)) return;   // not ours to release
    if (this.releasedCids.has(cid)) return;

    const live = this.liveHolderCount(tracked.confirmedProviders);
    if (!mayReleasePublisherCopy(live)) return;

    // A RECEIPT IS A CLAIM, NOT PROOF OF CUSTODY. Everything above this line is
    // bookkeeping: a provider said it cached the content and its lease is live.
    // Deleting our only copy on that basis trusts a message. So the holders are
    // asked to produce the bytes before we throw ours away, and enough of them
    // must answer to satisfy MIN_REPLICAS on PROVEN custody rather than claimed
    // custody.
    //
    // The root CID is the thing checked. Custody is all-or-nothing on the
    // provider side — `handleCacheRequest` publishes no receipt unless every
    // chunk arrived — so a holder that serves the root is a holder that
    // completed the transfer.
    const proven = await this.proveCustody(cid, tracked.confirmedProviders);
    if (!mayReleasePublisherCopy(proven)) {
      console.warn(`[StorageManager] Not releasing ${cid.slice(0, 16)}… — `
        + `${proven}/${live} claimed holder(s) could actually serve it. Keeping our copy.`);
      return;   // no releasedCids entry: the next receipt retries this
    }

    this.releasedCids.add(cid);
    try {
      // The root cascades to chunks via the chunk index; the bundled CIDs are
      // the envelope and content block, which are deleted alongside it.
      for (const c of [cid, ...tracked.additionalCids]) {
        await this.store.deleteBlock(c).catch(() => { /* already gone */ });
      }
      console.log(`[StorageManager] Released own copy of ${cid.slice(0, 16)}… `
        + `— ${live} live holder(s) have custody (authorship is not custody)`);
      this.emit('storage:publisher-released', { cid, live });
    } catch (err) {
      // Keeping the bytes is the safe failure: the content is still held here
      // and still held by the network, so nothing is lost — only disk.
      this.releasedCids.delete(cid);
      console.warn(`[StorageManager] Could not release own copy of ${cid.slice(0, 16)}… — ${String(err)}`);
    }
  }

  /** CIDs this node owns that the network has not taken custody of yet. */
  stagingCids(): string[] {
    return [...this.trackedCids.keys()].filter(cid => !this.isHandedOff(cid));
  }

  /**
   * Resolve once the network has taken custody, or on timeout.
   *
   * Callers must treat `handedOff: false` as "the content still lives only on
   * this device" — not as an error. The retry loop keeps working either way; the
   * distinction only decides whether it is safe to tell the user they can leave.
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

  // ── Pin request handling (provider side) ─────────────────────────────────

  private async handleCacheRequest(req: CacheRequest): Promise<void> {
    // Reject if the uploader reports the file already has its full set of live
    // holders. The target travels with the request because demand is observed by
    // the owner (custody.ts → replicaTarget); it is clamped here because it is a
    // number an attacker writes, and an unbounded one would conscript capacity.
    const askedTarget = typeof req.redundancyTarget === 'number' && Number.isFinite(req.redundancyTarget)
      ? Math.min(Math.max(1, Math.floor(req.redundancyTarget)), MAX_REPLICA_TARGET)
      : REDUNDANCY_TARGET;
    if (typeof req.confirmedProviderCount === 'number' && req.confirmedProviderCount >= askedTarget) {
      console.log(`[StorageManager] handleCacheRequest: ${req.cid.slice(0, 20)}… already at ${req.confirmedProviderCount}/${askedTarget} live holders — ignoring`);
      return;
    }

    // Check if we are one of the target providers
    const myProviderPub = Array.from(this.localKeys.keys()).find(pub => req.targetProviders.includes(pub));
    console.log(`[StorageManager] handleCacheRequest: cid=${req.cid.slice(0, 20)}… targets=${req.targetProviders.length} additionalCids=${req.additionalCids?.length ?? 0} iAmTarget=${!!myProviderPub}`);
    if (!myProviderPub) {
      return;
    }

    // Every rejection below says WHY. A silent `return` in this handler is
    // indistinguishable from "the request never arrived", and telling those two
    // apart consumed most of a day's debugging on 2026-08-16.
    const provider = this.ledger.storageProviders.get(myProviderPub);
    if (!provider || provider.capacityGB === 0) {
      console.warn(`[StorageManager] Ignoring cache request: ${myProviderPub.slice(0, 12)}… is not a registered provider here`);
      return;
    }

    // Only the device that registered should serve — two devices writing for one
    // account fork its chain, and a forked account is frozen permanently.
    if (!this.servesFromThisDevice(myProviderPub)) {
      console.warn(`[StorageManager] Ignoring cache request: ${myProviderPub.slice(0, 12)}… is registered on `
        + `device ${provider.deviceId?.slice(0, 8) || '(none)'}…, this is ${getDeviceId().slice(0, 8)}…. `
        + `Press Serve here to take over custody.`);
      return;
    }

    // Verify the uploader's signature
    const payload = `cache:${req.cid}:${req.uploaderPub}:${req.timestamp}`;
    if (!this.verifyMsg(req.signature, payload, req.uploaderPub)) {
      console.warn('[StorageManager] Rejected cache request - invalid signature');
      return;
    }

    // Pin content via smoke Http (HTTP-over-WebRTC). The uploader's smoke Hub address
    // is in req.uploaderSmokeAddr - smoke's Net module uses the hub to exchange WebRTC
    // ICE candidates and establish a direct data-channel connection to the uploader.
    if (!this.store.isStarted()) { console.warn('[StorageManager] SmokeStore not started, cannot cache'); return; }

    // Dedup: if a prior CacheRequest for this primary CID is still in progress (common
    // when re-replication fires before a slow large-file download completes), ignore the
    // duplicate so we don't download the same 8 MB chunks twice over the same relay link.
    if (this.cachingInProgress.has(req.cid)) {
      console.log(`[StorageManager] handleCacheRequest: ${req.cid.slice(0, 16)}… already caching, skipping duplicate`);
      return;
    }
    this.cachingInProgress.add(req.cid);

    const allCids = [req.cid, ...(Array.isArray(req.additionalCids) ? req.additionalCids : [])];
    // Filter our own smoke address out of the fallback list to prevent self-fetch.
    // This is possible when this node is both a provider and was previously confirmed
    // for a different CID (so its address appeared in buildFallbackAddrs output).
    const myProviderSmokeAddr = await this.store.getSmokeHostname();
    const providedFallbacks = (Array.isArray(req.confirmedProviderSmokeAddrs) ? req.confirmedProviderSmokeAddrs as string[] : [])
      .filter(a => a !== myProviderSmokeAddr && a !== req.uploaderSmokeAddr);
    console.log(`[StorageManager] handleCacheRequest: starting cache of ${allCids.length} CID(s) via smokeAddr=${req.uploaderSmokeAddr ?? '(none)'}${providedFallbacks.length ? ` + ${providedFallbacks.length} fallback(s)` : ''}`);

    const errStr = (err: unknown): string => {
      if (err instanceof AggregateError) return '[' + (err.errors as unknown[]).map(e => e instanceof Error ? e.message : String(e)).join('; ') + ']';
      return err instanceof Error ? err.message : (typeof err === 'string' ? err : JSON.stringify(err));
    };

    try {
      const start = Date.now();
      // A large file is a manifest plus N chunks, and ONE failure used to throw
      // out of this loop — so every later chunk went unattempted and the next
      // retry restarted from the manifest. A 101 MB video therefore sat at
      // 1.2 KB (the manifest alone) across unlimited retries: attempts never
      // accumulated. Found by Lucian, 2026-08-16.
      //
      // Now each CID is independent. Already-held chunks are skipped, so retries
      // get cheaper as they converge, and a flaky link costs one chunk per round
      // instead of the whole transfer.
      const failed: string[] = [];
      let fetched = 0;
      for (const c of allCids) {
        if (await this.store.isCached(c).catch(() => false)) continue;   // keep what we already have
        console.log(`[StorageManager] handleCacheRequest: caching ${c.slice(0, 20)}…`);
        try {
          // 10-minute timeout per chunk — relay connections can be slow (~50 KB/s)
          // and an 8 MB chunk would exceed the old 2-minute limit.
          await this.store.cache(c, 600_000, req.uploaderSmokeAddr as string | undefined, req.uploaderPub as string | undefined, providedFallbacks);
        } catch (primaryErr) {
          // Uploader + provided fallbacks all failed. Try every other known peer address
          // as a last resort — this covers peers that cached the content without their
          // receipt reaching us (e.g. when the uploader's relay was down).
          const broadFallbacks = this.store.getAllPeerFallbacks().filter(
            p => p !== req.uploaderSmokeAddr && !providedFallbacks.includes(p),
          );
          try {
            if (broadFallbacks.length === 0) throw primaryErr;
            console.log(`[StorageManager] handleCacheRequest: primary failed (${errStr(primaryErr)}), trying ${broadFallbacks.length} broad fallback(s)`);
            await this.store.cache(c, 180_000, undefined, req.uploaderPub as string | undefined, broadFallbacks);
          } catch (finalErr) {
            failed.push(c);
            console.warn(`[StorageManager] handleCacheRequest: ${c.slice(0, 20)}… FAILED — ${errStr(finalErr)}`);
            continue;                                  // the next chunk may well succeed
          }
        }
        fetched++;
        console.log(`[StorageManager] handleCacheRequest: cached ${c.slice(0, 20)}… OK`);
      }

      // Custody is all-or-nothing: holding 12 of 14 chunks is not holding the
      // file, and a receipt claiming otherwise would let the uploader count this
      // node as a replica and stop retrying. Say what happened and wait for the
      // next round, which will only have to fetch what is still missing.
      if (failed.length > 0) {
        console.warn(`[StorageManager] handleCacheRequest: ${req.cid.slice(0, 16)}… incomplete — `
          + `${allCids.length - failed.length}/${allCids.length} held, ${failed.length} still missing. `
          + `No receipt published; will retry.`);
        return;
      }
      void fetched;
      const latencyMs = Date.now() - start;
      console.log(`[StorageManager] Cached ${req.cid.slice(0, 16)}... in ${latencyMs}ms`);

      // Record which sub-CIDs belong to this root so clearCached() can count correctly.
      if (req.additionalCids?.length) {
        await this.store.saveCacheGroup(req.cid, req.additionalCids as string[]);
      }

      // Update stored-bytes in-memory immediately so free-space stats are accurate
      // on this node, and include it in the receipt so all other nodes update too.
      const updatedStoredBytes = await this.store.storageUsedBytes();
      if (provider) provider.lastActualStoredBytes = updatedStoredBytes;

      // Emit a receipt so other nodes can update our score and learn our smoke address
      if (this.net.running) {
        const keys = this.localKeys.get(myProviderPub);
        if (keys) {
          const providerSmokeAddr = await this.store.getSmokeHostname();
          const unsigned = {
            providerPub: myProviderPub,
            requesterPub: myProviderPub,
            cid: req.cid,
            latencyMs,
            success: true,
            timestamp: Date.now(),   // once: the signed payload and the field must agree
          };
          const receipt: StorageReceipt = {
            ...unsigned,
            signature: this.signMsg(receiptSigningPayload(unsigned), keys),
            providerSmokeAddr,
            actualStoredBytes: updatedStoredBytes,
          };
          this.net.publishStorageReceipt(receipt);
        }
      }

      this.emit('storage:cached', { pub: myProviderPub, cid: req.cid });
    } catch (err) {
      console.warn(`[StorageManager] Failed to cache ${req.cid.slice(0, 16)}...: ${errStr(err)}`);
    } finally {
      this.cachingInProgress.delete(req.cid);
    }
  }

  // ── Delete request handling ───────────────────────────────────────────────

  /**
   * Who uploaded this CID, as far as THIS node can prove: the uploader recorded
   * when it cached the block (from a cache request the uploader signed), or the
   * owner of a CID this node itself tracks. `undefined` means unknown — and an
   * unknown owner may not delete or replace anything (fail closed).
   *
   * Until 2026-09-26 both handlers trusted a request whose only signature was by
   * the key it named: a replace never checked ownership at all, and a delete
   * skipped the check whenever metadata was missing — so any keypair could erase
   * any file from every node holding it. The archive withdrawal sweep
   * (`NeuronNode.sweepWithdrawnContent`) follows the same rule: it deletes only
   * on the withdrawal of the uploader this node can prove, and content whose
   * owner it cannot prove stays as an uncounted spare until eviction.
   */
  private async provableOwnerOf(cid: string): Promise<string | undefined> {
    const tracked = this.trackedCids.get(cid)?.ownerPub;
    if (tracked) return tracked;
    const meta = await this.store.getCachedMeta(cid).catch(() => null);
    return meta?.uploaderPub || undefined;
  }

  private async handleDeleteRequest(req: DeleteRequest): Promise<void> {
    if (!Array.isArray(req.cids) || !req.ownerPub || !req.signature) return;

    const payload = `delete:${req.cids.join(',')}:${req.ownerPub}:${req.timestamp}`;
    if (!this.verifyMsg(req.signature, payload, req.ownerPub)) {
      console.warn('[StorageManager] Rejected delete request - invalid signature');
      return;
    }

    if (!this.store.isStarted()) return;
    let deleted = 0;
    let primaryOwned = false;
    for (const [i, cid] of req.cids.entries()) {
      // Only the uploader may delete, and only an uploader this node can prove.
      const owner = await this.provableOwnerOf(cid);
      if (owner !== req.ownerPub) {
        console.warn(`[StorageManager] Rejected delete for ${cid.slice(0, 16)}: `
          + (owner ? 'ownerPub mismatch' : 'owner unknown here — left for the archive withdrawal sweep'));
        continue;
      }
      await this.store.deleteBlock(cid);
      deleted++;
      if (i === 0) primaryOwned = true;
    }
    // The bookkeeping below is gated on the same proof as the bytes: until
    // 2026-10-17 it ran for any signed request, so a stranger's delete made the
    // owner's own node stop tracking and repairing the file.
    if (primaryOwned) {
      const primaryCid = req.cids[0];
      this.trackedCids.delete(primaryCid);
      this.net.deleteTrackedCid(primaryCid);
      this.signals.forget(primaryCid);
      this.fileIndex.delete(primaryCid);
      this.net.deleteFileIndexRecord(primaryCid);
      this.emit('file:index-updated');
    }
    // Gossip updated storage stats so free-space reflects the freed blocks on all nodes.
    if (deleted > 0) this.broadcastStorageStatsForLocalProviders().catch(() => {});
  }

  // ── Replace request (owner initiates) ────────────────────────────────────

  /**
   * Replace content across the network. Broadcasts a signed ReplaceRequest so
   * every provider holding the old CID drops it and caches the new CID.
   * Also redistributes the new CID to up to REDUNDANCY_TARGET providers.
   * Call storeContent / storeContentPublic first to obtain newCid.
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
    const payload = `replace:${oldCid}:${newCid}:${ownerPub}:${ts}`;
    const signature = this.signMsg(payload, keys);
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

    // Remove old tracked CID tracking so retries don't re-distribute it
    this.trackedCids.delete(oldCid);
    this.net.deleteTrackedCid(oldCid);
    this.signals.forget(oldCid);
    // Transfer known smoke addresses for the old CID to the new one
    const oldAddrs = this.cidToSmokeAddrs.get(oldCid);
    if (oldAddrs) {
      this.cidToSmokeAddrs.delete(oldCid);
      const newAddrs = this.cidToSmokeAddrs.get(newCid) ?? new Set<string>();
      for (const a of oldAddrs) newAddrs.add(a);
      this.cidToSmokeAddrs.set(newCid, newAddrs);
    }

    // Distribute new content to providers (CacheRequest path)
    const result = await this.distributeContent(newCid, ownerPub, keys, newAdditionalCids);
    console.log(`[StorageManager] Replace broadcast: ${oldCid.slice(0, 16)}… → ${newCid.slice(0, 16)}… (${result.providers.length} providers)`);
    return result;
  }

  // ── Replace request handling (provider side) ──────────────────────────────

  private async handleReplaceRequest(req: ReplaceRequest): Promise<void> {
    if (!req.oldCid || !req.newCid || !req.ownerPub || !req.signature) return;

    const payload = `replace:${req.oldCid}:${req.newCid}:${req.ownerPub}:${req.timestamp}`;
    if (!this.verifyMsg(req.signature, payload, req.ownerPub)) {
      console.warn('[StorageManager] Rejected replace request - invalid signature');
      return;
    }

    if (!this.store.isStarted()) return;

    // A valid signature proves who is asking, not that they may. Replace deletes
    // the old content everywhere, so it needs the same ownership proof as delete
    // (see provableOwnerOf) — it had none at all until 2026-09-26.
    const owner = await this.provableOwnerOf(req.oldCid);
    if (owner !== req.ownerPub) {
      console.warn(`[StorageManager] Rejected replace of ${req.oldCid.slice(0, 16)}: `
        + (owner ? 'ownerPub mismatch' : 'owner unknown here'));
      return;
    }

    const oldCids = [req.oldCid, ...(Array.isArray(req.oldAdditionalCids) ? req.oldAdditionalCids : [])];
    const newCids = [req.newCid, ...(Array.isArray(req.newAdditionalCids) ? req.newAdditionalCids : [])];

    // Determine whether we are a provider that had the old content cached
    const myProviderPub = Array.from(this.localKeys.keys()).find(pub => {
      const provider = this.ledger.storageProviders.get(pub);
      return provider && provider.capacityGB > 0;
    });

    let wasProvider = false;
    if (myProviderPub) {
      const localDeviceId = getDeviceId();
      const provider = this.ledger.storageProviders.get(myProviderPub);
      if (provider && (!provider.deviceId || provider.deviceId === localDeviceId)) {
        wasProvider = await this.store.isCached(req.oldCid);
      }
    }

    // Drop all old blocks from local storage (idempotent for non-holders)
    for (const cid of oldCids) {
      await this.store.deleteBlock(cid);
    }

    // Providers that held the old content fetch and cache the new content
    if (wasProvider && myProviderPub) {
      try {
        for (const cid of newCids) {
          await this.store.cache(cid, 600_000, req.uploaderSmokeAddr as string | undefined, req.ownerPub);
        }
        const keys = this.localKeys.get(myProviderPub);
        if (keys && this.net.running) {
          const providerSmokeAddr = await this.store.getSmokeHostname();
          const unsigned = {
            providerPub: myProviderPub, requesterPub: myProviderPub,
            cid: req.newCid, latencyMs: 0, success: true, timestamp: Date.now(),
          };
          const receipt: StorageReceipt = {
            ...unsigned,
            signature: this.signMsg(receiptSigningPayload(unsigned), keys),
            providerSmokeAddr,
          };
          this.net.publishStorageReceipt(receipt);
        }
        console.log(`[StorageManager] Provider replaced: ${req.oldCid.slice(0, 16)}… → ${req.newCid.slice(0, 16)}…`);
        this.emit('storage:replaced', { pub: myProviderPub, oldCid: req.oldCid, newCid: req.newCid });
        this.broadcastStorageStats(myProviderPub, keys!).catch(() => {});
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[StorageManager] Failed to cache replacement ${req.newCid.slice(0, 16)}…: ${msg}`);
      }
    }

    // Remove old tracking entry and file index entry if this node was the owner
    const oldTracked = this.trackedCids.get(req.oldCid);
    if (oldTracked && oldTracked.ownerPub === req.ownerPub) {
      this.trackedCids.delete(req.oldCid);
      this.net.deleteTrackedCid(req.oldCid);
      this.signals.forget(req.oldCid);
      this.fileIndex.delete(req.oldCid);
      this.net.deleteFileIndexRecord(req.oldCid);
      this.emit('file:index-updated');
    }
  }

  // ── Receipt handling ──────────────────────────────────────────────────────

  /**
   * A receipt arriving over gossip, which anyone can publish into.
   *
   * Until 2026-09-23 the success path believed the message as sent: a forged
   * `{providerPub: X, cid: Y, success: true}` from any peer added X to Y's
   * confirmed holders, marked X live, and could complete the publish handoff —
   * after which the publisher releases its own copy. So a stranger could talk
   * an uploader into deleting the only real copy of its content. Now the
   * receipt must carry a valid signature by the key it names as requester, or
   * it is dropped before it touches anything.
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
    // Mark provider as confirmed for this CID so we stop retrying
    if (receipt.success) {
      const tracked = this.trackedCids.get(receipt.cid);
      // Record the address BEFORE anything below can trigger a release:
      // `proveCustody` reads addresses synchronously when it is called, so a
      // holder whose receipt completes the handoff must already be reachable.
      // A SELF-receipt is the provider speaking for its own address (its signature
      // was checked on arrival), so it may route us to it — the address rides the
      // receipt, point to point in spirit (docs/research/2026-09-26 → D). Without
      // this a holder on another shard had no address until a presence beacon
      // happened to land after discovery, so `proveCustody` found nobody to ask
      // and the publisher never released its copy (T9 step 3).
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
        this.failureCorrelation.record(receipt.providerPub, true);
        this.ledger.providerLedger.liveness.record(receipt.providerPub, true);
        this.cidStuckCount.delete(receipt.cid); // new confirmation — reset backoff
        const live = this.liveHolderCount(tracked.confirmedProviders);
        console.log(`[StorageManager] handleReceipt: ${receipt.cid.slice(0, 20)}… now ${live} live holder(s) of ${tracked.confirmedProviders.size} confirmed`);
        // The moment the network takes custody: from here the uploader's device
        // may disappear without losing the content.
        if (!wasHandedOff && live >= MIN_REPLICAS) {
          console.log(`[StorageManager] Handoff complete for ${receipt.cid.slice(0, 16)}… (${live} live holders) — safe to close`);
          this.emit('storage:handoff-complete', { cid: receipt.cid, live });
        }
        // Authorship is not custody: hand the bytes over for real. Attempted on
        // EVERY qualifying receipt, not only on the transition — a release can
        // decline because the holders could not prove custody, and that has to
        // be retried as more receipts arrive rather than never tried again.
        if (live >= MIN_REPLICAS) void this.releasePublisherCopy(receipt.cid);
        // If still under-replicated, reset lastDistributed so the next retry interval
        // fires quickly instead of waiting a full 30s cycle from the original send time.
        if (live < this.targetFor(receipt.cid, tracked.confirmedProviders, Date.now())) {
          tracked.lastDistributed = Date.now() - 20_000; // eligible again in ~5-10s
        }
        // Persist updated confirmed providers
        this.net.saveTrackedCid({ cid: receipt.cid, ownerPub: tracked.ownerPub, confirmedProviders: Array.from(tracked.confirmedProviders), additionalCids: tracked.additionalCids, lastDistributed: tracked.lastDistributed });
        // Notify UI that the confirmed-provider count changed for this CID
        if (tracked.confirmedProviders.size !== prevSize) {
          this.emit('storage:providers-updated', { cid: receipt.cid, count: tracked.confirmedProviders.size });
        }
      }
      // Register provider's smoke address for general fallback and per-CID targeted retrieval
      if (receipt.providerSmokeAddr) {
        this.store.addPeerFallback(receipt.providerSmokeAddr);
        const existing = this.cidToSmokeAddrs.get(receipt.cid) ?? new Set<string>();
        existing.add(receipt.providerSmokeAddr);
        this.cidToSmokeAddrs.set(receipt.cid, existing);
      }
    }

    // A receipt can carry the provider's updated byte count. Only the provider
    // may speak for its own disk, so it applies only when the provider is the
    // signer (a self-receipt) — the signature itself was checked on arrival.
    // This used to verify every receipt against `providerPub`, which is the
    // wrong key for a spot-check receipt and so silently refused them all.
    if (typeof receipt.actualStoredBytes === 'number' && receipt.requesterPub === receipt.providerPub) {
      const p = this.ledger.storageProviders.get(receipt.providerPub);
      if (p) p.lastActualStoredBytes = receipt.actualStoredBytes;
    }

    // Self-signed receipts (provider confirming their own cache) only serve as
    // an acknowledgment - they don't affect score metrics. Only third-party receipts
    // (from spot-checkers) are counted toward latency and pass rate.
    if (receipt.requesterPub === receipt.providerPub) return;

    // Prune receipts older than 24h
    const cutoff = Date.now() - receiptWindowMs();
    const list = (this.receipts.get(receipt.providerPub) || []).filter(r => r.timestamp > cutoff);
    list.push(receipt);
    this.receipts.set(receipt.providerPub, list);

    // Update provider off-chain metrics.
    // If the receipt carries rank info, inflate effective latency for later responders
    // so the score formula rewards being first-to-respond, not just fast on average.
    const provider = this.ledger.storageProviders.get(receipt.providerPub);
    if (provider) {
      const successful = list.filter(r => r.success);
      provider.spotCheckPassRate = list.length > 0 ? successful.length / list.length : 1.0;
      if (successful.length > 0) {
        const adjustedLatencies = successful.map(r => {
          const rankMultiplier = (r.responseRank && r.totalProviders && r.totalProviders > 1)
            ? 1 + (r.responseRank - 1) / r.totalProviders
            : 1.0;
          return r.latencyMs * rankMultiplier;
        });
        provider.avgLatencyMs = adjustedLatencies.reduce((s, v) => s + v, 0) / adjustedLatencies.length;
      }
    }
  }

  // ── Spot checks ───────────────────────────────────────────────────────────

  /**
   * Periodically spot-check providers by fetching a block directly from each provider's
   * smoke address. All providers for a given CID are checked in parallel; the response
   * arrival order is tracked so faster providers receive a higher score.
   *
   * Only third-party-signed receipts (requesterPub ≠ providerPub) affect scores -
   * this prevents providers from gaming metrics by self-signing.
   */
  private async runSpotChecks(): Promise<void> {
    if (!this.store.isStarted()) return;

    const myPub = Array.from(this.localKeys.keys())[0];
    const myKeys = myPub ? this.localKeys.get(myPub) : undefined;
    if (!myPub || !myKeys) return;

    const localDeviceId = getDeviceId();
    for (const [cid, tracked] of this.trackedCids) {
      // Gather confirmed providers that have a known smoke address
      const confirmedEntries = Array.from(tracked.confirmedProviders)
        .map(pub => ({ pub, provider: this.ledger.storageProviders.get(pub) }))
        .filter((e): e is { pub: string; provider: NonNullable<typeof e.provider> } =>
          !!e.provider?.smokeAddr);

      // For under-replicated CIDs, also probe unconfirmed providers — this discovers
      // providers that cached the content but whose receipts never reached us (e.g.
      // the uploader's relay was down when the receipt was published).
      const unconfirmedEntries = this.liveHolderCount(tracked.confirmedProviders) < REDUNDANCY_TARGET
        ? this.ledger.getStorageProviders()
            .filter(p => p.smokeAddr && !tracked.confirmedProviders.has(p.pub) &&
              (!p.deviceId || p.deviceId !== localDeviceId))
            .map(p => ({ pub: p.pub, provider: p }))
        : [];

      const providerEntries = [...confirmedEntries, ...unconfirmedEntries];

      if (providerEntries.length === 0) continue;

      const totalProviders = confirmedEntries.length; // rank is relative to confirmed only
      let rankCounter = 0;

      const wasConfirmed = (pub: string) => tracked.confirmedProviders.has(pub);

      await Promise.allSettled(providerEntries.map(async ({ pub, provider }) => {
        const start = Date.now();
        let latencyMs = 9999;
        let success = false;
        let responseRank: number | undefined;

        try {
          const fetchedBytes = await this.store.fetchBlockFromProvider(provider.smokeAddr!, cid, 8_000);

          // Proof of retrievability: since blocks are content-addressed, the CID IS the
          // SHA-256 hash. If the provider serves bytes that don't hash to the CID they are
          // serving tampered or corrupted data. No local copy needed for verification.
          const integrous = await this.store.verifyBlockIntegrity(cid, fetchedBytes);
          if (!integrous) {
            // Not a flaky link — the provider answered, and what it served does not
            // hash to the CID. That is proof, so it costs the assignment at once
            // rather than after a streak.
            console.warn(`[StorageManager] CID integrity failure from ${pub.slice(0, 12)}… - block is tampered`);
            tracked.confirmedProviders.delete(pub);
            this.cidStuckCount.delete(cid);
            tracked.lastDistributed = 0;
            // fall through to receipt with success=false and latencyMs=9999
          } else {
            latencyMs = Date.now() - start;
            success = true;
            responseRank = ++rankCounter; // atomic: only one microtask runs at a time
            this.signals.recordSuccess(cid, pub);
            this.failureCorrelation.record(pub, true);
            // The lease is renewed by observed service now, not by an
            // announcement. A spot check that returned bytes hashing to the CID
            // is exactly that evidence.
            this.ledger.providerLedger.liveness.record(pub, true);
            // Every spot check is already a timed fetch of real content, so it
            // is a free level-1 calibration sample. The higher rungs need the
            // deliberate ladder (`calibrateProvider`).
            this.recordProbe(pub, 1, true, latencyMs);
            if (!wasConfirmed(pub)) {
              console.log(`[StorageManager] Spot-check discovered unconfirmed provider ${pub.slice(0, 12)}… has ${cid.slice(0, 16)}…`);
            }
          }
        } catch {
          // Only evict from confirmedProviders if we previously confirmed this provider.
          // For unconfirmed candidates a 404/timeout is expected and should not trigger re-replication.
          //
          // And not on the FIRST failure. A WebRTC dial through a flaky relay fails
          // for reasons that have nothing to do with whether the bytes are there;
          // evicting on one made every relay hiccup look like data loss and started
          // a re-replication round against holders that were fine. `CustodySignals`
          // counts CONSECUTIVE failures per (cid, provider) — a success anywhere in
          // between clears the streak.
          if (wasConfirmed(pub)) {
            const streak = this.signals.recordFailure(cid, pub);
            this.ledger.providerLedger.liveness.record(pub, false);
            // Independence is judged on observed co-failure, so every spot check
            // feeds it — the measurement is free because the probe was going to
            // happen anyway.
            this.failureCorrelation.record(pub, false);
            if (this.signals.shouldEvict(cid, pub)) {
              console.warn(`[StorageManager] Evicting ${pub.slice(0, 12)}… from ${cid.slice(0, 16)}… after ${streak} consecutive failures`);
              tracked.confirmedProviders.delete(pub);
              // Reset backoff so the next re-replication interval fires quickly rather
              // than waiting up to 5 minutes from a previous failed-upload backoff.
              this.cidStuckCount.delete(cid);
              tracked.lastDistributed = 0;
            }
          }
        }

        if (!success && !wasConfirmed(pub)) return; // unconfirmed probe failed — skip receipt

        const unsigned = { providerPub: pub, requesterPub: myPub, cid, latencyMs, success, timestamp: Date.now() };
        const receipt: StorageReceipt = {
          ...unsigned,
          signature: this.signMsg(receiptSigningPayload(unsigned), myKeys!),
          providerSmokeAddr: provider.smokeAddr,
          responseRank,
          totalProviders,
        };
        this.net.publishStorageReceipt(receipt);
        await this.handleReceipt(receipt);
      }));
    }
  }

  // ── Block submission (via ledger + net, same as current impl) ────────────

  private async submitBlock(block: AccountBlock | EngineBlock): Promise<{ success: boolean; error?: string }> {
    const eb = block as unknown as EngineBlock;
    const result = await this.ledger.addBlock(eb);
    // Storage blocks are engine blocks now — they gossip on the engine topic, not
    // the legacy one. `addBlock` is idempotent for a block we just created and
    // applied locally, so this is the propagation step, not a second apply.
    if (result.success) this.net.publishEngineBlock(eb);
    return result;
  }

  // ── Queries ───────────────────────────────────────────────────────────────

  getReceipts(providerPub: string): StorageReceipt[] {
    return this.receipts.get(providerPub) || [];
  }

  getTrackedCids(): Map<string, { ownerPub: string; confirmedProviders: Set<string> }> {
    return this.trackedCids;
  }

  /**
   * Holders of a CID, split into the two counts that must never be conflated.
   *
   * `live` is the only one that means anything about durability: it is the
   * number of holders whose custody lease is current. `ever` is a memory of
   * confirmations received, which includes holders that have since gone away.
   * A count that mixes them is not a measurement, it is a guess — and the
   * first honest failure takes the object below the threshold the guess said
   * was met (custody.ts → liveHolders).
   *
   * Returned together so anything rendering the number can show its sample
   * size rather than a bare figure.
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
    return this.fileIndex;
  }

  /**
   * Drop file records belonging to other accounts, in memory and in IDB.
   *
   * The one-time migration off the global index: a device that ran an older
   * build has an IndexedDB store holding a record for every file it ever saw
   * announced, and `start()` loads it back — so filtering the live gossip alone
   * would leave the `O(N)` set sitting on disk forever, growing again on any
   * downgrade. Called after keys are registered, because "ours" is undecidable
   * before that: `start()` runs with `localKeys` still empty, and pruning then
   * would delete the node's own records.
   */
  async pruneForeignFileIndex(): Promise<void> {
    if (this.localKeys.size === 0) return;
    let dropped = 0;
    for (const [cid, rec] of [...this.fileIndex]) {
      if (this.localKeys.has(rec.uploaderPub)) continue;
      this.fileIndex.delete(cid);
      await this.net.deleteFileIndexRecord(cid);
      dropped++;
    }
    if (dropped > 0) {
      console.log(`[StorageManager] Dropped ${dropped} foreign file record(s) — the index is own-files-only now`);
      this.emit('file:index-updated');
    }
  }

  async announceFile(cid: string, sizeBytes: number, mimeType: string | undefined, uploaderPub: string, keys: KeyPair): Promise<void> {
    const timestamp = Date.now();
    const payload = `file:${cid}:${sizeBytes}:${uploaderPub}:${timestamp}`;
    const signature = this.signMsg(payload, keys);
    const record: FileIndexRecord = { cid, sizeBytes, mimeType, timestamp, uploaderPub };
    this.fileIndex.set(cid, record);
    await this.net.saveFileIndexRecord(record);
    this.net.publishFileAnnouncement({ ...record, signature });
    this.emit('file:index-updated');
    void this.confirmAnnouncement(cid, false, () =>
      this.net.publishFileAnnouncement({ ...record, signature }));
    // Gossip updated storage stats immediately so free-space reflects the new file on all nodes.
    this.broadcastStorageStats(uploaderPub, keys).catch(() => {});
  }

  /**
   * Publish, then CHECK, then publish again — because one fire-and-forget
   * gossip message is never enough.
   *
   * A file announcement published into a mesh with no subscriber is silently
   * dropped. The only recovery was the periodic re-announce, which runs every
   * five minutes, so a freshly uploaded file could be invisible to every
   * archive for a full interval — long enough that "the archive never got it"
   * and "the archive has not got it yet" are indistinguishable, which is
   * exactly the ambiguity that costs a day of debugging.
   *
   * So the announcement is verified the same way every other cross-node claim
   * in this codebase is: by ASKING an archive and checking the answer. Bounded
   * — four attempts over ~3 minutes, then it gives up and says so, leaving the
   * 5-minute loop as the backstop. `O(own files)`, and only while unconfirmed.
   */
  private async confirmAnnouncement(
    cid: string, expectRemoved: boolean, republish: () => void,
  ): Promise<void> {
    if (!this.archiveProbe) return;                 // no archives wired (tests)
    const what = expectRemoved ? 'withdrawal' : 'announcement';
    for (const delayMs of [5_000, 15_000, 45_000, 120_000]) {
      await new Promise((r) => setTimeout(r, delayMs));
      if (!this.net.isRunning()) return;
      const seen = await this.archiveProbe(cid).catch(() => null);
      if (seen?.present && seen.removed === expectRemoved) {
        console.log(`[StorageManager] ${what} confirmed by an archive for ${cid.slice(0, 16)}…`);
        return;
      }
      console.warn(`[StorageManager] ${what} for ${cid.slice(0, 16)}… not in any archive yet — re-publishing`);
      republish();
    }
    console.warn(`[StorageManager] ${what} for ${cid.slice(0, 16)}… still unconfirmed after 4 attempts — `
      + `leaving it to the 5-minute re-announce`);
  }

  async removeFileAnnouncement(cid: string, ownerPub: string, keys: KeyPair): Promise<void> {
    const timestamp = Date.now();
    const payload = `file-remove:${cid}:${ownerPub}:${timestamp}`;
    const signature = this.signMsg(payload, keys);
    this.fileIndex.delete(cid);
    await this.net.deleteFileIndexRecord(cid);
    this.trackedCids.delete(cid);
    this.net.deleteTrackedCid(cid);
    this.cidToSmokeAddrs.delete(cid);
    this.signals.forget(cid);
    const tombstone = { cid, uploaderPub: ownerPub, sizeBytes: 0, timestamp, removed: true, signature };
    this.net.publishFileAnnouncement(tombstone);
    this.emit('file:index-updated');
    // A withdrawal has to be LEARNABLE, so it matters even more than the
    // announcement that it reached an archive: an absent record is
    // indistinguishable from one that never arrived, and a holder that misses
    // the tombstone keeps serving content its owner withdrew.
    void this.confirmAnnouncement(cid, true, () => this.net.publishFileAnnouncement(tombstone));
    this.broadcastStorageStats(ownerPub, keys).catch(() => {});
  }

  private async reannounceTrackedFiles(): Promise<void> {
    if (!this.net.isRunning()) return;
    const records = await this.net.loadFileIndex();
    for (const rec of records) {
      const keys = this.localKeys.get(rec.uploaderPub);
      if (!keys) continue;
      const payload = `file:${rec.cid}:${rec.sizeBytes}:${rec.uploaderPub}:${rec.timestamp}`;
      const signature = this.signMsg(payload, keys);
      this.net.publishFileAnnouncement({ ...rec, signature });
    }
  }

  /** Return known provider smoke addresses for a specific CID, for targeted retrieval. */
  getCidSmokeAddrs(cid: string): string[] {
    return Array.from(this.cidToSmokeAddrs.get(cid) ?? []);
  }

  /**
   * Retrieve a block, routing to known providers for this CID first.
   * Wraps SmokeStore.retrieve() with per-CID peer hints so retrieval doesn't
   * broadcast to all peerFallbacks when we know exactly who holds the data.
   *
   * This is also where repair is triggered. A read is the cheapest liveness
   * check there is — it was going to happen anyway — so a successful one counts
   * as demand (which may raise the replica target) and a failed one says every
   * source we knew is unreachable, which is the signal to re-place the content
   * now rather than at whatever a watcher's next poll would have been.
   */
  async retrieve(cid: string, timeoutMs?: number): Promise<Uint8Array> {
    const start = Date.now();
    try {
      const data = await this.store.retrieve(cid, timeoutMs, this.getCidSmokeAddrs(cid));
      // The service time goes in with the read: rate alone cannot say whether
      // holders are loaded, and the two together give concurrency by Little's
      // Law (custody.ts → `concurrentReads`), which is what drives replication.
      this.signals.recordRead(cid, Date.now(), Date.now() - start);
      // Credit whoever served it. Unawaited: a receipt is worth less than a
      // millisecond on the read path, and losing one costs nothing because the
      // next receipt supersedes it.
      void this.creditServingPeer(cid, data.byteLength, Date.now() - start);
      return data;
    } catch (err) {
      this.repairOnReadFailure(cid);
      throw err;
    }
  }

  /** Check whether a local account is registered as a storage provider */
  isServing(pub: string): boolean {
    const provider = this.ledger.storageProviders.get(pub);
    return !!provider && provider.capacityGB > 0;
  }

  /**
   * Registered as a provider, but on a DIFFERENT device than this one.
   *
   * Custody is per-device, not per-account: the registration records the
   * `deviceId` that made it, and settlements, presence and cache requests all skip
   * an account whose registration belongs elsewhere. That is deliberate — two
   * browsers holding the same account must not both claim to hold the same
   * bytes — but it was entirely silent. Recover an account onto a second
   * browser and its Storage tab shows a full serving row that will never
   * announce, never earn and never accept a cache request, with nothing on
   * screen saying why. Reported by Lucian, 2026-08-16, after recovering bob into
   * Edge and waiting for a transfer that could not happen.
   *
   * Re-registering from this device rebinds it: `createStorageRegister` stamps
   * the current `getDeviceId()`.
   */
  registeredOnAnotherDevice(pub: string): boolean {
    const provider = this.ledger.storageProviders.get(pub);
    return !!provider && provider.capacityGB > 0 && !this.servesFromThisDevice(pub);
  }

  /**
   * May THIS device write storage blocks for this account? Fails CLOSED.
   *
   * The guard used to be "skip if the ids differ", which is false when the
   * registration carries no deviceId at all — so an empty id meant EVERY device
   * holding the account wrote storage blocks (then: heartbeats), and two unattended writers on one chain
   * fork it. Bob's chain forked at indexes 17 and 18 exactly this way on
   * 2026-08-16; the relays published the evidence and the account froze
   * permanently, which is what fraud proofs are supposed to do and is not
   * recoverable.
   *
   * So the question is no longer "is this someone else's?" but "is this
   * provably mine?" — and recovering an account onto a new device now hands you
   * a registration that stays INERT until you press Serve, which rebinds the id.
   * Raised by Lucian: recovery gives you a registration you never asked for, so
   * defaulting to serving is defaulting to a race.
   */
  private servesFromThisDevice(pub: string): boolean {
    const provider = this.ledger.storageProviders.get(pub);
    if (!provider) return false;
    const local = getDeviceId();
    return !!local && !!provider.deviceId && provider.deviceId === local;
  }

  }
