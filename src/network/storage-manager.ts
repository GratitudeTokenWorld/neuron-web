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
 */

import { EventEmitter } from '../core/events';
import { EngineLedger } from '../ledger/engine-ledger';
import type { StorageProviderState as StorageProvider } from '../engine/content/provider-ledger';
import { Libp2pNetwork, FileIndexRecord } from './libp2p-network';
import { SmokeStore } from './smoke-store';
import { AccountBlock } from '../core/dag-block';
import { KeyPair } from '../core/crypto';
import { signStorageMsg, verifyStorageMsg, receiptSigningPayload, verifyReceipt } from './storage-signing';
import { getDeviceId, getRegionHint } from './node';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
// Timing comes from the engine ONLY — a fixed-value copy elsewhere would ignore
// the `fast` dev profile, and two clocks for one thing has bitten three times.
import { STORAGE_TICK_MS, STORAGE_EPOCH_MS, MAX_OFFLINE_MS } from '../engine/content/provider-ledger';
import {
  REDUNDANCY_TARGET, MAX_REPLICA_TARGET, MIN_REPLICAS, mayReleasePublisherCopy,
  CustodySignals, planRepair, planRejoin, pollIntervalMs, liveHolders,
} from '../engine/content/custody';
import { FailureCorrelation, inferDomains } from '../engine/content/failure-domain';
import { planBySaturation, DEFAULT_CONCURRENCY, type DeviceClass } from '../engine/content/device-capacity';
import { CalibrationRun, effectiveCapacity, LADDER } from '../engine/content/calibration';
import {
  ReaderReceiptBook, ReceiptLedger, receiptPayload, MAX_RECEIPTS_PER_SETTLEMENT, resumeEvidence, isRegressionRefusal,
  type SignedReceipt,
} from '../engine/content/read-receipts';
import { readCredit, DEFAULT_TAPER, readCreditWindowMs } from '../engine/content/read-credit';
import {
  settlementDue, settlementPeriodMs, publishRecordRoot, serviceRecordRoot, STORE_SERVE_RATIO,
  storedBytesOf, MIN_SETTLE_BYTES,
} from '../engine/content/storage-settlement';
import { PresenceStore, presencePayload, type SignedPresence } from '../engine/content/presence';
// One builder for signer and verifier (SCREENING.md §3).
import { fileAnnouncePayload, fileRemovePayload } from '../engine/content/file-index';
import type { Block as EngineBlock } from '../engine/core/block';

// Every cadence is a FRACTION of the timing profile, never wall-clock, or the
// compressed `fast` profile would look broken (SCREENING.md §8).
/** How often scores are re-emitted to the UI so time-based figures stay current. */
const statsRefreshMs = () => Math.max(5_000, STORAGE_EPOCH_MS / 48);   // 30 min at production timing
const spotCheckBaseMs = () => Math.max(10_000, STORAGE_EPOCH_MS / 24); // 1 h at production timing
const receiptWindowMs = () => STORAGE_EPOCH_MS;                // one epoch of rolling receipts

// Replication constants and repair rules live in engine/content/custody.ts —
// pure and tested, which this file is not.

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
  /** Engine signature by requesterPub over `receiptSigningPayload`. */
  signature: string;
  /** Provider's smoke address — trusted for routing only on a self-receipt. */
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
   * Holders with a LIVE lease this CID already has (not merely confirmed —
   * SCREENING.md §6). Providers ignore the request once it reaches `redundancyTarget`.
   */
  confirmedProviderCount?: number;
  /**
   * The owner's target holder count (demand is observed by the OWNER, so it
   * travels with the request). ⚠ Attacker-written: receivers clamp it to
   * MAX_REPLICA_TARGET.
   */
  redundancyTarget?: number;
  /** Fallback fetch sources for new holders if the uploader is unreachable. */
  confirmedProviderSmokeAddrs?: string[];
  /** Public keys of providers selected to cache this CID */
  targetProviders: string[];
  uploaderPub: string;
  /** Uploader's smoke address to pull from; omitted once its copy is released. */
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
   * CIDs whose published bytes we have handed over (`releasePublisherCopy`).
   * In memory only: after a restart a push just fails and holders serve.
   */
  private releasedCids = new Set<string>();
  /** Asks the archives whether they hold a file record yet — injected by node.ts, which owns the relay bases. */
  private archiveProbe?: (cid: string) => Promise<{ present: boolean; removed: boolean }>;
  private reannounceInterval: ReturnType<typeof setInterval> | null = null;
  private reannounceDebounce: ReturnType<typeof setTimeout> | null = null;

  /** Third-party gossip receipts per provider, one epoch rolling (in memory). */
  private receipts: Map<string, StorageReceipt[]> = new Map();

  /** Own CIDs tracked for redundancy. `confirmedProviders` is "ever confirmed" — count live via liveHolderCount. */
  private trackedCids: Map<string, { ownerPub: string; confirmedProviders: Set<string>; additionalCids: string[]; lastDistributed: number }> = new Map();

  /** Holder smoke addresses per CID (from receipts), for targeted retrieval. */
  private cidToSmokeAddrs: Map<string, Set<string>> = new Map();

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
  /**
   * Observed co-failure between holders — how independence is judged
   * (failure-domain.ts). Fed free by existing spot checks and reads; `deviceId`
   * is only a hint.
   */
  private readonly failureCorrelation = new FailureCorrelation();

  /** What this node has read from each provider — one book per local account (the reader signs). */
  private readonly readerBooks = new Map<string, ReaderReceiptBook>();

  /**
   * Reads of each CID in the CURRENT credit window (`readCreditWindowMs`), for
   * the per-file taper. Windowed, not lifetime — a lifetime count pinned credit
   * at zero forever — and dropped wholesale on roll, which is also its remover
   * (ARCHITECTURE.md §1.1).
   */
  private readsPerCid = new Map<string, number>();
  /** Start of the window `readsPerCid` counts within. */
  private readWindowStartedAt = Date.now();

  /** Where providers say they can be reached — off-chain beacons (`content/presence.ts`). */
  private readonly presence = new PresenceStore();

  /**
   * Receipts OTHERS have handed us, waiting to be settled. Verified on arrival,
   * so nothing unsigned is stored; bounded by distinct readers, not reads.
   */
  private readonly inboundReceipts = new ReceiptLedger();
  private readonly pendingEnvelopes = new Map<string, SignedReceipt>();
  /**
   * Per-provider calibration evidence from probes WE performed — never the
   * provider's own claim. Swept with the provider set.
   */
  private readonly calibrations = new Map<string, CalibrationRun>();
  private readonly calibratedAt = new Map<string, number>();
  /**
   * How long a calibration stands — tick-derived so it compresses with
   * `STORAGE_TIMING`; a laptop's capacity can change within the hour.
   */
  private calibrationTtlMs(): number { return STORAGE_TICK_MS * 6; }

  /**
   * Concurrent reads a provider can serve. Mandatory calibration is enforced
   * HERE, not in `validate()`: uncalibrated ⇒ the smallest rung, so it can still
   * join and hold replicas (Principle 1); in consensus it would reject register
   * blocks mid-chain (ARCHITECTURE.md §8.3).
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
   * How many holders this CID should have: by saturation (measured holder
   * capacity vs observed concurrent demand, device-capacity.ts); the read-rate
   * curve is only the fallback while there is no capacity evidence.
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
   * Start a fresh per-file credit window once the old one has elapsed. The map
   * is dropped, not decayed: "one paid read per file per window" allows no
   * residue, and dropping is its remover (SCREENING.md §1).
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

  /**
   * Drop calibration and co-failure history for providers that no longer exist —
   * the maps are keyed by provider keys, which outsiders choose (SCREENING.md §1).
   */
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
      // Say why, rather than returning silently (SCREENING.md §2).
      console.log(`[StorageManager] Swept calibration/co-failure history for ${dropped} departed provider(s)`);
      this.domainCache = undefined;
    }
  }

  /**
   * Sign a read receipt for the registered provider that just served us. The
   * per-file taper is applied HERE, by the reader — the only party that knows
   * how often it fetched this file (`content/read-credit.ts`).
   */
  private async creditServingPeer(cid: string, bytes: number, latencyMs: number): Promise<void> {
    const peer = this.store.lastServedBy;
    if (!peer) return;                              // served from our own disk
    const provider = this.providerBySmokeAddr(peer);
    if (!provider) return;                          // not a registered provider
    // A read is the cheapest custody proof — it happened anyway, and the bytes
    // hashed to the CID or `retrieve` would have thrown.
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
      const send = (r: typeof receipt) => this.store.sendReadReceipt(peer, {
        receipt: r, signature: this.signMsg(receiptPayload(r), keys),
      } satisfies SignedReceipt).catch(err => {
        // Say why (SCREENING.md §2).
        console.warn(`[StorageManager] read receipt to ${peer.slice(0, 12)}… not delivered:`,
          err instanceof Error ? err.message : String(err));
        return undefined;
      });
      const reply = await send(receipt);
      // The provider holds a higher receipt of OURS (we swept or reloaded):
      // resume from it, after checking it is our own signature, and re-send once.
      let resumed: typeof receipt | null = null;
      const evidence = (reply as { resume?: unknown } | undefined)?.resume;
      for (const env of Array.isArray(evidence) ? evidence.slice(0, 2) as SignedReceipt[] : []) {
        const r = env?.receipt;
        if (!r || r.reader !== pub || r.provider !== provider || typeof env.signature !== 'string') continue;
        if (!this.verifyMsg(env.signature, receiptPayload(r), pub)) continue;
        resumed = book.resume(r) ?? resumed;
      }
      if (resumed) await send(resumed);
      break;                                        // one reader identity is enough
    }
  }

  /**
   * Settle, if this account's slot has come round and enough is owed. Rides the
   * spot-check timer, which already scales with population and jitters.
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

      // Roots committing to off-chain records (what we store, what we served),
      // so the block stays one block whatever they contain.
      const own = this.ownFileRecords();
      const roots = {
        publishRoot: publishRecordRoot(own),
        serviceRoot: serviceRecordRoot(this.ledger.providerLedger.settledFor(pub)),
        // What the settlement burns — from the same records publishRoot commits
        // to, so a validator re-derives the signed figure.
        storedBytes: storedBytesOf(own),
      };

      const res = await this.ledger.createStorageSettle(pub, keys, envelopes, due.periodIndex, roots);
      if (res.error) {
        // Say why (SCREENING.md §2).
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
    // A projection of the own-files index, not a second source that could drift.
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
   * A reader handed us a receipt: verify now (nothing unsigned is held), keep it
   * if it supersedes. If it regresses below what we hold, return the reader's own
   * higher receipts so it can resume (`resumeEvidence`) rather than stall.
   */
  private acceptReadReceipt(raw: unknown): { resume: SignedReceipt[] } | undefined {
    const env = raw as SignedReceipt | undefined;
    if (!env?.receipt || typeof env.signature !== 'string') return undefined;
    const err = this.inboundReceipts.record(env.receipt, r =>
      this.verifyMsg(env.signature, receiptPayload(r), r.reader));
    if (err) console.warn(`[StorageManager] read receipt refused: ${err}`);
    else this.pendingEnvelopes.set(`${env.receipt.reader}`, env);

    const { reader, provider } = env.receipt;
    if (!this.localKeys.has(provider)) return undefined;
    const baseline = this.ledger.providerLedger.settledFor(provider).get(reader) ?? 0;
    const candidates: SignedReceipt[] = [];
    const pending = this.pendingEnvelopes.get(reader);
    if (pending && pending !== env) candidates.push(pending);
    // Settled receipts live in our own settle blocks — O(own chain), and only
    // walked when a receipt has actually regressed.
    if (isRegressionRefusal(err) || (!err && env.receipt.bytesTotal < baseline)) {
      for (const b of this.ledger.getAccountChain(provider)) {
        if (b.type !== 'storage-settle') continue;
        for (const s of b.storage?.receipts ?? []) {
          if (s.receipt.reader === reader) candidates.push({ receipt: s.receipt, signature: s.signature });
        }
      }
    }
    const resume = resumeEvidence({ received: env.receipt, refusal: err, baseline, candidates });
    return resume.length > 0 ? { resume } : undefined;
  }

  /**
   * Receipts for the next settlement, newest per reader, capped at
   * `MAX_RECEIPTS_PER_SETTLEMENT` (the rest roll over — baselines move only on settlement).
   */
  settlementReceipts(): SignedReceipt[] {
    return [...this.pendingEnvelopes.values()].slice(0, MAX_RECEIPTS_PER_SETTLEMENT);
  }

  /**
   * Announce where this provider can be reached — a signed presence beacon,
   * off-chain because an address is ephemeral. ⚠ Rides the GLOBAL
   * storage/receipts topic (ARCHITECTURE.md §13 S5).
   */
  async broadcastStorageStats(pub: string, keys: KeyPair): Promise<void> {
    if (!this.store.isStarted() || !this.net.running) return;
    const actualBytes = await this.store.storageUsedBytes();
    const provider = this.ledger.storageProviders.get(pub);
    if (provider) provider.lastActualStoredBytes = actualBytes;
    const beacon = {
      pub,
      smokeAddr: await this.store.getSmokeHostname(),
      countryCode: getRegionHint(),
      capacityGB: provider?.capacityGB,
      storedBytes: actualBytes,
      ts: Date.now(),
    };
    const envelope: SignedPresence = { beacon, signature: this.signMsg(presencePayload(beacon), keys) };
    this.net.publishStorageReceipt(envelope as unknown as Record<string, unknown>);
  }

  /**
   * A provider announced itself: verify, store, apply routing details. Never
   * touches custody or payment — a provider holding nothing would say the same.
   * Returns true when the message was a beacon (even a refused one).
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
    // Any provider we know of, including DISCOVERED ones (other shards — almost
    // all of them), or cross-shard holders never get an address.
    const p = this.ledger.providerLedger.get(env.beacon.pub);
    if (p) {
      // A changed address means the provider is reachable again — retry what
      // was stuck now rather than after the backoff.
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
   * Retire per-counterparty state nobody can still need — each structure is
   * keyed by a party an outsider chooses, so each needs a remover (SCREENING.md §1).
   */
  private sweepObservations(now: number): void {
    // A beacon older than one lease cannot be dialled with any confidence.
    this.presence.sweep(now, MAX_OFFLINE_MS);
    // Two leases of silence: forgetting cannot revive it (a re-noted
    // registration starts from its chain time).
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
   * Walk the concurrency ladder against one provider (N simultaneous fetches per
   * rung, timed by us); the knee is its measured capacity (`content/calibration.ts`).
   * Deliberate: it probes only a holder of content we track, with a CID it holds
   * (so it cannot be aimed at a third party as a reflected DoS), and it stops at
   * the first degraded rung (the probe's cost is what is being measured).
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
      // Degraded (>10% failed) — stop climbing.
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

  /** Primary CIDs currently being cached — prevents concurrent duplicate downloads. */
  private cachingInProgress = new Set<string>();

  /**
   * File records for the files this node OWNS — never a network index (that was
   * `O(total files)`). Anything else is asked of the archives (`node.lookupFiles`;
   * ARCHITECTURE.md §8.5).
   */
  private fileIndex: Map<string, FileIndexRecord> = new Map();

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
  }

  /** Wire the archive query used to confirm announcements actually landed. */
  setArchiveProbe(probe: (cid: string) => Promise<{ present: boolean; removed: boolean }>): void {
    this.archiveProbe = probe;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    // Lets SmokeStore's two-stage fetch try the cache mesh before custody.
    this.store.setProviderClassifier((addr) => !!this.providerBySmokeAddr(addr));
    if (this.started) return;
    this.started = true;
    this.startedAt = Date.now();

    // A pushed block (POST from the uploader): mark cached and publish a receipt
    // at once. The push path exists because outbound WebRTC from a phone behind
    // strict NAT works where the provider's pull fails.
    this.store.setBlockPushHandler((cid, uploaderPub) => {
      // Fail closed, like every write path: only the registered device may claim custody.
      const myProviderPub = Array.from(this.localKeys.keys())
        .find(pub => this.servesFromThisDevice(pub));
      if (!myProviderPub) return;
      const keys = this.localKeys.get(myProviderPub);
      if (!keys || !this.net.running) return;

      // The handler must be sync.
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
      await this.handleCacheRequest(r);
    });

    // Read receipts arrive point to point on the smoke channel, not by gossip.
    this.store.onReadReceipt = (env) => this.acceptReadReceipt(env);
    this.net.watchStorageReceipts((msg) => {
      // Presence beacons and cache receipts share this topic; presence is tried first.
      if (this.acceptPresence(msg)) return;
      this.handleGossipReceipt(msg as unknown as StorageReceipt);
    });

    this.net.watchDeleteRequests(async (req) => {
      await this.handleDeleteRequest(req as unknown as DeleteRequest);
    });

    this.net.watchReplaceRequests(async (req) => {
      await this.handleReplaceRequest(req as unknown as ReplaceRequest);
    });

    const persistedIndex = await this.net.loadFileIndex();
    for (const rec of persistedIndex) this.fileIndex.set(rec.cid, rec);

    // Keep records for our OWN files only. ⚠ Still subscribed to the global
    // topic, so every announcement is received and dropped (ARCHITECTURE.md §13 S5).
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

    // Re-announce own files once the mesh forms, so archives that missed one learn it.
    setTimeout(() => this.reannounceTrackedFiles(), 5_000);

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
      this.reannounceDebounce = setTimeout(() => this.reannounceTrackedFiles(), 3_000);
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

    // ("Provider reachable again" arrives as a beacon — acceptPresence → onProviderReachable.)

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
  // ENGINE key, verified against the engine id — see storage-signing.ts for
  // why nothing here may sign or verify by hand.

  /** @see network/storage-signing — one definition, so signer and verifier cannot drift. */
  private signMsg(payload: string, keys: KeyPair): string {
    return signStorageMsg(payload, keys);
  }

  private verifyMsg(signature: unknown, payload: string, enginePub: string): boolean {
    return verifyStorageMsg(signature, payload, enginePub);
  }

  // ── Custody: who counts, and what to do about it ──────────────────────────

  /**
   * Live-lease holders of a CID, counted by failure DOMAIN — the ONLY count
   * that may satisfy a redundancy target (ARCHITECTURE.md §8.2 rule 3).
   * `confirmedProviders` alone includes holders long gone.
   */
  private liveHolderCount(confirmed: Iterable<string>, now = Date.now()): number {
    const live = liveHolders(confirmed, pub => this.ledger.isProviderLive(pub, now));
    // Domains, not keys — must agree with `planRepair` and `selectProviders`.
    const domain = this.domainOf(live);
    return new Set(live.map(domain)).size;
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
    for (const p of this.ledger.providerLedger.allProviders()) {
      const b = this.presence.get(p.pub, now, MAX_OFFLINE_MS);
      if (!b) continue;
      if (b.smokeAddr) p.smokeAddr = b.smokeAddr;
      if (b.countryCode) p.countryCode = b.countryCode;
      if (typeof b.storedBytes === 'number') p.lastActualStoredBytes = b.storedBytes;
    }
  }

  /**
   * Fallback failure domain: `deviceId` when declared, else the pub (an absent
   * id must not collapse legacy providers into one slot). Known ceiling: one
   * operator's many machines or VMs look independent here; that needs evidence
   * we do not collect (ASN, topology, attested hardware).
   */
  private providerDomain(pub: string): string {
    const p = this.providerOf(pub);
    return p?.deviceId ? `dev:${p.deviceId}` : `pub:${pub}`;
  }

  private domainCache?: { map: Map<string, string>; at: number };

  /**
   * Inferred failure domains (failure-domain.ts): self-asserted `deviceId` may
   * only MERGE holders; observed co-failure separates them. CACHED node-wide —
   * per-CID inference cost 41 ms a call (SCREENING.md §1e), and week-long
   * co-failure history cannot change materially within a quarter tick.
   */
  private domainOf(pubs: Iterable<string>): (pub: string) => string {
    const now = Date.now();
    const ttl = STORAGE_TICK_MS / 4;
    if (!this.domainCache || now - this.domainCache.at > ttl) {
      // Once over every known provider, not per CID's holders.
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
    // `pubs` is unused; an unknown holder still gets a stable identity.
    void pubs;
    return pub => map.get(pub) ?? this.providerDomain(pub);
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
    this.cidToSmokeAddrs.delete(cid);        // every known source failed; re-learn them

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
      this.runSpotChecks()
        .then(() => this.runDueCalibration())
        .then(() => this.settleIfDue())
        .catch(() => {})
        .finally(() => this.scheduleNextSpotCheck());
    }, delay);
  }

  /**
   * Calibrate ONE provider whose measurement is missing or stale, on the
   * spot-check timer. One per sweep: each probe is deliberately expensive, so
   * the whole fleet per round would be a load test on other people's machines.
   */
  private async runDueCalibration(): Promise<void> {
    if (!this.started) return;
    const now = Date.now();
    const ttl = this.calibrationTtlMs();

    // Only holders of content we track — never strangers (could be aimed at a victim).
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

    // Stalest first, so one unreachable provider cannot starve the rest.
    due.sort((a, b) => (this.calibratedAt.get(a) ?? 0) - (this.calibratedAt.get(b) ?? 0));
    const target = due[0]!;

    const cid = [...this.trackedCids.entries()]
      .find(([, t]) => t.confirmedProviders.has(target))?.[0];
    if (!cid) return;

    console.log(`[StorageManager] Calibrating ${target.slice(0, 12)}… against ${cid.slice(0, 16)}…`);
    await this.calibrateProvider(target, cid).catch(err => {
      // Say why (SCREENING.md §2).
      console.warn(`[StorageManager] Calibration of ${target.slice(0, 12)}… failed:`,
        err instanceof Error ? err.message : String(err));
    });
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

  /**
   * Fallback sources for a CacheRequest: confirmed holders plus EVERY known
   * provider address (a holder whose receipt never arrived can still serve),
   * minus `excludeAddr` and this device's providers.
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
   * Push small blocks to providers over outbound WebRTC — from behind strict
   * NAT (a phone) outbound works where the provider's inbound pull fails.
   */
  private async pushBlocksToProviders(
    cid: string,
    additionalCids: string[],
    providers: StorageProvider[],
    ownerPub?: string,
    perBlockTimeoutMs = 20_000,
  ): Promise<void> {
    // Smoke HTTP POST times out on large payloads (~4 s internal limit), so
    // only small blocks are pushed; 8 MB chunks are pulled.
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
   * Select up to `count` live providers, maximising distinct regions: rounds of
   * one weighted-random pick per `countryCode` hint — an IANA time zone, or a
   * legacy 2-letter code — with unknown as one bucket. Weight =
   * min(capacityGB, 100) × max(0.1, score); this device excluded, and at most
   * one per declared failure domain.
   */
  selectProviders(count: number): StorageProvider[] {
    const localDeviceId = getDeviceId();
    const allProviders = this.ledger.getStorageProviders();
    const now = Date.now();
    // Selection is a CUSTODY question, so the filter is the LEASE. For one tick
    // after start nothing has been observed yet, so the filter is skipped rather
    // than excluding live providers.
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

    const byCountry = new Map<string, StorageProvider[]>();
    for (const p of candidates) {
      const cc = p.countryCode ?? '__';
      const group = byCountry.get(cc) ?? [];
      group.push(p);
      byCountry.set(cc, group);
    }

    // Skip used pubs AND used machines: two keys on one device add no redundancy.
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
      // Once released we are not a source; offering ourselves makes every
      // provider time out on us first.
      const uploaderSmokeAddr = this.releasedCids.has(cid)
        ? undefined
        : await this.store.getSmokeHostname();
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
      this.pushBlocksToProviders(cid, tracked.additionalCids, additional, tracked.ownerPub).catch(() => {});
      console.log(`[StorageManager] Re-replication: ${cid.slice(0, 16)}... at ${live}/${target} live `
        + `(${tracked.confirmedProviders.size} confirmed ever) → adding ${additional.length} providers `
        + `(${fallbackAddrs.length} fallback addr(s), wait was ${(minWaitMs / 1000).toFixed(0)}s)`);

      // Still short: grow the backoff. `handleReceipt` clears it the moment a
      // new holder confirms.
      this.cidStuckCount.set(cid, stuckCount + 1);
    }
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

    const ts = Date.now();
    const payload = `cache:${cid}:${uploaderPub}:${ts}`;
    const signature = this.signMsg(payload, keys);

    // Once released we are not a source, and have nothing to push.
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

    // Push too (unawaited) — see pushBlocksToProviders.
    if (!released) {
      this.pushBlocksToProviders(cid, additionalCids, providers, uploaderPub).catch(() => {});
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
   * How many live holders can actually SERVE this cid right now? One short
   * parallel fetch each; a slow holder is not counted — this gates deleting
   * data, so the safe failure is to count fewer.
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
    // Distinguish "no address" from "asked and got nothing".
    if (proven < live.length) {
      console.log(`[StorageManager] proveCustody ${cid.slice(0, 16)}…: ${live.length} live, `
        + `${live.length - addrs.length} with no address, ${addrs.length - proven} fetch(es) failed, ${proven} proven`);
    }
    return proven;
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
    const proven = await this.proveCustody(cid, tracked.confirmedProviders);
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

  // ── Cache request handling (provider side) ────────────────────────────────

  private async handleCacheRequest(req: CacheRequest): Promise<void> {
    // Ignore once the owner reports a full live set. ⚠ The target is
    // attacker-written, so it is clamped or it could conscript capacity.
    const askedTarget = typeof req.redundancyTarget === 'number' && Number.isFinite(req.redundancyTarget)
      ? Math.min(Math.max(1, Math.floor(req.redundancyTarget)), MAX_REPLICA_TARGET)
      : REDUNDANCY_TARGET;
    if (typeof req.confirmedProviderCount === 'number' && req.confirmedProviderCount >= askedTarget) {
      console.log(`[StorageManager] handleCacheRequest: ${req.cid.slice(0, 20)}… already at ${req.confirmedProviderCount}/${askedTarget} live holders — ignoring`);
      return;
    }

    const myProviderPub = Array.from(this.localKeys.keys()).find(pub => req.targetProviders.includes(pub));
    console.log(`[StorageManager] handleCacheRequest: cid=${req.cid.slice(0, 20)}… targets=${req.targetProviders.length} additionalCids=${req.additionalCids?.length ?? 0} iAmTarget=${!!myProviderPub}`);
    if (!myProviderPub) {
      return;
    }

    // Every rejection below says WHY (SCREENING.md §2).
    const provider = this.ledger.storageProviders.get(myProviderPub);
    if (!provider || provider.capacityGB === 0) {
      console.warn(`[StorageManager] Ignoring cache request: ${myProviderPub.slice(0, 12)}… is not a registered provider here`);
      return;
    }

    // Only the registered device serves — two writers fork the chain, which freezes it.
    if (!this.servesFromThisDevice(myProviderPub)) {
      console.warn(`[StorageManager] Ignoring cache request: ${myProviderPub.slice(0, 12)}… is registered on `
        + `device ${provider.deviceId?.slice(0, 8) || '(none)'}…, this is ${getDeviceId().slice(0, 8)}…. `
        + `Press Serve here to take over custody.`);
      return;
    }

    const payload = `cache:${req.cid}:${req.uploaderPub}:${req.timestamp}`;
    if (!this.verifyMsg(req.signature, payload, req.uploaderPub)) {
      console.warn('[StorageManager] Rejected cache request - invalid signature');
      return;
    }

    if (!this.store.isStarted()) { console.warn('[StorageManager] SmokeStore not started, cannot cache'); return; }

    // Dedup: re-replication often fires before a slow download completes.
    if (this.cachingInProgress.has(req.cid)) {
      console.log(`[StorageManager] handleCacheRequest: ${req.cid.slice(0, 16)}… already caching, skipping duplicate`);
      return;
    }
    this.cachingInProgress.add(req.cid);

    const allCids = [req.cid, ...(Array.isArray(req.additionalCids) ? req.additionalCids : [])];
    // Never fetch from ourselves (our address can be in the fallback list).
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
      // Each CID is independent and held ones are skipped, so retries converge.
      // (One failure aborting the loop once kept a 101 MB file at its manifest forever.)
      const failed: string[] = [];
      for (const c of allCids) {
        if (await this.store.isCached(c).catch(() => false)) continue;   // keep what we already have
        console.log(`[StorageManager] handleCacheRequest: caching ${c.slice(0, 20)}…`);
        try {
          // 10 min per chunk — an 8 MB chunk at relay speeds (~50 KB/s) needs it.
          await this.store.cache(c, 600_000, req.uploaderSmokeAddr as string | undefined, req.uploaderPub as string | undefined, providedFallbacks);
        } catch (primaryErr) {
          // Last resort: every other known peer — one may hold it without its
          // receipt having reached anyone.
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
        await this.store.saveCacheGroup(req.cid, req.additionalCids as string[]);
      }

      const updatedStoredBytes = await this.store.storageUsedBytes();
      if (provider) provider.lastActualStoredBytes = updatedStoredBytes;

      // Self-receipt: confirms custody and carries our address.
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
   * Who uploaded this CID, as far as THIS node can prove: the owner of a CID we
   * track, or the uploader recorded at cache time (from a request it signed).
   * ⚠ `undefined` ⇒ may not delete or replace anything — fail closed. A valid
   * signature by a self-asserted `ownerPub` proves nothing (SCREENING.md §15).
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
    // Bookkeeping is gated on the same proof as the bytes — else a stranger's
    // delete stops the owner's own node tracking and repairing the file.
    if (primaryOwned) {
      const primaryCid = req.cids[0];
      this.trackedCids.delete(primaryCid);
      this.net.deleteTrackedCid(primaryCid);
      this.signals.forget(primaryCid);
      this.fileIndex.delete(primaryCid);
      this.net.deleteFileIndexRecord(primaryCid);
      this.emit('file:index-updated');
    }
    if (deleted > 0) this.broadcastStorageStatsForLocalProviders().catch(() => {});
  }

  // ── Replace request (owner initiates) ────────────────────────────────────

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

    // Stop tracking the old CID so retries don't re-distribute it.
    this.trackedCids.delete(oldCid);
    this.net.deleteTrackedCid(oldCid);
    this.signals.forget(oldCid);
    const oldAddrs = this.cidToSmokeAddrs.get(oldCid);
    if (oldAddrs) {
      this.cidToSmokeAddrs.delete(oldCid);
      const newAddrs = this.cidToSmokeAddrs.get(newCid) ?? new Set<string>();
      for (const a of oldAddrs) newAddrs.add(a);
      this.cidToSmokeAddrs.set(newCid, newAddrs);
    }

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

    // ⚠ Same ownership proof as delete (provableOwnerOf) — replace deletes too.
    const owner = await this.provableOwnerOf(req.oldCid);
    if (owner !== req.ownerPub) {
      console.warn(`[StorageManager] Rejected replace of ${req.oldCid.slice(0, 16)}: `
        + (owner ? 'ownerPub mismatch' : 'owner unknown here'));
      return;
    }

    const oldCids = [req.oldCid, ...(Array.isArray(req.oldAdditionalCids) ? req.oldAdditionalCids : [])];
    const newCids = [req.newCid, ...(Array.isArray(req.newAdditionalCids) ? req.newAdditionalCids : [])];

    // Were we a holder of the old content? Fails closed like every other path
    // (servesFromThisDevice): a provider with no deviceId is not this device.
    const myProviderPub = Array.from(this.localKeys.keys()).find(pub =>
      this.servesFromThisDevice(pub) && (this.ledger.storageProviders.get(pub)?.capacityGB ?? 0) > 0);

    const wasProvider = !!myProviderPub && await this.store.isCached(req.oldCid);

    for (const cid of oldCids) {
      await this.store.deleteBlock(cid);
    }

    // Former holders cache the new content.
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

    // If we own it, drop the old tracking and file-index entries.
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
        this.failureCorrelation.record(receipt.providerPub, true);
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
      // Learn the address for fallback and per-CID targeted retrieval.
      if (receipt.providerSmokeAddr) {
        this.store.addPeerFallback(receipt.providerSmokeAddr);
        const existing = this.cidToSmokeAddrs.get(receipt.cid) ?? new Set<string>();
        existing.add(receipt.providerSmokeAddr);
        this.cidToSmokeAddrs.set(receipt.cid, existing);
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

    // Keep one window of receipts.
    const cutoff = Date.now() - receiptWindowMs();
    const list = (this.receipts.get(receipt.providerPub) || []).filter(r => r.timestamp > cutoff);
    list.push(receipt);
    this.receipts.set(receipt.providerPub, list);

    // Rank inflates a later responder's effective latency, rewarding first-to-respond.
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
   * Spot-check the holders of each own CID in parallel (fetch + hash check);
   * arrival order ranks them. Feeds liveness, co-failure, calibration level 1
   * and third-party receipts. Under-replicated CIDs also probe unconfirmed providers.
   */
  private async runSpotChecks(): Promise<void> {
    if (!this.store.isStarted()) return;

    const myPub = Array.from(this.localKeys.keys())[0];
    const myKeys = myPub ? this.localKeys.get(myPub) : undefined;
    if (!myPub || !myKeys) return;

    const localDeviceId = getDeviceId();
    for (const [cid, tracked] of this.trackedCids) {
      const confirmedEntries = Array.from(tracked.confirmedProviders)
        .map(pub => ({ pub, provider: this.ledger.storageProviders.get(pub) }))
        .filter((e): e is { pub: string; provider: NonNullable<typeof e.provider> } =>
          !!e.provider?.smokeAddr);

      // Under-replicated: also probe unconfirmed providers, which may hold it
      // without their receipt having reached us.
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

          // The CID is the hash, so no local copy is needed to verify.
          const integrous = await this.store.verifyBlockIntegrity(cid, fetchedBytes);
          if (!integrous) {
            // Wrong bytes are proof, not a flaky link — evict at once.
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
            // Observed service renews the lease.
            this.ledger.providerLedger.liveness.record(pub, true);
            // A free level-1 calibration sample.
            this.recordProbe(pub, 1, true, latencyMs);
            if (!wasConfirmed(pub)) {
              console.log(`[StorageManager] Spot-check discovered unconfirmed provider ${pub.slice(0, 12)}… has ${cid.slice(0, 16)}…`);
            }
          }
        } catch {
          // Only a confirmed holder can be evicted (an unconfirmed probe failing is
          // expected), and only after FAILURES_BEFORE_EVICTION consecutive failures —
          // one flaky WebRTC dial is not evidence.
          if (wasConfirmed(pub)) {
            const streak = this.signals.recordFailure(cid, pub);
            this.ledger.providerLedger.liveness.record(pub, false);
            this.failureCorrelation.record(pub, false);
            if (this.signals.shouldEvict(cid, pub)) {
              console.warn(`[StorageManager] Evicting ${pub.slice(0, 12)}… from ${cid.slice(0, 16)}… after ${streak} consecutive failures`);
              tracked.confirmedProviders.delete(pub);
              // Clear the backoff so repair runs promptly.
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

  // ── Block submission ──────────────────────────────────────────────────────

  private async submitBlock(block: AccountBlock | EngineBlock): Promise<{ success: boolean; error?: string }> {
    const eb = block as unknown as EngineBlock;
    const result = await this.ledger.addBlock(eb);
    // Storage blocks are engine blocks: gossip on the engine shard topic.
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
    return this.fileIndex;
  }

  /**
   * Drop other accounts' file records from memory and IDB — the one-time
   * migration off the global index. Call after keys are registered: with
   * `localKeys` empty it would delete our own records.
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
    const signature = this.signMsg(fileAnnouncePayload({ cid, sizeBytes, uploaderPub, timestamp }), keys);
    const record: FileIndexRecord = { cid, sizeBytes, mimeType, timestamp, uploaderPub };
    this.fileIndex.set(cid, record);
    await this.net.saveFileIndexRecord(record);
    this.net.publishFileAnnouncement({ ...record, signature });
    this.emit('file:index-updated');
    void this.confirmAnnouncement(cid, false, () =>
      this.net.publishFileAnnouncement({ ...record, signature }));
    this.broadcastStorageStats(uploaderPub, keys).catch(() => {});
  }

  /**
   * Publish, then CHECK with an archive, then republish — a fire-and-forget
   * announcement into an empty mesh is silently dropped (SCREENING.md §7).
   * Four attempts over ~3 min, then the 5-minute re-announce is the backstop.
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
    const signature = this.signMsg(fileRemovePayload(cid, ownerPub, timestamp), keys);
    this.fileIndex.delete(cid);
    await this.net.deleteFileIndexRecord(cid);
    this.trackedCids.delete(cid);
    this.net.deleteTrackedCid(cid);
    this.cidToSmokeAddrs.delete(cid);
    this.signals.forget(cid);
    const tombstone = { cid, uploaderPub: ownerPub, sizeBytes: 0, timestamp, removed: true, signature };
    this.net.publishFileAnnouncement(tombstone);
    this.emit('file:index-updated');
    // A withdrawal must be LEARNABLE from an archive, or a holder that missed
    // the tombstone keeps serving withdrawn content.
    void this.confirmAnnouncement(cid, true, () => this.net.publishFileAnnouncement(tombstone));
    this.broadcastStorageStats(ownerPub, keys).catch(() => {});
  }

  private async reannounceTrackedFiles(): Promise<void> {
    if (!this.net.isRunning()) return;
    const records = await this.net.loadFileIndex();
    for (const rec of records) {
      const keys = this.localKeys.get(rec.uploaderPub);
      if (!keys) continue;
      const signature = this.signMsg(fileAnnouncePayload(rec), keys);
      this.net.publishFileAnnouncement({ ...rec, signature });
    }
  }

  /** Return known provider smoke addresses for a specific CID, for targeted retrieval. */
  getCidSmokeAddrs(cid: string): string[] {
    return Array.from(this.cidToSmokeAddrs.get(cid) ?? []);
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
      // Rate × service time = concurrency (Little's Law, custody.ts →
      // `concurrentReads`), which drives replication.
      this.signals.recordRead(cid, Date.now(), Date.now() - start);
      // Unawaited: keep it off the read path; the next receipt supersedes a lost one.
      void this.creditServingPeer(cid, data.byteLength, Date.now() - start);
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

  /**
   * May THIS device act as this account's provider? ⚠ Fails CLOSED: a missing
   * deviceId means no. Two devices writing one chain fork it, and the account
   * freezes permanently; a recovered account stays inert until Serve rebinds it.
   */
  private servesFromThisDevice(pub: string): boolean {
    const provider = this.ledger.storageProviders.get(pub);
    if (!provider) return false;
    const local = getDeviceId();
    return !!local && !!provider.deviceId && provider.deviceId === local;
  }

  }
