/**
 * Storage lifecycle on top of the engine (ARCHITECTURE.md §8–9).
 *
 * Providers register via a storage-register block and announce their address
 * in an OFF-CHAIN presence beacon (routing only, proves nothing). The lease is
 * observed service: spot checks and reads feed `CustodyLiveness`. Payment is
 * per day held and passed, stated by the relays (content/day-pay.ts).
 *
 * To store content, the owner selects providers (`selectProviders`: weighted by
 * capacity × score, spread by region hint and failure domain) up to the CID's
 * replica target, sends each a cache request at its presence address, and
 * pushes small blocks; holders pull the rest over smoke Http. Requests and
 * receipts go point to point to the parties they name — no topic carries them
 * (DECISIONS.md D8). A receipt is a NOMINATION, never evidence
 * (DECISIONS.md D7): only this node's own observations — spot checks, reads,
 * the probe a nomination triggers, custody proofs — renew a lease, admit a
 * holder or move the displayed score (never the pay).
 *
 * This class is the façade: it owns the custody state of OWN CIDs and the
 * timers, and delegates each concern to `./storage/`:
 *   selection (pure) · ownership (pure) · receipts · domains · calibration-book
 *   · presence-routing · own-files
 *   · holder-list-publisher / listed-holders (D32 (a): who holds a public file)
 *   · cache-intake (provider side) · delete-replace · spot-checks · handoff
 */

import { EventEmitter } from '../core/events';
import { EngineLedger } from '../ledger/engine-ledger';
import type { StorageProviderState as StorageProvider } from '../engine/content/provider-ledger';
import { Libp2pNetwork, FileIndexRecord } from './libp2p-network';
import type { SmokeStore, ReadObserver } from './smoke-store';
import { KeyPair } from '../core/crypto';
import { signStorageMsg, verifyReceipt, verifyStorageMsg } from './storage-signing';
import { GENESIS_QUERY_MAX } from './account-resolver';
import { deviceGroupKey, getDeviceId, getRegionHint } from './node/device';
// Timing comes from the engine ONLY — a fixed-value copy elsewhere would ignore
// the `fast` dev profile, and two clocks for one thing has bitten three times.
import { STORAGE_EPOCH_MS, STORAGE_TICK_MS, MAX_OFFLINE_MS } from '../engine/content/provider-ledger';
import {
  REDUNDANCY_TARGET, MAX_REPLICA_TARGET, MIN_REPLICAS, RELEASE_AT, mayReleasePublisherCopy,
  CustodySignals, planRepair, planRejoin, pollIntervalMs, liveHolders,
} from '../engine/content/custody';
import { planBySaturation } from '../engine/content/device-capacity';
// One builder for signer and verifier (SCREENING.md §3).
import {
  statsRefreshMs, spotCheckBaseMs, receiptWindowMs,
  isCacheRequest, isDeleteRequest, isStorageReceipt,
  type StorageReceipt, type CacheRequest, type DeleteRequest, type TrackedCid,
  type StorageMessageKind,
} from './storage/types';
import { Intakes } from './storage/intakes';
import { keptBytes, shareBytes } from './storage/kept';
import { spaceNow, whyNoRoom, type Offer, type SpaceNow } from './storage/upload-room';
import { selectionCandidates, pickSpread, fallbackAddrs, declaredDomain } from './storage/selection';
import { servesFromThisDevice, provableOwnersOf, type OwnerRecord } from './storage/ownership';
import { blockToBase64 } from '../engine/core/block-codec';
import { receiptScore } from './storage/receipts';
import { answerProviderProof, ProvenProviders } from './storage/provider-proof';
import { FailureDomains } from './storage/domains';
import { HolderProofs } from './storage/holder-proofs';
import { signBacking } from '../engine/content/holder-proof';
import { CalibrationBook, type CalibrationTransport, type ProberIdentity } from './storage/calibration-book';
import { ProviderPresence } from './storage/presence-routing';
import { OwnFiles, withdrawalRecord, type ArchiveProbe } from './storage/own-files';
import { CacheIntake } from './storage/cache-intake';
import { applyWithdrawal, handleDeleteRequest, type WithdrawalDeps } from './storage/delete-replace';
import { runSpotChecks, SpotCheckMemory, type SpotCheckDeps } from './storage/spot-checks';
import { mayAskShelf, mayAskTimed } from './storage/shelf-gate';
import { shelfPayload, type ShelfQuestion } from './smoke/shelf';
import { timedPayload } from './smoke/timed';
import { DayShelfKeeper } from './storage/day-shelf';
import { FILL_AFTER_MS, FillerKeeper, fillerRoom } from './storage/filler-keeper';
import { stopFillerWorker } from './storage/filler-maker';
import { DayChecker } from './storage/day-checks';
import { LineBook } from './storage/line-book';
import { nextOffer, OfferGrowth } from './storage/offer-growth';
import { OwnCheck } from './storage/own-check';
import { Room } from './storage/room';
import { OwnerLines, OwnPieces } from './storage/owner-lines';
import { PayRelays } from './storage/pay-relays';
import { PieceNotes } from './storage/piece-notes';
import { fileBlocks } from './smoke/pieces';
import type { PieceBlock } from '../engine/content/line-names';
import { paySoFar, collectUntil, readyPay, type MyPay, type ReadyPay } from '../engine/content/day-pay';
import { payPeriodOf } from '../engine/content/escrow';
import { dayOf } from '../engine/content/checker-draw';
import { anchorBefore } from '../engine/core/checkpoint';
import { priorityOrder } from '../engine/content/publish-commitment';
import { storageLockOf } from '../engine/core/storage-lock';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { giveNumber, mySeatsPayload, type CheckResult } from '../engine/content/day-check';
import type { ShelfPost } from '../engine/content/day-pay';
import { runTimedChecks, TimedMemory, type TimedCheckDeps } from './storage/timed-checks';
import { callPayload, Watch, type RelayWord, type StandInCall } from './storage/watch';
import { StandIn } from './storage/stand-in';
import { ListExchange } from './storage/list-exchange';
import { DroppedCopies } from './storage/dropped-copies';
import { RefusedFiles } from './storage/refused';
import { PART_SWEEPS, runShelfChecks, ShelfMemory, type ShelfCheckDeps } from './storage/shelf-checks';
import { DATA_CHECK_BYTES, DataCheckMemory, runDataChecks, type DataCheckDeps } from './storage/data-checks';
import { proveCustody, pushBlocksToProviders } from './storage/handoff';
import { cachePayload, deletePayload } from './storage/payloads';
import { GossipObservations } from './storage/gossip-observations';
import { WithdrawalClock } from './storage/withdrawal-clock';
import { admitConfirmedHolder, noteAssigned } from './storage/confirmed-holders';
import { Coming } from './storage/coming';
import { blocksByLists, isSliced, MAX_SLICE_HOLDERS, SliceFiles, slicedFromRecord, slicedRecord, type SlicedFile } from './storage/slice-files';
import { BACK_AT, beforeFromRecord, beforeRecord, ChangeOver, isChanging } from './storage/change-over';
import { SLICE_LIST_PARTS } from './smoke/slice-list';
import type { SliceRef } from './smoke/slice-source';
import { SLICES_SAFE } from '../engine/content/slice-plan';
import { SLICES_AIM, SLICES_NEEDED } from '../engine/content/slices';
import type { SlicedAt } from './smoke/slice-reads';
import { Nominations, type Nomination } from './storage/nominations';
import { StorageCommits } from './storage/storage-commits';
import type { OwnWriteGate } from './node/own-writes';
import { HolderListPublisher, type HolderListTransport } from './storage/holder-list-publisher';
import { ListedHolders, pickAcrossLists } from './storage/listed-holders';
import { numbersIn, type HolderList } from '../engine/content/holder-list';
import { kv } from './kv';
import { GIVES_GB } from '../engine/content/gives';
import { GB_BYTES } from '../engine/content/storage-price';

// Replication constants and repair rules live in engine/content/custody.ts —
// pure and tested, which this file is not.

/** Presence I/O against the relays (account-resolver.ts → postPresence / fetchPresence). */
export interface PresenceTransport {
  post(envelope: unknown): Promise<unknown>;
  /** Beacons the relays hold for `pubs`, unverified; `onBeacons` gets each relay's share as it arrives. */
  fetch(pubs: readonly string[], onBeacons?: (beacons: unknown[]) => void, onGot?: (got: unknown, asked: readonly string[]) => void): Promise<unknown[]>;
}

/**
 * How far ahead of this clock a self-receipt's timestamp may be and still move
 * an address — the presence beacons' bound (presence-routing.ts): a
 * future-dated record would win every later comparison.
 */
const SELF_ADDR_MAX_SKEW_MS = 60_000;

/**
 * An owner placing or repairing its content asks the relays for presence at
 * most this often: one GET per relay a minute, only while it has such work.
 */
export const PRESENCE_ASK_MIN_MS = 60_000;

/** The first shelf check after the start. ASSUMED: the relays and the holders' addresses are known by then. */
const FIRST_SHELF_CHECK_MS = 90_000;
/** The account whose space on this device is being given up (`leaveAs`). */
const LEAVING_KEY = 'neuronchain_leaving';
/** Files whose new copies are being pushed at one time. ASSUMED: each is ≤ 1 MB a block to up to ten devices, and a phone does it too. */
const MAX_REPAIR_PUSHES = 16;
/** With fewer live copies and none here, nobody has a place who only says that it is taking the file in. ASSUMED: half of what a file should have. */
const COMING_FROM = REDUNDANCY_TARGET / 2;

export interface SeatsTransport {
  /** What each relay answers when this device asks which holders it is drawn for. */
  seats(ask: { pub: string; ts: number; sig: string }): Promise<unknown[]>;
  /** True once every relay has it. */
  report(result: CheckResult): Promise<boolean>;
}

/** After a commit: an upload's copies need a moment to be confirmed. The hourly round takes what this one misses. ASSUMED. */
const LINES_AFTER_COMMIT_MS = 2 * 60_000;

/**
 * The genesis blocks the relays hold for these accounts and their mains — one
 * list per relay, unverified (account-resolver.ts → fetchProviderGenesis).
 */
export type GenesisTransport = (pubs: readonly string[]) => Promise<readonly (readonly string[])[]>;

export class StorageManager extends EventEmitter {
  private ledger: EngineLedger;
  private net: Libp2pNetwork;
  private store: SmokeStore;
  private localKeys: Map<string, KeyPair>;
  private spotCheckTimer: ReturnType<typeof setTimeout> | null = null;
  /** One repair pass pending after failed reads — a read retried in a loop must not stack passes. */
  private repairTimer: ReturnType<typeof setTimeout> | null = null;
  private retryInterval: ReturnType<typeof setInterval> | null = null;
  private statsRefreshInterval: ReturnType<typeof setInterval> | null = null;
  /**
   * CIDs whose published bytes we have handed over (`releasePublisherCopy`).
   * In memory only: after a restart a push just fails and holders serve.
   */
  private releasedCids = new Set<string>();
  private reannounceInterval: ReturnType<typeof setInterval> | null = null;
  private reannounceDebounce: ReturnType<typeof setTimeout> | null = null;

  /**
   * Own CIDs tracked for redundancy. `confirmedProviders` is "ever confirmed" —
   * count live via liveHolderCount — capped per CID (confirmed-holders.ts).
   */
  private trackedCids: Map<string, TrackedCid> = new Map();

  /**
   * Every CID of an own tracked file, primary and inner → the tracked primaries
   * listing it: an inner CID resolves to its owner too (`provableOwnersOf`) and
   * is never taken in for another key (cache-intake.ts). Bounded by own tracked
   * files; written and removed only with `trackedCids` (`track` / `untrack`).
   */
  private readonly ownCids = new Map<string, Set<string>>();

  /**
   * Provider → its newest self-receipt whose address was applied (time on the
   * provider's own clock — T3 — and the address). A self-receipt moves routing
   * only if signed after that and after the provider's freshest beacon, so a
   * replayed older genuine one cannot point it at a dead address. Kept only for
   * known providers and admitted holders; swept with them (`sweepObservations`).
   */
  private readonly selfAddrAt = new Map<string, { ts: number; addr: string }>();

  /**
   * Owner-signed records this node acted on, per (CID, owner) — the replay
   * guard for delete requests. Bounded (withdrawal-clock.ts).
   */
  private readonly withdrawalClock = new WithdrawalClock();

  /**
   * This node's own spot-check receipts per KNOWN provider (the displayed
   * score) and holder addresses per TRACKED CID (targeted retrieval) —
   * outsider-keyed, so admitted for known parties only, capped, and swept
   * (gossip-observations.ts).
   */
  private readonly observed: GossipObservations;

  /**
   * How beacons reach the relays and are asked of them (DECISIONS.md D8) —
   * injected by node.ts, which owns the relay bases. Unset: no presence I/O.
   */
  private presenceTransport?: PresenceTransport;

  /** What each provider got to keep lately: whose turn it is (selection.ts → pickSpread). */
  private readonly intakes = new Intakes({ network: () => this.ledger.network, referees: () => this.ledger.identityPolicy.trustedAttesters });
  private readonly sliceFiles: SliceFiles;
  private readonly changeOver: ChangeOver;

  /** Holders a receipt named, queued for this owner's own probe (nominations.ts, D7). */
  private readonly nominations: Nominations;

  /**
   * Own CID → holder → address from that holder's OWN signed receipt, so the
   * owner can prove custody before discovery has the holder. Bounded by own
   * CIDs × the capped confirmed set: kept only for admitted holders, dropped
   * on eviction, and swept in `sweepObservations` once the holder or CID is gone.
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
  /** Which human and which backing each holder has proven (D33.2): what may count, and what merges. */
  private readonly proofs: HolderProofs;
  private genesisTransport?: GenesisTransport;
  private readonly calibration: CalibrationBook;
  private readonly proven: ProvenProviders;
  private readonly presence: ProviderPresence;
  private readonly files: OwnFiles;
  private readonly holderLists: HolderListPublisher;
  /** Addresses other owners' lists led to, per file being read. */
  private readonly listed = new ListedHolders();
  /** D2: the account's storage-commit, and whether a file is covered. */
  private readonly commits: StorageCommits;
  private readonly intake: CacheIntake;
  private readonly withdrawal: WithdrawalDeps;
  private readonly spotCheckDeps: SpotCheckDeps;
  private readonly dataCheckDeps: DataCheckDeps;
  private readonly shelfCheckDeps: ShelfCheckDeps;
  private readonly timedCheckDeps: TimedCheckDeps;
  /** Drawn checks, only measured: this device as a holder, and as a checker. */
  private readonly dayShelf: DayShelfKeeper;
  /** The files nobody pays for, once a week. */
  private readonly freeShelf: DayShelfKeeper;
  private readonly dayChecker: DayChecker;
  private readonly ownCheck: OwnCheck;
  private readonly freeCheck: OwnCheck;
  /** Undefined: no place for filler on this device. */
  private readonly filler?: FillerKeeper;
  private readonly fillerCheck?: OwnCheck;
  private fillTimer: ReturnType<typeof setTimeout> | null = null;
  private relieveInterval: ReturnType<typeof setInterval> | null = null;
  private readonly ownerLines: OwnerLines;
  private readonly room: Room;
  private readonly ownPieces: OwnPieces;
  private linesTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly payRelays: PayRelays;
  private payBases: () => readonly string[] = () => [];
  private seatsTransport?: SeatsTransport;
  /** Who lost which own file lately: asked again for it only when nobody else is left. */
  private readonly dropped = new DroppedCopies();
  private readonly coming: Coming;
  /** Own files not yet given out again since the start: who was asked before may be at it still, and tells an address this device had then. Only shrinks. */
  private readonly fromBefore = new Set<string>();
  /** Files of others that are not kept here, because this device's owner said so. */
  readonly refused: RefusedFiles;
  /** Pushes of repaired copies under way: a holder that lost everything must not start them all at once. */
  private pushing = 0;
  private shelfTimer: ReturnType<typeof setTimeout> | null = null;
  /** The files held here whose owner is away, and the calls of others that hold one (watch.ts, stand-in.ts). */
  private readonly watch: Watch;
  private readonly standIn: StandIn;
  private readonly lists: ListExchange;
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private relayWord: (cid: string, owner: string) => Promise<RelayWord | undefined> = async () => undefined;

  private started = false;
  /** Start time — `selectProviders` skips the lease filter for one tick after it. */
  private startedAt = 0;
  /** Since when this node has been paused, on its own clock, or 'full' (D33.3, `setPaused`); a browser never is. */
  private paused?: number | 'full';
  /** This node is going for good (`setLeaving`). */
  private leaving = false;
  /** The key of the account this server's bytes are in, shared by every node on it (`setAccountGroup`); a browser has none. */
  private accountGroup?: { pub: string; priv: string };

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
    const sendReceipt = (to: string | undefined, receipt: StorageReceipt) => {
      if (to) void this.store.sendStorageMessage(to, 'receipt', receipt);
    };
    this.coming = new Coming({
      network: () => this.ledger.network, verify: verifyStorageMsg,
      file: cid => {
        const t = this.trackedCids.get(cid);
        return t && this.localKeys.has(t.ownerPub) ? { owner: t.ownerPub, blocks: 1 + t.additionalCids.length + (t.slices?.lists.length ?? 0), asked: p => !!t.assigned?.has(p), awaits: p => !!t.assigned?.has(p) && !t.confirmedProviders.has(p) && !this.dropped.of(cid).has(p) } : undefined;
      },
    });
    const broadcastStorageStats = (pub: string, keys: KeyPair) => this.broadcastStorageStats(pub, keys);
    const servesHere = (pub: string) => this.servesFromThisDevice(pub);

    this.proofs = new HolderProofs({
      network: () => this.ledger.network,
      identityPolicy: () => this.ledger.identityPolicy,
      heldGenesis: pub => this.ledger.getAccountChain(pub)[0],
      onProven: pub => { this.domains.invalidate(); this.saveProofsOf(pub); },
      onRenewed: pub => this.saveProofsOf(pub),
      newestBeaconOf: pub => this.presence.freshestBeacon(pub)?.ts,
      heldCut: (sub, main) => this.ledger.revokedBy(sub, main),
    });
    this.domains = new FailureDomains({
      // Held or discovered, and own holders: almost no holder's chain is held here.
      knownProviders: () => this.providersAndHolders(),
      providerOf: pub => this.providerOf(pub),
      humanOf: pub => this.proofs.countedHumanOf(pub),
      groupsOf: pub => this.proofs.groupsOf(pub),
      uncounted: pub => this.presence.pauseStandingOf(pub) === 'lapsed',
    });
    this.observed = new GossipObservations({
      isKnownProvider: pub => !!this.providerOf(pub),
      isTracked: cid => this.trackedCids.has(cid),
      knownAddrOf: pub => this.providerOf(pub)?.smokeAddr,
      windowMs: receiptWindowMs,
    });
    this.nominations = new Nominations({
      isTracked: cid => this.trackedCids.has(cid),
      probe: (cid, pub, n) => this.probeNominee(cid, pub, n),
    });
    this.calibration = new CalibrationBook({
      providerOf: pub => this.providerOf(pub),
      store,
      proberId: () => this.localPubForProbes(),
      network: () => this.ledger.network,
      identityPolicy: () => this.ledger.identityPolicy,
      prober: () => this.proberIdentity(),
      transport: () => this.calibrationTransport,
    });
    this.files = new OwnFiles({ net, localKeys, emit, broadcastStorageStats, memory: { get: key => kv().get(key), set: (key, value) => kv().set(key, value) } });
    this.holderLists = new HolderListPublisher({
      tracked: this.trackedCids,
      fileRecord: cid => this.files.index.get(cid),
      keysOf: pub => localKeys.get(pub),
      isLive: (pub, now) => ledger.isProviderLive(pub, now),
      network: () => ledger.network,
      saveTracked: (cid, tracked) => this.saveTracked(cid, tracked),
      pickStandIns: (cid, tracked, taken, count) =>
        this.selectProviders(count, taken, this.dropped.of(cid), [...tracked.assigned ?? []]).map(p => p.pub).filter(p => !tracked.slices || this.intakes.isSteady(p)),
      tell: (list, before) => this.deliver('list', list, [...list.holders, ...before]).length,
    });
    const ownWriteGate = () => this.ownWriteGate;
    this.commits = new StorageCommits({
      ledger, localKeys, filesOf: pub => this.files.filesOf(pub), ownWriteGate,
      lockFee: async (pub, mine) => this.feeLocker?.(pub, mine),
      caughtUp: async pub => this.caughtUp?.(pub) ?? false,
      written: () => this.linesSoon(),
    });
    const isProvider = (pub: string) => (this.providerOf(pub)?.capacityGB ?? 0) > 0;
    this.proven = new ProvenProviders({
      ask: (addr, nonce) => store.askProviderProof(addr, nonce),
      isProvider,
      isClaimed: addr => !!this.providerBySmokeAddr(addr),
    });
    this.room = new Room({
      store,
      offered: () => (this.ledger.storageProviders.get(this.servingPub() ?? '')?.capacityGB ?? 0) * 1024 ** 3,
      isMine: owner => { const me = this.proofs.humanOf(this.servingPub() ?? ''); return me === undefined || this.proofs.humanOf(owner) === me; },
      linesKeptDays: day => { const since = this.payRelays.linesSince(); return since === undefined ? 0 : day - dayOf(since); },
      today: () => dayOf(Date.now()),
      dropped: roots => {
        for (const root of roots) this.signals.forget(root);
        void this.broadcastStorageStatsForLocalProviders().catch(() => {});
        this.emit('storage:providers-updated');
      },
    });
    this.presence = new ProviderPresence({
      ledger, net, store,
      usedBytes: () => this.room.usedBytes(),
      regionHint: getRegionHint,
      onReachable: () => this.onProviderReachable(),
      selfAddrOf: pub => this.selfAddrAt.get(pub),
      post: env => this.presenceTransport?.post(env) ?? Promise.resolve(),
      backingsOf: pub => {
        // Only for an account whose bytes are HERE: this device's key speaks for this device's storage, the account's for its account.
        if (!this.servesFromThisDevice(pub)) return [];
        return [deviceGroupKey(), this.accountGroup].flatMap(key => key ? [signBacking(key, this.ledger.network, pub)] : []);
      },
      onBackings: env => {
        const pub = env.beacon.pub;
        if (!this.providerOf(pub) && !this.isHolder(pub)) return;   // outsider-keyed state (SCREENING.md §1)
        this.proofs.noteBackings(env);
      },
      // Since ever: for owners that is longer than a lease, so they replace it now, while it still serves.
      paused: () => (this.goesSoon() ? 0 : this.paused),
      servesAll: () => this.servesAll(),
    });
    this.refused = new RefusedFiles({
      store, kv, isOwnUpload: cid => this.ownCids.has(cid),
      dropped: cid => {
        this.signals.forget(cid);
        void this.broadcastStorageStatsForLocalProviders().catch(() => {});
        this.emit('storage:providers-updated');
      },
    });
    this.intake = new CacheIntake({
      ledger, net, store, localKeys, emit, sendReceipt,
      tell: (to, word) => { void this.store.sendStorageMessage(to, 'coming', word); },
      refuses: cid => this.refused.has(cid),
      servesFromThisDevice: servesHere,
      leaving: () => this.goesSoon(),
      localDeviceId: getDeviceId,
      isOwnUpload: cid => this.ownCids.has(cid),
      hasRoom: bytes => this.room.hasRoom(bytes),
      usedBytes: () => this.room.usedBytes(),
      clock: this.withdrawalClock,
    });
    this.withdrawal = {
      ledger, store, emit,
      clock: this.withdrawalClock,
      takingIn: (cid, owner) => this.intake.takingInFor(cid, owner),
      ownersOf: cid => this.provableOwnersOf(cid),
      // An own upload's bytes are this node's own copy: its owner's withdrawal takes them.
      releaseClaim: (cid, owner) => this.ownCids.has(cid) ? Promise.resolve(true) : store.releaseClaim(cid, owner),
      forgetOwned: (cid, owner, at) => this.forgetOwnedCid(cid, owner, at),
      broadcastLocalProviders: () => this.broadcastStorageStatsForLocalProviders(),
    };
    const asHolder = {
      addrOf: (pub: string) => this.addrOf(pub),
      sign: (q: Omit<ShelfQuestion, 'sig'>) => ({ ...q, sig: this.signMsg(shelfPayload(q), this.localKeys.get(q.owner)!) }),
      findAddresses: (pubs: string[]) => this.findAddresses(pubs),
      relayWord: (cid: string, owner: string) => this.relayWord(cid, owner),
    };
    this.watch = new Watch({
      ...asHolder, store,
      memory: { get: key => kv().get(key), set: (key, value) => kv().set(key, value) },
      me: () => this.servingPub(),
      withdrawn: (cid, owner, at) => this.applyArchiveWithdrawal(cid, owner, at),
      keepList: list => store.recordList(list),
      showList: (to, list) => this.lists.show(to, list),
      call: (to, c) => { void this.callStandIn(to, c); },
      drawSlices: (lists, random) => this.sliceFiles.drawFrom(lists, PART_SWEEPS, random),
    });
    this.standIn = new StandIn({
      ...asHolder, store,
      network: () => this.ledger.network,
      me: async () => { const pub = this.servingPub(), addr = pub && await store.getSmokeHostname(); return pub && addr ? { pub, addr } : undefined; },
      hasRoom: async () => {
        const p = this.ledger.storageProviders.get(this.servingPub() ?? '');
        return !!p && this.paused === undefined && !this.goesSoon() && await this.room.hasRoom();
      },
      isPerson: owner => this.isPerson(owner),
      takeIn: async (list, parts, sources, slices) => {
        const pub = this.servingPub();
        return !!pub && this.intake.takeInSpare({ cid: list.cid, parts, owner: list.owner, listedAt: list.timestamp }, sources, pub, slices);
      },
      taken: cid => { this.watch.noteFile(cid); void this.room.tookOver(cid).catch(() => {}); void this.broadcastStorageStatsForLocalProviders(); },
    });
    this.lists = new ListExchange({
      ...asHolder, store, standIn: this.standIn,
      network: () => this.ledger.network,
      me: () => this.servingPub(),
      sign: (payload, me) => this.signMsg(payload, this.localKeys.get(me)!),
      send: (to, msg) => { this.deliver('list', msg, [to]); },
      kept: cid => this.watch.noteFile(cid),
    });
    const drawn = {
      store,
      network: () => this.ledger.network,
      me: () => (this.servesAll() ? this.servingPub() : undefined),
      sign: (payload: string, me: string) => this.signMsg(payload, this.localKeys.get(me)!),
      referees: () => this.ledger.identityPolicy.trustedAttesters,
    };
    this.payRelays = new PayRelays({ ...drawn, bases: () => this.payBases() });
    ledger.freeBytesOf = (pub, soon) => (soon ? this.payRelays.freeSoon(pub) : this.payRelays.freeOf(pub).bytes);
    const pieces = new PieceNotes(store), book = new LineBook({
      store, pieces, network: drawn.network,
      me: () => { const me = this.servingPub(), keys = me && this.localKeys.get(me); return keys ? engineKeysFromAppPrivate(keys.priv) : undefined; },
    });
    store.onLineAsk = raw => book.answer(raw);
    store.partAgain = ref => this.partAgain(ref);
    store.sliceWanted = ref => { const f = this.slicedBy(ref.list); return !!f && this.sliceFiles.isWaiting(f.t, Date.now(), ref.number); };
    const laid = {
      ...drawn, book,
      lines: async (me: string) => (await this.payRelays.mine(me))?.map(p => p.held),
      post: (p: ShelfPost) => this.payRelays.shelf(p),
    };
    this.freeShelf = new DayShelfKeeper({ ...laid, pieces, freeDay: me => this.payRelays.freeDay(me) });
    this.dayShelf = new DayShelfKeeper({
      ...laid,
      pieces: { path: (cid, i) => pieces.path(cid, i), round: (held, wanted) => pieces.round(held, cid => wanted(cid) || this.freeShelf.has(cid)) },
      listed: (files, doubtful, day) => this.room.round(files, doubtful, day),
    });
    store.onServed = cid => this.room.read(cid);
    store.isOwnBlock = cid => this.ownCids.has(cid);
    if (store.filler) {
      this.filler = new FillerKeeper({
        ...drawn, files: store.filler, post: laid.post,
        room: async () => {
          if (this.localKeys.size === 0 || !this.servesAll()) return undefined;
          const offered = (this.ledger.storageProviders.get(this.servingPub() ?? '')?.capacityGB ?? 0) * 1024 ** 3;
          return offered === 0 || this.goesSoon() ? { aim: 0, most: 0 } : fillerRoom(offered, await store.storageUsedBytes(), this.dayShelf.shownBytes(Infinity) + this.freeShelf.shownBytes(GB_BYTES));
        },
      });
      this.fillerCheck = new OwnCheck({ ...drawn, shelf: this.filler, relays: this.payRelays, kind: 'filler' });
      store.giveWay = () => this.filler!.giveWay();
    }
    store.onDiskFull = () => void this.noRoom();
    store.onTodaysShelf = cid => this.dayShelf.has(cid) || this.freeShelf.has(cid);
    this.ownCheck = new OwnCheck({ ...drawn, shelf: this.dayShelf, relays: this.payRelays });
    this.freeCheck = new OwnCheck({ ...drawn, shelf: this.freeShelf, relays: this.payRelays, kind: 'free' });
    this.sliceFiles = new SliceFiles({
      store, fetchList: async list => { const f = this.slicedBy(list); return f && store.bringBack(f.root, list, undefined, 60_000); },
      steadyPeople: () => this.intakes.steadyPeople(),
    });
    this.changeOver = new ChangeOver({
      tracked: this.trackedCids, slices: this.sliceFiles, store,
      changed: (cid, t) => { this.releasedCids.delete(cid); this.track(cid, t); t.lastDistributed = 0; this.cidStuckCount.delete(cid); this.saveTracked(cid, t); if (this.started) this.repairSoon(); },
    });
    this.ownPieces = new OwnPieces(store, (owner, cid, from) => this.readOwnBlocks(owner, cid, from));
    this.ownerLines = new OwnerLines({
      store, network: drawn.network, sign: drawn.sign,
      owners: () => [...this.localKeys.values()].map(k => engineKeysFromAppPrivate(k.priv)),
      deviceId: getDeviceId,
      isOwn: (owner, cid) => this.files.isOwn(cid, owner),
      inSlices: cid => this.files.inSlices(cid),
      lastWithdrawal: () => this.files.lastWithdrawal(),
      filesOf: owner => priorityOrder(this.files.filesOf(owner)).flatMap(({ cid }) => {
        const t = this.trackedCids.get(cid);
        if (t?.ownerPub !== owner) return [];
        const as = (holders: Iterable<string>, numbers?: ReadonlyMap<string, number>) => ({ cid, parts: t.additionalCids, holders: [...holders].filter(p => !numbers || numbers.has(p)), numbers });
        // While it changes over, those who have it the old way come first: it still rests on them.
        return [...(isChanging(t) ? [as(t.was!.holders.filter(p => !t.confirmedProviders.has(p)), t.was!.slices?.numbers)] : []), as(t.confirmedProviders, t.slices?.numbers)];
      }),
      isLive: pub => this.ledger.isProviderLive(pub),
      goneSoon: pub => this.presence.pauseStandingOf(pub) === 'lapsed',
      blocksOf: async (owner, file, holder) => {
        const t = this.trackedCids.get(file.cid), whole = await this.ownPieces.of(owner, file);
        const slices = file.numbers && [t?.slices, t?.was?.slices].find(s => s?.numbers === file.numbers);
        if (!whole || !file.numbers) return whole;
        const rest = file.lists ? await blocksByLists(file.lists, file.numbers.get(holder)!, c => this.ownPieces.list(c, () => this.ownBlock(c, file.holders))) : slices && await this.sliceFiles.blocksAt(slices, holder), root = whole.find(b => b.cid === file.cid);
        return rest && root && [root, ...rest];
      },
      personOf: pub => this.proofs.humanOf(pub),
      addrOf: pub => this.addrOf(pub),
      findAddresses: pubs => this.findAddresses(pubs),
      given: async (owner) => (await this.payRelays.mine(owner, false))?.map(p => ({ lines: p.given, list: p.list ?? 0 })),
      post: p => this.payRelays.lines(p),
    });
    this.dayChecker = new DayChecker({
      ...drawn,
      number: (shelf, me) => giveNumber(shelf, engineKeysFromAppPrivate(this.localKeys.get(me)!.priv).priv),
      seats: async (me) => {
        const ts = Date.now();
        return this.seatsTransport?.seats({ pub: me, ts, sig: this.signMsg(mySeatsPayload(this.ledger.network, me, ts), this.localKeys.get(me)!) }) ?? [];
      },
      report: async r => await this.seatsTransport?.report(r) ?? false,
      findAddresses: pubs => this.findAddresses(pubs),
      addrOf: pub => this.addrOf(pub),
      memory: { get: key => kv().get(key), set: (key, value) => kv().set(key, value) },
    });
    const spotMemory = new SpotCheckMemory();
    this.spotCheckDeps = {
      ledger, store, localKeys,
      trackedCids: this.trackedCids,
      cidStuckCount: this.cidStuckCount,
      signals: this.signals,
      recordCoFailure: (pub, ok) => this.domains.record(pub, ok),
      recordProbe: (pub, level, ok, latencyMs) => this.calibration.recordProbe(pub, level, ok, latencyMs),
      isShort: t => (isSliced(t) ? this.sliceFiles.isShort(t.slices, this.liveOf(t)) : this.liveOf(t) < REDUNDANCY_TARGET),
      handleReceipt: receipt => this.handleReceipt(receipt),
      reconsider: cid => {
        const t = this.trackedCids.get(cid);
        if (t && t.confirmedProviders.size > 0) this.afterEvidence(cid, t, t.confirmedProviders.size, this.isHandedOff(cid), false);
      },
      localDeviceId: getDeviceId,
      noteDropped: (cid, pub) => this.dropped.note(cid, pub),
      memory: spotMemory,
    };
    const dataMemory = new DataCheckMemory();
    this.dataCheckDeps = {
      ledger, store,
      trackedCids: this.trackedCids,
      cidStuckCount: this.cidStuckCount,
      signals: this.signals,
      pauseStandingOf: pub => this.presence.pauseStandingOf(pub),
      isThere: pub => spotMemory.there.has(pub),
      noteDropped: (cid, pub) => this.dropped.note(cid, pub),
      memory: dataMemory,
      sliceOf: async (t, pub) => {
        const own = isSliced(t) ? (await this.sliceFiles.blocksAt(t.slices, pub))?.slice(t.slices.lists.length) : undefined;
        return own?.[Math.floor(Math.random() * own.length)]?.cid;
      },
    };
    this.timedCheckDeps = {
      ledger, store,
      memory: new TimedMemory(),
      trackedCids: this.trackedCids,
      pauseStandingOf: pub => this.presence.pauseStandingOf(pub),
      isMine: owner => this.localKeys.has(owner),
      sign: q => {
        const keys = this.localKeys.get(q.owner);
        return keys && { ...q, sig: this.signMsg(timedPayload(q), keys) };
      },
    };
    this.shelfCheckDeps = {
      ledger, store,
      memory: new ShelfMemory(),
      trackedCids: this.trackedCids,
      pauseStandingOf: pub => this.presence.pauseStandingOf(pub),
      isMine: owner => this.localKeys.has(owner),
      sign: q => {
        const keys = this.localKeys.get(q.owner);
        return keys && { ...q, sig: this.signMsg(shelfPayload(q), keys) };
      },
      drawSlices: async (t, of, random) => (isSliced(t) ? this.sliceFiles.draw(t, of, random) : []),
      lost: (cid, pub, why) => this.copyLost(cid, pub, why),
      shown: (cid, pubs) => { void this.letPartsGo(cid, pubs).catch(() => {}); },
      doubt: (pub, cids) => {
        if (!spotMemory.there.has(pub)) return;   // away: its lease decides
        spotMemory.doubt(pub, cids);
        dataMemory.doubt(pub, cids.filter(cid => (this.trackedCids.get(cid)?.additionalCids.length ?? 0) > 0));
      },
    };
  }

  /**
   * How many holders this CID should have: by saturation (measured holder
   * capacity vs observed concurrent demand, device-capacity.ts); the read-rate
   * curve is only the fallback while there is no capacity evidence.
   */
  private targetFor(cid: string, holders: Iterable<string>, now: number): number {
    const live = liveHolders(holders, pub => this.ledger.isProviderLive(pub, now))   // an uncounted copy's capacity must not lower the target
      .filter(pub => this.proofs.countedHumanOf(pub) !== undefined && this.presence.pauseStandingOf(pub, now) !== 'lapsed');
    // Each holder's knee, lowered to what its measured bandwidth sustains for reads of this size (D11).
    const read = this.signals.readShape(cid);
    const capacities = live.map(pub => this.calibration.capacityFor(pub, read, now));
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
    // Known = held or discovered (ProviderLedger.get): a holder of own content
    // may be on a shard this node does not hold.
    const dropped = this.calibration.sweep({ has: pub => !!this.providerOf(pub) });
    for (const pub of dropped) this.domains.forget(pub);
    if (dropped.length > 0) {
      // Say why, rather than returning silently (SCREENING.md §2).
      console.log(`[StorageManager] Swept calibration/co-failure history for ${dropped.length} departed provider(s)`);
      this.domains.invalidate();
    }
  }

  /** A block read from `addr` hashed to its name: whoever PROVED that address (S35) is alive and serving. Undefined: our own disk. */
  private async noteServed(addr: string | undefined): Promise<void> {
    const provider = addr && await this.proven.at(addr);
    if (provider && !this.localKeys.has(provider) && !this.proofs.isCut(provider)) this.ledger.providerLedger.liveness.record(provider, true);
  }

  /** Which registered provider CLAIMS a smoke address: a routing hint. A read served asks `proven` (S35). */
  private providerBySmokeAddr(addr: string): string | undefined {
    return this.ledger.providerLedger.providerAt(addr);
  }

  /**
   * Announce where this account can be reached — a signed presence beacon,
   * off-chain because an address is ephemeral, posted to the relays
   * (presence-routing.ts; DECISIONS.md D8).
   */
  async broadcastStorageStats(pub: string, keys: KeyPair): Promise<void> {
    return this.presence.broadcast(pub, keys);
  }

  /**
   * A server's download limit is used up (D33.3), since then on its own clock; undefined when it serves again. Said in
   * every beacon from now on, the first one at once. It only costs this node: owners stop placing new copies here, and
   * once it has been paused longer than a lease they stop counting the ones it holds. 'full': it serves everything and
   * refuses only new blocks (its disk), so nothing new is placed here and what it holds counts however long it lasts.
   */
  setPaused(p: number | 'full' | undefined): void {
    let next = p;
    if (typeof p === 'number') {
      if (!Number.isFinite(p)) throw new Error('setPaused: a time in ms');
      next = Math.min(Math.max(0, Math.floor(p)), Date.now());
      // While paused the earliest start stands: a later one (a caller saying "now" on every tick) would restart the
      // lease, so the copies here would never be replaced, and each call would cost a post to every relay.
      if (typeof this.paused === 'number' && next >= this.paused) return;
    }
    if (next === this.paused) return;
    this.paused = next;
    void this.repostPresence();
  }

  /**
   * The shared key of the account a server keeps its bytes in (storage-node.md §5.3), signed beside the device's key in
   * every beacon from now on, the first one at once: owners then count all nodes on that account as one copy.
   * Undefined: none, as in the browser.
   */
  setAccountGroup(key: { pub: string; priv: string } | undefined): void {
    if (key?.pub === this.accountGroup?.pub) return;
    this.accountGroup = key && { pub: key.pub, priv: key.priv };
    void this.repostPresence();
  }

  /** Everything held can be read now. Only then is it shown to checkers, who pay for it; being full takes nothing away (S88). */
  private servesAll(): boolean { return typeof this.paused !== 'number'; }

  /**
   * This node will be switched off for good. Its beacons say it is paused since ever, so owners stop counting it and copy
   * its files to others, while it serves, is checked and is paid until they have; `countedOn` says when. Taken back by false.
   */
  setLeaving(on: boolean): void {
    if (on === this.leaving) return;
    this.leaving = on;
    void this.repostPresence();
  }

  /** The same, said by a person for this device: remembered between visits, for that account alone. */
  leaveAs(pub: string, on: boolean): void {
    if (on === this.leavingAs(pub)) return;
    kv().set(LEAVING_KEY, on ? pub : '');
    void this.repostPresence();
  }
  leavingAs(pub: string | undefined): boolean {
    try { return !!pub && kv().get(LEAVING_KEY) === pub; } catch { return false; }
  }
  private goesSoon(): boolean { return this.leaving || this.leavingAs(this.servingPub()); }

  /** How large the offer on this device may grow by itself (offer-growth.ts). */
  readonly growth = new OfferGrowth(kv);
  /** What to offer instead, when the offer here is nearly full and may grow. */
  async outgrown(): Promise<{ pub: string; capacityGB: number } | undefined> {
    const pub = this.servingPub(), limit = this.growth.limitOf(pub), offered = this.ledger.storageProviders.get(pub ?? '')?.capacityGB ?? 0;
    if (!pub || limit === undefined || this.paused !== undefined || this.goesSoon() || this.room.fullAt() !== undefined) return undefined;
    const capacityGB = nextOffer(offered, await this.room.usedBytes() / GB_BYTES, limit);
    return capacityGB === undefined ? undefined : { pub, capacityGB };
  }

  /** The people whose files are paid for here, and how much that is, as the relay with the most has it; undefined: they did not all say. */
  async countedOn(pub: string): Promise<{ people: number; bytes: number } | undefined> {
    const said = await this.myPay(pub);
    return said && {
      people: new Set(said.flatMap(p => p.held.map(l => l.person))).size,
      bytes: Math.max(0, ...said.map(p => p.held.reduce((n, l) => n + l.bytes, 0))),
    };
  }

  /** What `setPaused` last set: since when, on this node's clock, or 'full'; undefined while it takes in new blocks. */
  pausedAt(): number | 'full' | undefined {
    return this.paused;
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
    // Addresses only for CIDs still tracked, and only of holders still in the
    // (capped) confirmed set — repair and spot checks remove holders too.
    const holding = new Set<string>();
    for (const [cid, byHolder] of [...this.holderAddrs]) {
      const tracked = this.trackedCids.get(cid);
      if (!tracked) { this.holderAddrs.delete(cid); continue; }
      for (const pub of [...byHolder.keys()]) {
        if (!tracked.confirmedProviders.has(pub)) byHolder.delete(pub);
        else holding.add(pub);
      }
    }
    // Self-receipt times: only for providers still known or still holding an own CID.
    for (const pub of [...this.selfAddrAt.keys()]) {
      if (!this.providerOf(pub) && !holding.has(pub)) this.selfAddrAt.delete(pub);
    }
    this.observed.sweep(now);
    this.nominations.sweep(now);
    this.intakes.sweep(pub => !!this.providerOf(pub), now);
    // A proof is kept as long as its holder: known, holding, or asked to hold.
    this.proofs.sweep(pub => !!this.providerOf(pub) || this.isHolder(pub));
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

  /** Our identity as a prober, so samples carry who measured them. */
  private localPubForProbes(): string {
    return [...this.localKeys.keys()][0] ?? 'self';
  }

  /**
   * The local account calibration results are signed as: the first with an
   * open block — one per device, so one measurement is one result however many
   * accounts share the device. Its results count only if that open is attested.
   */
  private proberIdentity(): ProberIdentity | undefined {
    for (const [pub, keys] of this.localKeys) {
      const open = this.ownerOpenOf(pub);
      if (open) return { pub, open, sign: payload => signStorageMsg(payload, keys) };
    }
    return undefined;
  }

  private calibrationTransport: CalibrationTransport | undefined;
  private ownWriteGate: OwnWriteGate | undefined;

  /** A server's rule for its own chain, over registrations and commits (node.ts → useOwnWriteGate). */
  setOwnWriteGate(gate: OwnWriteGate | undefined): void {
    this.ownWriteGate = gate;
  }

  /** Wire calibration results to the relays (node.ts, DECISIONS.md D11). */
  setCalibrationTransport(transport: CalibrationTransport): void {
    this.calibrationTransport = transport;
  }

  /** What the held signed results say about a provider's capacity — prober count included (D11). */
  calibrationOf(pub: string): ReturnType<CalibrationBook['sharedOf']> {
    return this.calibration.sharedOf(pub);
  }

  /** Wire presence to the relays (node.ts). */
  setPresenceTransport(transport: PresenceTransport): void {
    this.presenceTransport = transport;
  }

  /** Wire signed holder lists to the relays (node.ts, D32 (a)). */
  setHolderListTransport(transport: HolderListTransport): void {
    this.holderLists.setTransport(transport);
  }

  /** Wire the genesis query to the relays (node.ts, D33.2). */
  setGenesisTransport(transport: GenesisTransport): void {
    this.genesisTransport = transport;
  }

  /** Every provider known here and every holder of an own CID. O(own + followed + discovery pages). */
  private providersAndHolders(): Set<string> {
    const pubs = new Set<string>();
    for (const t of this.trackedCids.values()) for (const pub of t.confirmedProviders) pubs.add(pub);
    for (const p of this.ledger.getStorageProviders()) pubs.add(p.pub);
    return pubs;
  }

  /** Does `pub` hold, or was it asked to hold, an own CID? */
  private isHolder(pub: string): boolean {
    for (const t of this.trackedCids.values()) if (t.confirmedProviders.has(pub) || t.assigned?.has(pub)) return true;
    return false;
  }

  /**
   * Ask the relays which human is behind each provider and holder not shown
   * yet, and check the answers (holder-proofs.ts). Holders of own content
   * first; one page of GENESIS_QUERY_MAX per ask, in a random order, so those
   * no relay ever shows cannot keep the others waiting. Nothing to ask once
   * all are shown: a proof is remembered.
   */
  async showHumans(): Promise<void> {
    if (!this.genesisTransport) return;
    const known = [...this.providersAndHolders()].filter(pub => !this.proofs.isCut(pub));
    const unshown = new Set(known.filter(pub => this.proofs.humanOf(pub) === undefined));
    // Shown devices after those, in what room is left: their main's revoke comes after the genesis that showed them.
    const devices = known.filter(pub => !unshown.has(pub) && this.proofs.isDevice(pub));
    if (unshown.size === 0 && devices.length === 0) return;
    const order = new Map([...unshown, ...devices].map(pub => [pub, Math.random() + (unshown.has(pub) ? (this.isHolder(pub) ? 0 : 1) : 2)]));
    const asked = [...order.keys()].sort((a, b) => order.get(a)! - order.get(b)!).slice(0, GENESIS_QUERY_MAX);
    const shown = this.proofs.ingest(await this.genesisTransport(asked).catch(() => []), asked);
    const missing = asked.filter(pub => unshown.has(pub)).length - shown;
    if (missing > 0) {
      // Say why (SCREENING.md §2): these hold and serve, and count for nothing.
      console.log(`[StorageManager] ${missing} provider(s) not counted as copies: no relay showed which person is behind them`);
    }
    if (shown > 0) this.onProviderReachable();   // what waited for a countable provider need not sit out its backoff
  }

  /** Ask the relays where these can be reached: their own signed beacons, used through `addrOf` only. */
  private async findAddresses(pubs: string[]): Promise<void> {
    if (pubs.length === 0 || !this.presenceTransport) return;
    for (const env of await this.presenceTransport.fetch(pubs).catch(() => [])) this.presence.accept(env);
  }

  /** Is this account a person's, or a device of one? Asked of the relays, and checked here (holder-proofs.ts). */
  private async isPerson(pub: string): Promise<boolean> {
    if (this.proofs.countedHumanOf(pub) === undefined && this.genesisTransport) {
      this.proofs.ingest(await this.genesisTransport([pub]).catch(() => []), [pub]);
    }
    return this.proofs.countedHumanOf(pub) !== undefined;
  }

  /** The provider account served from this device. */
  private servingPub(): string | undefined {
    return [...this.localKeys.keys()].find(pub => this.isServing(pub) && this.servesFromThisDevice(pub));
  }

  setSeatsTransport(t: SeatsTransport): void { this.seatsTransport = t; }
  setPayBases(bases: () => readonly string[]): void { this.payBases = bases; }

  /** What each referee has of this account in the daily pay: its lines, and its person's pay. Undefined: one of them did not answer. */
  async myPay(pub: string): Promise<MyPay[] | undefined> { return this.localKeys.has(pub) ? this.payRelays.mine(pub) : undefined; }
  /** What the next checkpoint of this account would collect; undefined: nothing, or the relays did not all say. Only a person's main chain collects. */
  async readyPay(pub: string, now = Date.now()): Promise<ReadyPay | undefined> {
    const anchor = this.ledger.isSubAccount(pub) ? undefined : anchorBefore(this.ledger.getAccountChain(pub), Infinity), said = anchor && await this.myPay(pub);
    return said && readyPay(said, anchor!.paidThrough, payPeriodOf(dayOf(now)));
  }
  /** This account's pay as the Storage tab shows it; undefined: the relays did not all say. `ready` is absent on a device of an account: its main collects,
   *  and `waiting` is what lies there for it, the oldest of it until `until`. */
  async payFigures(pub: string, now = Date.now()): Promise<{ days: number; soFar: bigint; ready?: bigint; waiting?: { amount: bigint; until: number } } | undefined> {
    const said = await this.myPay(pub), period = payPeriodOf(dayOf(now)), open = said && paySoFar(said, period);
    if (!open) return undefined;
    const anchor = this.ledger.isSubAccount(pub) ? undefined : anchorBefore(this.ledger.getAccountChain(pub), Infinity);
    if (anchor) return { days: open.days, soFar: open.amount, ready: readyPay(said, anchor.paidThrough, period)?.amount ?? 0n };
    // A relay that has not seen the main's last checkpoint yet would promise again what that collected.
    const through = said.map(p => p.pay?.through), w = through.every((t): t is number => t !== undefined) ? readyPay(said, Math.max(...through), period) : undefined;
    return { days: open.days, soFar: open.amount, ...(w ? { waiting: { amount: w.amount, until: collectUntil(w.oldest) } } : {}) };
  }

  private linesSoon(): void {
    if (!this.started) return;
    if (this.linesTimer) clearTimeout(this.linesTimer);
    this.linesTimer = setTimeout(() => { this.linesTimer = null; void this.giveLines(); }, Math.min(LINES_AFTER_COMMIT_MS, spotCheckBaseMs()));
  }
  private async giveLines(): Promise<void> {
    try {
      await this.ownPieces.forget(this.trackedCids);
      await this.ownerLines.round();
    } catch (err) { console.warn('[StorageManager] no lines given:', err); }
  }

  /** The blocks of an own file from its root, here or at a holder; no read of the app, so nobody is credited for it. */
  private async readOwnBlocks(owner: string, cid: string, from: readonly string[]): Promise<PieceBlock[] | undefined> {
    const t = this.trackedCids.get(cid), keys = this.localKeys.get(owner);
    if (!keys) return undefined;
    const bytes = await this.ownBlock(cid, from);
    return bytes && fileBlocks(cid, bytes, t?.additionalCids, keys);
  }
  private async ownBlock(cid: string, from: readonly string[]): Promise<Uint8Array | undefined> {
    const here = await this.store.getBlock(cid).catch(() => null);
    for (const pub of here ? [] : from.slice(0, 3)) {
      const addr = this.addrOf(pub), got = addr && await this.store.fetchBlockFromProvider(addr, cid, 20_000).catch(() => null);
      if (got && await this.store.verifyBlockIntegrity(cid, got)) return got;
    }
    return here ?? undefined;
  }

  /** Writes the checkpoint that locks an account's storage fee (node.ts); resolves to why not. */
  setFeeLocker(f: (pub: string, mine: boolean) => Promise<string | undefined>, caughtUp: (pub: string) => Promise<boolean>): void { this.feeLocker = f; this.caughtUp = caughtUp; }
  private caughtUp?: (pub: string) => Promise<boolean>;
  private feeLocker?: (pub: string, mine: boolean) => Promise<string | undefined>;

  /** Wire what the relays, all of them, say about a file (node.ts). */
  setRelayWord(ask: (cid: string, owner: string) => Promise<RelayWord | undefined>): void {
    this.relayWord = ask;
  }

  private async callStandIn(to: string, c: Pick<StandInCall, 'list' | 'parts' | 'missing' | 'part'>): Promise<void> {
    const from = this.servingPub(), keys = from && this.localKeys.get(from), addr = await this.store.getSmokeHostname();
    if (!from || !keys || !addr) return;
    const call = { ...c, from, addr, to, ts: Date.now() };
    this.deliver('stand-in', { ...call, sig: this.signMsg(callPayload(this.ledger.network, call), keys) }, [to]);
  }

  private lastPresenceAsk = 0;

  /**
   * Ask again before placing or repairing own content, at most once per
   * PRESENCE_ASK_MIN_MS. Beacons once streamed in on a topic; since D8 an
   * owner whose providers came up after its last ask would know none of
   * their addresses until the 10-min discovery poll. Runs only while own
   * content needs placing: O(own).
   */
  private async askPresenceIfStale(): Promise<void> {
    if (Date.now() - this.lastPresenceAsk < PRESENCE_ASK_MIN_MS) return;
    await Promise.all([this.refreshPresence().catch(() => 0), this.showHumans()]);
  }

  /**
   * Ask the relays where the accounts this node deals with can be reached:
   * every provider it knows (the selection pool — own shards plus the
   * discovery page), the holders of its own CIDs, and `extra` (a file's
   * uploader, before a read). Bounded by own + followed + one discovery page,
   * never the network (DECISIONS.md D8). Each beacon is verified; a provider's
   * address also becomes a fetch fallback, which is how a reader finds the
   * custody copies of a CID it was only given. Returns how many beacons the
   * relays answered (each refused or applied on its own merits).
   *
   * `listed` — keys a holder list names — are asked about too, but their
   * addresses serve that file's reads only, never the general fallbacks.
   * `onAnswer` runs after each relay's beacons are applied.
   */
  async refreshPresence(
    extra: readonly string[] = [], listed: readonly string[] = [], onAnswer?: () => void,
  ): Promise<number> {
    if (!this.presenceTransport) return 0;
    this.lastPresenceAsk = Date.now();
    const pubs = new Set<string>(extra);
    for (const p of this.ledger.providerLedger.allProviders()) pubs.add(p.pub);
    for (const t of this.trackedCids.values()) {
      for (const pub of t.confirmedProviders) pubs.add(pub);
      for (const pub of t.assigned ?? []) pubs.add(pub);
    }
    const asked = new Set([...pubs, ...listed]);
    for (const pub of this.localKeys.keys()) { pubs.delete(pub); asked.delete(pub); }
    if (asked.size === 0) return 0;
    const apply = (envelopes: readonly unknown[]): number => {
      let answered = 0;
      for (const env of envelopes) if (this.presence.accept(env)) answered++;
      const now = Date.now();
      this.presence.applyKnown(now);
      for (const pub of pubs) {
        const addr = this.providerOf(pub)?.smokeAddr ?? this.presence.freshestBeacon(pub, now)?.smokeAddr;
        if (addr) this.store.addPeerFallback(addr);
      }
      return answered;
    };
    // Applied as they come only for a read that waits; the final pass is the count, over all of them.
    const early = onAnswer && ((beacons: unknown[]) => { apply(beacons); onAnswer(); });
    return apply(await this.presenceTransport.fetch([...asked], early, (got, of) => this.intakes.heard(got, of)).catch(() => []));
  }

  /**
   * Before reading a file of someone else's: find where its `uploaders`, the
   * known providers, and the holders its verified `lists` name can be reached
   * (D32 (a)). An address comes only from the holder's own signed beacon, so a
   * list cannot aim readers at a party that never joined.
   *
   * `onFound` runs once a listed holder's address is ready for the read, which
   * need not wait for the other relays. `isCurrent` turns false when the caller
   * has asked again with more lists: this ask then no longer writes.
   */
  async learnSources(
    cid: string, uploaders: readonly string[], lists: readonly HolderList[],
    onFound: () => void = () => {}, isCurrent: () => boolean = () => true,
  ): Promise<void> {
    const keys = pickAcrossLists(lists, pub => this.localKeys.has(pub)), sliced = lists.filter(l => l.slices);
    // Stand-ins may have it when its holders are gone (watch.ts); most do not, so they are asked only then.
    const standIns = pickAcrossLists(lists.map(l => ({ holders: l.standIns })), pub => this.localKeys.has(pub) || keys.includes(pub));
    const own = await this.store.getSmokeHostname().catch(() => undefined);
    const note = (final: boolean) => {
      const addrsOf = (pubs: readonly string[]) => pubs.map(pub => this.addrOf(pub)).filter((a): a is string => !!a && a !== own);
      let addrs = addrsOf(keys);
      if (final && addrs.length < 3) addrs = [...addrs, ...addrsOf(standIns)];
      // With fewer than ten of its slices the stand-ins are asked too: one that was called has its own.
      const slices = sliced.map(l => this.sliceSources(l.slices!.lists, numbersIn(l)!, l.holders, own));
      if (!isCurrent() || (addrs.length === 0 && !final) || (!final && slices.length > 0 && slices.length === lists.length && !slices.some(s => s.at.size >= SLICES_NEEDED))) return;
      this.listed.set(cid, addrs, Date.now(), slices);
      if (addrs.length > 0) onFound();
    };
    await this.refreshPresence(uploaders, [...new Set([...keys, ...standIns, ...sliced.flatMap(l => [...l.holders, ...l.standIns])])], () => note(false));
    note(true);
  }

  /** Number → where it can be had: of `first`, and of the others only if those are too few. */
  private sliceSources(lists: readonly string[], numbers: ReadonlyMap<string, number>, first: readonly string[], own?: string): SlicedAt {
    const at = (pubs: Iterable<string>) => new Map([...pubs].flatMap(p => { const a = this.addrOf(p), n = numbers.get(p); return a && a !== own && n !== undefined ? [[n, [a]] as const] : []; }));
    const some = at(first);
    return { lists, at: some.size >= SLICES_NEEDED ? some : at(numbers.keys()) };
  }

  /** Wire the archive query used to confirm announcements actually landed. */
  setArchiveProbe(probe: ArchiveProbe): void {
    this.files.setArchiveProbe(probe);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    // Lets SmokeStore's two-stage fetch try the cache mesh before custody.
    this.store.setProviderClassifier((addr) => !!this.providerBySmokeAddr(addr));
    if (this.started) return;
    this.started = true;
    this.startedAt = Date.now();

    this.store.setBlockPushHandler({
      admit: (cid, bytes) => this.intake.admitPush(cid, bytes),
      received: (cid, bytes) => this.intake.onBlockPushed(cid, bytes),
    });

    // Tracked CIDs survive restarts.
    const persisted = await this.net.loadTrackedCids();
    for (const rec of persisted) {
      this.fromBefore.add(rec.cid);
      this.track(rec.cid, {
        ownerPub: rec.ownerPub,
        confirmedProviders: new Set(rec.confirmedProviders),
        additionalCids: rec.additionalCids,
        lastDistributed: rec.lastDistributed,
        publishedAt: rec.publishedAt,
        assigned: new Set(rec.assignedProviders ?? []),
        listed: rec.listed,
        proofs: rec.proofs,
        slices: slicedFromRecord(rec.slices),
        was: beforeFromRecord(rec.was), changedAt: rec.changedAt, letGo: rec.letGo,
      });
      for (const pub of rec.confirmedProviders) if (rec.proofs?.[pub]) this.proofs.restore(pub, rec.proofs[pub]);
    }
    this.domains.invalidate();
    // After the own CIDs are known: held bytes no request claimed expire too.
    void this.intake.adoptUnclaimed().catch(() => {}).then(() => this.refused.dropAll());

    // Every storage message arrives point to point on the smoke channel: none rides a topic (DECISIONS.md D8).
    this.store.onProviderProof = async (nonce) => answerProviderProof(
      nonce, await this.store.getSmokeHostname(), this.localKeys, pub => (this.providerOf(pub)?.capacityGB ?? 0) > 0);
    this.store.mayAskShelf = async (q) => mayAskShelf(q, {
      address: await this.store.getSmokeHostname(),
      claims: cid => this.store.readClaims(cid), partsOf: root => this.store.partsOf(root), takingIn: root => this.standIn.takingIn(root),
      ownerAsked: owner => this.watch.ownerAsked(owner),
      outdated: (asker, list) => { void this.lists.handOver(asker, list); },
    });
    this.store.mayAskTimed = async (q) => mayAskTimed(q, { address: await this.store.getSmokeHostname(), claims: cid => this.store.readClaims(cid) });
    this.store.onDayAsk = async raw => await this.dayShelf.admit(raw) ?? await this.freeShelf.admit(raw) ?? this.filler?.admit(raw);
    this.store.onStorageMessage = (kind, msg) => { void this.onStorageMessage(kind, msg); };
    this.store.onCustodyLost = (files) => { void this.dropLostCustody(files); };
    // Every app read reports here (PROPOSALS D10).
    this.store.readObserver = this.readObserver();

    await this.files.load();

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
    this.retryInterval = setInterval(() => {
      void this.retryUnconfirmedDistributions();
      void this.holderLists.publishDue().catch(() => {});
      for (const pub of this.localKeys.keys()) void this.commits.settle(pub).catch((e: unknown) => console.warn('[StorageManager] what is stored was not stated:', e));
    }, 30_000);

    this.scheduleNextSpotCheck();
    this.scheduleNextShelfCheck(true);
    this.scheduleNextWatch();
    this.scheduleNextFill(FILL_AFTER_MS);
    if (this.store.filler?.tight) this.relieveInterval = setInterval(() => { void this.filler!.relieve().catch(err => console.warn('[StorageManager] filler did not give way:', err)); }, 10_000);

    // Sweep observations and re-emit so time-based figures stay current.
    // Re-post presence on the same cadence: a relay holds beacons in memory, so
    // a restart there forgets them, and a beacon routes for one lease only.
    this.statsRefreshInterval = setInterval(() => {
      this.sweepObservations(Date.now());
      void this.repostPresence();
      void this.ownCheck.round().then(() => this.freeCheck.round()).then(() => this.fillerCheck?.round()).catch(err => console.warn('[StorageManager] today\'s check by a relay stopped:', err));
      this.emit('storage:providers-updated');
    }, statsRefreshMs());

    for (const pub of this.localKeys.keys()) this.commits.scheduleLock(pub, statsRefreshMs());
    // Re-announce own files, and withdrawals no archive has shown yet, every 5 min — the backstop for OwnFiles.confirm.
    this.reannounceInterval = setInterval(() => this.files.reannounce(), 5 * 60 * 1000);

    console.log('[StorageManager] Started');
  }

  stop(): void {
    this.commits.stop();
    if (!this.started) return;
    this.started = false;
    if (this.spotCheckTimer) { clearTimeout(this.spotCheckTimer); this.spotCheckTimer = null; }
    if (this.shelfTimer) { clearTimeout(this.shelfTimer); this.shelfTimer = null; }
    if (this.linesTimer) { clearTimeout(this.linesTimer); this.linesTimer = null; }
    if (this.watchTimer) { clearTimeout(this.watchTimer); this.watchTimer = null; }
    if (this.fillTimer) { clearTimeout(this.fillTimer); this.fillTimer = null; }
    if (this.relieveInterval) { clearInterval(this.relieveInterval); this.relieveInterval = null; }
    stopFillerWorker();
    if (this.repairTimer) { clearTimeout(this.repairTimer); this.repairTimer = null; }
    if (this.statsRefreshInterval) { clearInterval(this.statsRefreshInterval); this.statsRefreshInterval = null; }
    if (this.reannounceInterval) { clearInterval(this.reannounceInterval); this.reannounceInterval = null; }
    if (this.retryInterval) { clearInterval(this.retryInterval); this.retryInterval = null; }
    if (this.reannounceDebounce) { clearTimeout(this.reannounceDebounce); this.reannounceDebounce = null; }
    console.log('[StorageManager] Stopped');
  }

  /** Wipe all in-memory distribution state — call on testnet reset before page reload. */
  resetState(): void {
    this.trackedCids.clear();
    this.ownCids.clear();
    this.pendingCids.clear();
    this.cidStuckCount.clear();
    this.observed.clear();
    this.nominations.clear();
    this.files.clear();
    this.holderLists.clear();
    this.listed.clear();
    this.watch.clear();
    this.standIn.clear();
    this.changeOver.clear();
    this.lists.clear();
    this.signals.clear();
    this.withdrawalClock.clear();
    this.selfAddrAt.clear();
    this.proofs.clear();
    this.domains.invalidate();
  }

  // ── Message signing ───────────────────────────────────────────────────────
  // ENGINE key, verified against the engine id — see storage-signing.ts for
  // why nothing here may sign or verify by hand.

  /** @see network/storage-signing — one definition, so signer and verifier cannot drift. */
  private signMsg(payload: string, keys: KeyPair): string {
    return signStorageMsg(payload, keys);
  }

  /** Track an own CID — the one writer of `trackedCids` and its index `ownCids`. */
  private track(cid: string, entry: TrackedCid): void {
    const prev = this.trackedCids.get(cid);
    if (prev && prev !== entry) this.unindexOwn(cid, prev);
    this.trackedCids.set(cid, entry);
    for (const c of [cid, ...entry.additionalCids, ...entry.slices?.lists.map(l => l.cid) ?? []]) {
      let primaries = this.ownCids.get(c);
      if (!primaries) this.ownCids.set(c, (primaries = new Set()));
      primaries.add(cid);
    }
  }

  /**
   * Stop tracking an own CID, and everything keyed by it with it — a staging
   * retry left behind would sign a cache request NEWER than the withdrawal and
   * re-track the file (withdrawal-clock.ts). `onDisk` 'stays': the caller sees to the record there.
   */
  private untrack(cid: string, onDisk: 'goes' | 'stays' = 'goes'): void {
    const entry = this.trackedCids.get(cid);
    this.trackedCids.delete(cid);
    if (entry) this.unindexOwn(cid, entry);
    this.pendingCids.delete(cid);
    this.cidStuckCount.delete(cid);
    this.signals.forget(cid);
    this.nominations.forgetCid(cid);
    if (onDisk === 'goes') this.net.deleteTrackedCid(cid);
  }

  private unindexOwn(cid: string, entry: TrackedCid): void {
    for (const c of [cid, ...entry.additionalCids, ...entry.slices?.lists.map(l => l.cid) ?? []]) {
      const primaries = this.ownCids.get(c);
      primaries?.delete(cid);
      if (primaries?.size === 0) this.ownCids.delete(c);
    }
  }

  /**
   * Does an own tracked file other than `primary` list this CID? Identical
   * bytes published twice share their content and chunk CIDs, so withdrawing
   * or releasing one file must leave what the other still needs.
   */
  private listedByOtherOwnFile(cid: string, primary: string, unless: (other: string) => boolean = () => false): boolean {
    for (const p of this.ownCids.get(cid) ?? []) if (p !== primary && !unless(p)) return true;
    return false;
  }

  /** A file's CIDs, its own first, without those another own file lists too. */
  notShared(cids: string[]): string[] { return cids.filter((c, i) => i === 0 || !this.listedByOtherOwnFile(c, cids[0]!)); }

  /** What goes when somebody no longer wants an own file on this device. Of one in slices not the root and the lists: without them nobody makes a lost slice again. */
  dropsHere(cid: string): string[] {
    const t = this.trackedCids.get(cid), cids = this.notShared([cid, ...t?.additionalCids ?? []]);
    if (t && isChanging(t)) return [];   // needed until the new form is complete; then it goes by itself
    if (!t || !isSliced(t)) return cids;
    t.letGo = true;
    this.saveTracked(cid, t);
    return cids.slice(1);
  }
  /** Files whose copy this device has let go, as far as its parts go. */
  private readonly isLetGo = (root: string): boolean => this.releasedCids.has(root) || this.trackedCids.get(root)?.letGo === true;
  /** The own file this slice list is of. */
  private slicedBy(list: string): { root: string; t: TrackedCid & { slices: SlicedFile } } | undefined {
    for (const root of this.ownCids.get(list) ?? []) {
      const t = this.trackedCids.get(root);
      if (t && isSliced(t) && t.slices.lists.some(l => l.cid === list)) return { root, t };
    }
    return undefined;
  }

  /** The own tracked file that lists this CID, as its primary or an inner CID. */
  private ownTrackedOf(cid: string): TrackedCid | undefined {
    const direct = this.trackedCids.get(cid);
    if (direct) return direct;
    for (const primary of this.ownCids.get(cid) ?? []) {
      const entry = this.trackedCids.get(primary);
      if (entry) return entry;
    }
    return undefined;
  }

  private readonly provenSinceSave = new Set<string>();

  /**
   * Save what a holder proved with each own file it holds, or a restart would
   * forget it. A page of proofs is learnt in one go, so each file is written once.
   */
  private saveProofsOf(pub: string): void {
    this.provenSinceSave.add(pub);
    if (this.provenSinceSave.size > 1) return;
    queueMicrotask(() => {
      const pubs = [...this.provenSinceSave];
      this.provenSinceSave.clear();
      for (const [cid, t] of this.trackedCids) if (pubs.some(p => t.confirmedProviders.has(p))) this.saveTracked(cid, t);
    });
  }

  /** Persist one tracked CID as it stands — the one writer, so no field is dropped. */
  private saveTracked(cid: string, tracked: TrackedCid): void {
    const proofs = Object.fromEntries([...tracked.confirmedProviders]
      .flatMap(pub => { const p = this.proofs.proofOf(pub); return p ? [[pub, p] as const] : []; }));
    tracked.proofs = Object.keys(proofs).length > 0 ? proofs : undefined;
    this.net.saveTrackedCid({
      cid, ownerPub: tracked.ownerPub,
      confirmedProviders: Array.from(tracked.confirmedProviders),
      additionalCids: tracked.additionalCids,
      lastDistributed: tracked.lastDistributed,
      publishedAt: tracked.publishedAt,
      assignedProviders: tracked.assigned ? [...tracked.assigned] : undefined,
      listed: tracked.listed,
      proofs: tracked.proofs,
      slices: slicedRecord(tracked.slices),
      was: beforeRecord(tracked.was), changedAt: tracked.changedAt, letGo: tracked.letGo,
    });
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

  /** The same of a tracked file: of one in slices, the slices that count (engine/content/slice-plan.ts). */
  private liveOf(t: TrackedCid, now = Date.now()): number {
    return isSliced(t) ? this.sliceFiles.live(t, pub => this.ledger.isProviderLive(pub, now), this.domains.domainOf()) : this.liveHolderCount(t.confirmedProviders, now);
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
      + `(${this.liveOf(tracked)} live holder(s))`);
    this.repairSoon();
  }

  /** One repair pass a second from now, however many losses ask for it. */
  private repairSoon(): void {
    this.repairTimer ??= setTimeout(() => {
      this.repairTimer = null;
      void this.retryUnconfirmedDistributions();
    }, 1_000);
  }

  /** A holder shown not to have an own file: it counts no more, and the copy is made again now, not at the next tick. */
  private copyLost(cid: string, pub: string, why: string): void {
    const tracked = this.trackedCids.get(cid);
    if (!tracked?.confirmedProviders.delete(pub)) return;
    console.warn(`[StorageManager] ${pub.slice(0, 12)}… no longer counts for ${cid.slice(0, 16)}…: ${why}`);
    this.dropped.note(cid, pub);
    this.cidStuckCount.delete(cid);
    tracked.lastDistributed = 0;
    this.saveTracked(cid, tracked);
    this.emit('storage:providers-updated', { cid, count: tracked.confirmedProviders.size });
    if (this.started) this.repairSoon();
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
      // A server's space keeper: the leased blocks become spares, kept but first to go under pressure.
      if (plan.lapsed) await this.store.noteLapsed().catch(() => {});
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
   * Files this node's disk lost on its own (a server evicting under a lowered limit, or a disk gone): no receipt or
   * proof claims them, what is left of them stays as spares (SmokeStore.dropLost), and presence is re-posted.
   */
  private async dropLostCustody(files: string[]): Promise<void> {
    console.warn(`[StorageManager] Custody lost here for ${files.length} file(s): no longer counted; what is left stays as spares`);
    for (const cid of files) {
      await this.store.dropLost(cid).catch(() => {});
      this.signals.forget(cid);
    }
    await this.broadcastStorageStatsForLocalProviders().catch(() => {});
    this.emit('storage:providers-updated');
  }

  /**
   * Reschedule the spot-check sweep (then calibration) at a
   * population-scaled, jittered cadence — a fixed timer is a thundering herd at
   * scale (ARCHITECTURE.md §11, principle 5; custody.ts → pollIntervalMs).
   */
  private scheduleNextSpotCheck(): void {
    if (!this.started) return;
    const population = this.ledger.getStorageProviders().length;
    const delay = pollIntervalMs(spotCheckBaseMs(), population);
    this.spotCheckTimer = setTimeout(() => {
      runSpotChecks(this.spotCheckDeps)
        .then(() => runDataChecks(this.dataCheckDeps))
        .then(() => this.runDueCalibration())
        .catch(() => {})
        .finally(() => this.scheduleNextSpotCheck());
    }, delay);
  }

  /**
   * Hourly whatever the size of the network: a sweep costs one question per holder, O(own). The first comes soon after
   * the start, because many people open the app for minutes, not hours.
   */
  private scheduleNextShelfCheck(first = false): void {
    if (!this.started) return;
    const base = first ? Math.min(FIRST_SHELF_CHECK_MS, spotCheckBaseMs()) : spotCheckBaseMs();
    this.shelfTimer = setTimeout(() => {
      runShelfChecks(this.shelfCheckDeps)
        .catch(err => console.warn('[StorageManager] a shelf check stopped:', err))
        .finally(() => {
          this.scheduleNextShelfCheck();
          if (this.started) runTimedChecks(this.timedCheckDeps).catch(err => console.warn('[StorageManager] a timed check stopped:', err));
          if (this.started) {
            // What stops it as a holder must not stop it as a checker: others wait for that.
            this.giveLines().then(() => this.dayShelf.round()).then(() => this.freeShelf.round()).then(() => this.filler?.round()).catch(err => console.warn('[StorageManager] the shelf of the day is not laid:', err))
              .then(() => this.dayChecker.round()).catch(err => console.warn('[StorageManager] a drawn check stopped:', err));
          }
        });
    }, pollIntervalMs(base, 1));
  }

  /** Empty space is filled a little at a time, and looked after every ten minutes. */
  private scheduleNextFill(ms: number): void {
    if (!this.started || !this.filler) return;
    this.fillTimer = setTimeout(() => {
      this.filler!.fill()
        .catch(err => { console.warn('[StorageManager] empty space is not filled:', err); return false; })
        .then(more => this.scheduleNextFill(more ? 1_000 : FILL_AFTER_MS));
    }, ms);
  }

  /** Of the space this account offers here, what is filled to show that it is there; null: none can be. */
  filledGB(pub: string): number | null { return this.filler && this.servingPub() === pub ? this.filler.bytes() / GB_BYTES : null; }

  /** The last account went from this device: its filler shows nobody's space. */
  async forgetFiller(): Promise<void> { if (this.localKeys.size === 0) await this.filler?.forget().catch(err => console.warn('[StorageManager] filler is not cleared:', err)); }

  /** The browser refused a write. While there is filler that is not the end: it gives way, and the file is sent again. */
  private async noRoom(): Promise<void> {
    if (await this.filler?.giveWay().catch(() => false)) return;
    const pub = this.servingPub();
    if (pub) this.growth.set(pub, undefined);
    await this.room.diskFull().then(() => this.emit('storage:providers-updated')).catch(() => {});
  }

  /** Hourly, like the owner's own check it stands in for. */
  private scheduleNextWatch(): void {
    if (!this.started) return;
    this.watchTimer = setTimeout(() => {
      this.watch.round()
        .catch(err => console.warn('[StorageManager] a round of watching stopped:', err))
        .finally(() => this.scheduleNextWatch());
    }, pollIntervalMs(spotCheckBaseMs(), 1));
  }

  /** Calibrate ONE stale provider per sweep, on the spot-check timer (calibration-book.ts). */
  private async runDueCalibration(): Promise<void> {
    if (!this.started) return;
    await this.calibration.runDue(this.trackedCids);
  }

  /**
   * Re-post presence for every local account that holds content others may
   * fetch: a serving provider, or the owner of a tracked CID whose own copy is
   * still here (the only source until holders confirm).
   */
  private async repostPresence(): Promise<void> {
    const owners = new Set<string>();
    for (const [cid, t] of this.trackedCids) if (!this.releasedCids.has(cid)) owners.add(t.ownerPub);
    for (const [pub, keys] of this.localKeys) {
      if (!this.isServing(pub) && !owners.has(pub)) continue;
      await this.broadcastStorageStats(pub, keys).catch(() => {});
    }
  }

  /** Broadcast presence for every local provider (when pub/keys are not in scope). */
  async broadcastStorageStatsForLocalProviders(): Promise<void> {
    for (const [pub, keys] of this.localKeys) {
      const provider = this.ledger.storageProviders.get(pub);
      if (!provider || provider.capacityGB === 0) continue;
      await this.broadcastStorageStats(pub, keys).catch(() => {});
    }
  }

  // ── Point-to-point storage messages (DECISIONS.md D8) ─────────────────────

  /**
   * A storage message sent to this node. Shape-checked here; each handler
   * verifies the signature and decides what the sender may ask (the same
   * handlers the topics fed, so the same rules).
   */
  async onStorageMessage(kind: string, msg: unknown): Promise<void> {
    const m = msg as Record<string, unknown>;
    try {
      switch (kind as StorageMessageKind) {
        case 'cache':
          if (!isCacheRequest(m)) return;
          // The uploader's address doubles as a fetch fallback for this node.
          if (typeof m.uploaderSmokeAddr === 'string') this.store.addPeerFallback(m.uploaderSmokeAddr);
          await this.intake.handleCacheRequest(m as unknown as CacheRequest);
          return;
        case 'delete':
          if (isDeleteRequest(m)) await handleDeleteRequest(m as unknown as DeleteRequest, this.withdrawal);
          return;
        case 'receipt':
          if (isStorageReceipt(m)) this.handleDeliveredReceipt(m as unknown as StorageReceipt);
          return;
        case 'coming':
          this.coming.heard(m);
          return;
        case 'list':
          await this.lists.heard(m);
          return;
        case 'stand-in':
          await this.standIn.called(m);
          return;
        default:
          console.warn(`[StorageManager] Ignored a storage message of unknown kind "${String(kind).slice(0, 32)}"`);
      }
    } catch (err) {
      console.warn(`[StorageManager] ${kind} message failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Where `pub` can be reached: its newest own record (self-receipt or beacon), else its provider record. */
  private addrOf(pub: string): string | undefined {
    return this.freshestAddrOf(pub) ?? this.providerOf(pub)?.smokeAddr;
  }

  /**
   * Send `msg` to each named party at its address — the only recipients
   * (DECISIONS.md D8). Unawaited, like the gossip publish it replaces: the
   * sender's loops are the retry. Returns the parties it had an address for.
   */
  private deliver(kind: StorageMessageKind, msg: unknown, to: Iterable<string>): string[] {
    const sent: string[] = [];
    const unaddressed: string[] = [];
    for (const pub of new Set(to)) {
      const addr = this.addrOf(pub);
      if (!addr) { unaddressed.push(pub); continue; }
      sent.push(pub);
      void this.store.sendStorageMessage(addr, kind, msg).then((ok) => {
        if (!ok) console.log(`[StorageManager] ${kind} to ${pub.slice(0, 12)}… at ${addr.slice(0, 12)}… not accepted — its loop retries`);
      });
    }
    // Say why (SCREENING.md §2): no beacon, no self-receipt — not reachable now.
    if (unaddressed.length > 0) {
      console.log(`[StorageManager] ${kind}: no address for ${unaddressed.length} recipient(s) `
        + `(${unaddressed.map(p => p.slice(0, 12)).join(', ')}) — not sent`);
    }
    return sent;
  }

  /** Every holder this owner knows for `cid`: counted or merely assigned. */
  private holdersOf(cid: string): string[] {
    const t = this.ownTrackedOf(cid);
    return t ? [...t.confirmedProviders, ...(t.assigned ?? []), ...(t.was?.holders ?? [])] : [];
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  /** Fallback sources for a CacheRequest (selection.ts → fallbackAddrs). */
  private buildFallbackAddrs(cid: string, excludeAddr?: string): string[] {
    return fallbackAddrs(this.observed.addrsFor(cid), this.ledger.getStorageProviders(), getDeviceId(), excludeAddr);
  }

  // ── Provider selection ────────────────────────────────────────────────────

  /**
   * Select up to `count` live providers, far apart and with free space
   * (selection.ts): this device excluded, and only ones that would COUNT — their
   * human shown (D33.2), at most one per failure domain and declared device, and
   * none in one that the file's live `holders` already fill. `after`: taken only when the others do not suffice, and so is who keeps failing its checks (intakes.ts).
   * `first`: before anyone else, in this order — a file's stand-ins were picked by the same rule, and may have it by now.
   */
  selectProviders(
    count: number, holders: Iterable<string> = [], after: ReadonlySet<string> = new Set(), first: readonly string[] = [],
  ): StorageProvider[] {
    const allProviders = this.ledger.getStorageProviders();
    // A provider with no address cannot be sent its request: no topic reaches
    // it any more (D8). Its beacon, once asked for, makes it a candidate again.
    const addressed = this.liveCandidates(allProviders).filter(p => !!this.addrOf(p.pub));
    // A paused provider takes in nothing new (D33.3): offering it a copy wastes a transfer and leaves the file short.
    const reachable = addressed.filter(p => this.presence.pauseStandingOf(p.pub) === 'serving');
    const domainOf = this.domains.domainOf();
    const candidates = reachable.filter(p => domainOf(p.pub) !== undefined);
    after = new Set([...after, ...candidates.filter(p => this.intakes.isOut(p.pub)).map(p => p.pub)]);
    const used = new Set<string>(), near: StorageProvider[] = [];
    for (const pub of liveHolders(holders, p => this.ledger.isProviderLive(p))) {
      const domain = domainOf(pub);
      // One device id per counted copy: an unproven id must not shut out more honest providers than that.
      if (domain === undefined || used.has(domain)) continue;
      const p = this.providerOf(pub);
      if (p) near.push(p);
      used.add(domain);
      used.add(declaredDomain(p ?? { pub }));
    }

    console.log(`[StorageManager] selectProviders: ${allProviders.length} total, ${candidates.length} remote candidates (want ${count})`
      + (reachable.length > candidates.length ? `; ${reachable.length - candidates.length} more not shown to be anyone` : '')
      + (addressed.length > reachable.length ? `; ${addressed.length - reachable.length} paused` : ''));
    if (candidates.length > 0) {
      console.log(`[StorageManager] selectProviders candidates:`, candidates.map(p =>
        `${p.pub.slice(0, 12)}… cap=${p.capacityGB}GB shown=${(this.intakes.shown(p.pub) / 1024 ** 3).toFixed(1)}GB score=${p.score.toFixed(3)} country=${p.countryCode ?? '?'}`));
    }

    const gotOf = (pub: string) => this.intakes.of(pub), shownOf = (pub: string) => this.intakes.shown(pub);
    const picked: StorageProvider[] = [], take = (p: StorageProvider) => {
      picked.push(p); near.push(p); used.add(domainOf(p.pub)!); used.add(declaredDomain(p));
    };
    for (const pub of first) {
      const p = candidates.find(c => c.pub === pub);
      if (picked.length < count && p && !after.has(pub) && !used.has(domainOf(pub)!) && !used.has(declaredDomain(p))) take(p);
    }
    const rest = pickSpread(candidates.filter(p => !after.has(p.pub)), count - picked.length, Math.random, { domainOf, used, near, gotOf, shownOf });
    rest.forEach(take);
    if (picked.length >= count || after.size === 0) return picked;
    return [...picked, ...pickSpread(candidates.filter(p => after.has(p.pub)), count - picked.length, Math.random, { domainOf, used, near, gotOf, shownOf })];
  }

  /** These were just asked to keep a file: they are behind the others now. Its pieces are all one size but the last. */
  private noteGiven(to: readonly StorageProvider[], cid: string, additionalCids: readonly string[]): void {
    void (async () => {
      const size = await this.store.blockSize(additionalCids[0] ?? cid) ?? 0;
      this.intakes.gave(to.map(p => p.pub), size * Math.max(1, additionalCids.length));
    })().catch(() => {});
  }

  /** Remote providers holding a live lease, addressed or not. */
  private liveCandidates(allProviders = this.ledger.getStorageProviders()): StorageProvider[] {
    const now = Date.now();
    // Selection is a CUSTODY question, so the filter is the LEASE. For one tick
    // after start nothing has been observed yet, so the filter is skipped rather
    // than excluding live providers.
    const inWarmup = this.startedAt > 0 && now - this.startedAt < STORAGE_TICK_MS;
    return selectionCandidates(allProviders, {
      localDeviceId: getDeviceId(), now, inWarmup,
      isLive: (pub, t) => this.ledger.isProviderLive(pub, t),
    });
  }

  // ── Room for new files (storage/upload-room.ts) ───────────────────────────

  /** What the devices this node could ask say of themselves; a paused one takes nothing in, so it counts as full. */
  private offers(): Offer[] {
    return this.liveCandidates().flatMap(p => {
      const person = this.proofs.humanOf(p.pub), capacityBytes = p.capacityGB * 1024 ** 3;
      if (person === undefined) return [];
      return [{ person, capacityBytes, usedBytes: this.presence.pauseStandingOf(p.pub) === 'serving' ? p.lastActualStoredBytes : capacityBytes }];
    });
  }

  spaceNow(): SpaceNow { return spaceNow(this.offers()); }
  /** Bytes here when the browser last had no more room, within a day. */
  diskFullAt(): number | undefined { return this.room.fullAt(); }

  /** What others would keep of a new file of `size` bytes (kept.ts): what the fee counts. */
  keptOfNew(size: number): number { return keptBytes(size, this.sliceFiles.wantsSize(size)); }
  /** What one of them would keep of it. */
  shareOfNew(size: number): number { return shareBytes(size, this.sliceFiles.wantsSize(size)); }
  /** What they keep of an own file. */
  keptOf(cid: string): number | undefined { const r = this.files.index.get(cid); return r && keptBytes(r.sizeBytes, !!r.slices); }

  /** Why `owner` may not store a new file of `size` bytes now, by what this device knows; `instead`: what others keep of the one it takes the place of. */
  noRoomFor(owner: string, size: number, instead = 0): string | undefined {
    const person = this.proofs.humanOf(owner);
    const keeps = person === undefined ? 0 : this.ledger.getStorageProviders().reduce((n, p) => n + (this.proofs.humanOf(p.pub) === person ? p.lastActualStoredBytes : 0), 0);
    const slices = this.sliceFiles.wantsSize(size);
    return whyNoRoom(this.offers(), size, { slices, grows: keptBytes(size, slices) - instead, stores: this.commits.localStoredBytes(owner), keeps, may: this.payRelays.mayKeep(owner), free: this.payRelays.freeSoon(owner) });
  }

  /** The same, after asking who is there. */
  async askRoomFor(owner: string, size: number, instead = 0): Promise<string | undefined> {
    await this.askPresenceIfStale();
    const why = this.noRoomFor(owner, size, instead);
    if (why) {
      const { middle, people } = this.spaceNow();
      console.warn(`[StorageManager] No room for a new file of ${size} B: ${people} people's devices seen, the middle one ${Math.round((middle ?? 0) * 100)} % full`);
    }
    return why;
  }

  // ── Content distribution ──────────────────────────────────────────────────

  /** Retry distribution for CIDs that failed earlier because no providers existed. */
  private async retryPendingDistributions(): Promise<void> {
    if (this.pendingCids.size === 0) return;
    await this.askPresenceIfStale();
    if (this.selectProviders(1).length === 0) return;

    for (const [cid, { ownerPub, additionalCids }] of [...this.pendingCids]) {
      // Staging always tracks the CID, so untracked means withdrawn since.
      if (!this.trackedCids.has(cid)) { this.pendingCids.delete(cid); continue; }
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
    this.dropped.sweep(Date.now());
    this.coming.sweep();
    void this.intake.sweepUnclaimed(Date.now()).catch(() => {});
    if (this.trackedCids.size === 0) return;
    await this.askPresenceIfStale();
    // Any live provider, addressed or not: dropping lapsed holders below needs
    // no address, and must not wait on a beacon (D8).
    if (this.liveCandidates().length === 0) return;
    const now = Date.now();
    this.changeOver.look(now);
    for (const [cid, tracked] of this.trackedCids) {
      if (this.files.withdrawnAt(cid) !== undefined) continue;   // letGoWithdrawnElsewhere has it next
      await this.restate(cid, tracked);
      // Custody follows coverage (D2): a file its owner's balance no longer pays
      // for is neither repaired nor released — its holders keep it as an
      // uncounted spare, and a top-up finds the copies still there. One that is changing over is finished: the old form goes, and it may have few slices left.
      if (!isChanging(tracked) && !this.commits.isCovered(tracked.ownerPub, cid, now)) continue;
      if (isSliced(tracked)) { await this.repairSlices(cid, tracked, now); continue; }
      if (this.sliceFiles.isNaming(cid)) continue;
      // Staged before its slices had names: a restart came between.
      if (tracked.confirmedProviders.size === 0 && !tracked.assigned?.size && await this.sliceFiles.wants(tracked.additionalCids)) { this.placeInSlices(cid); continue; }
      // Durability counts LIVE leases only.
      const target = this.targetFor(cid, tracked.confirmedProviders, now);
      const live = this.liveHolderCount(tracked.confirmedProviders, now);

      if (live >= target) {
        if (this.localKeys.has(tracked.ownerPub) && this.changeOver.may(cid, tracked, now) && await this.sliceFiles.wants(tracked.additionalCids, this.files.index.get(cid)?.sizeBytes)) void this.changeOver.start(cid, tracked);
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
          this.saveTracked(cid, tracked);
          console.log(`[StorageManager] ${cid.slice(0, 16)}… has more holders than it needs — releasing `
            + `${shed.length}, now ${this.liveHolderCount(tracked.confirmedProviders, now)}/${target} `
            + `(reads/window=${this.signals.reads(cid, now)}); bytes stay as spare redundancy`);
          this.emit('storage:providers-updated', { cid, count: tracked.confirmedProviders.size });
        }
        continue;
      }

      // Exponential backoff from 25 s, capped at 5 min.
      const stuckCount = this.cidStuckCount.get(cid) ?? 0;
      const minWaitMs = Math.min(25_000 * Math.pow(2, stuckCount), 5 * 60_000);
      if (now - tracked.lastDistributed < minWaitMs) continue;
      if (this.pushing >= MAX_REPAIR_PUSHES) return;

      // Re-placing needs the owner's key; dropping lapsed holders does not — so
      // a CID whose owner is not loaded here is still pruned.
      const keys = this.localKeys.get(tracked.ownerPub);

      // `planRepair` drops lapsed holders (or the set grows without bound) and
      // picks what the shortfall needs. Select ONCE — it is randomised, so a
      // second call would offer a different set than the plan names.
      // Who is still taking it in comes first, and is asked again: it may have broken off, or not know where this device is now.
      const before = tracked.lastDistributed, coming = await this.stillComing(cid, tracked, live < COMING_FROM, now);
      if (this.trackedCids.get(cid) !== tracked || tracked.lastDistributed !== before) continue;
      const offered = keys ? this.selectProviders(target, tracked.confirmedProviders, new Set([...this.dropped.of(cid, now), ...tracked.was?.holders ?? []]), [...coming, ...tracked.listed?.standIns ?? [], ...this.askedBefore(cid, tracked)]) : [];
      const plan = planRepair({
        holders: tracked.confirmedProviders,
        isLive: pub => this.ledger.isProviderLive(pub, now),
        candidates: offered.map(p => p.pub),
        target,
        domainOf: this.domains.domainOf(),
      });
      for (const gone of plan.drop) tracked.confirmedProviders.delete(gone);
      if (plan.drop.length > 0) {
        console.log(`[StorageManager] Lease lapsed for ${plan.drop.length} holder(s) of ${cid.slice(0, 16)}… — `
          + (keys ? 're-homing' : 'dropped; not re-homing: the owner key is not loaded here'));
        this.saveTracked(cid, tracked);
      }
      if (!keys) continue;
      if (plan.release.length > 0) {
        for (const pub of plan.release) tracked.confirmedProviders.delete(pub);
        this.saveTracked(cid, tracked);
        console.log(`[StorageManager] ${plan.release.length} holder(s) of ${cid.slice(0, 16)}… that count for nothing make room for new copies`);
      }
      const chosen = new Set(plan.add);
      const additional = offered.filter(p => chosen.has(p.pub));
      if (additional.length === 0) { if (coming.length === 0) this.changeOver.settle(cid, tracked, live, now); continue; }
      this.fromBefore.delete(cid);

      tracked.lastDistributed = now;
      noteAssigned(tracked.assigned ??= new Set(), additional.map(p => p.pub), tracked.confirmedProviders);
      this.pushing++;   // taken before the wait: another pass may run beside this one
      const pushed = () => {
        // The rest of a pass cut short above goes on as soon as there is room.
        if (this.pushing-- === MAX_REPAIR_PUSHES && this.started) this.repairSoon();
      };
      const request = await this.buildCacheRequest(cid, tracked.ownerPub, keys, tracked.additionalCids, additional, live, target)
        .catch((e: unknown) => { pushed(); throw e; });
      tracked.publishedAt = Math.max(tracked.publishedAt ?? request.timestamp, request.timestamp);
      if (this.trackedCids.get(cid) !== tracked) { pushed(); continue; }   // withdrawn meanwhile: it may be newer than the delete, and would bring the file back
      this.saveTracked(cid, tracked);
      const fallbackCount = request.confirmedProviderSmokeAddrs?.length ?? 0;
      this.deliver('cache', request, request.targetProviders);
      this.noteGiven(additional.filter(p => !coming.includes(p.pub)), cid, tracked.additionalCids);
      void pushBlocksToProviders(this.store, cid, tracked.additionalCids, additional).catch(() => {}).finally(pushed);
      console.log(`[StorageManager] Re-replication: ${cid.slice(0, 16)}... at ${live}/${target} live `
        + `(${tracked.confirmedProviders.size} confirmed ever) → adding ${additional.length} providers `
        + `(${fallbackCount} fallback addr(s), wait was ${(minWaitMs / 1000).toFixed(0)}s)`);

      // Still short: grow the backoff. `handleReceipt` clears it the moment a
      // new holder confirms.
      this.cidStuckCount.set(cid, stuckCount + 1);
    }
  }

  /** In the first round after a start, who was asked before it. After the stand-ins: some of these had the file and lost it, and a stand-in may have it by now. */
  private askedBefore(cid: string, t: TrackedCid): string[] {
    return this.fromBefore.has(cid) ? [...t.assigned ?? []].filter(p => !t.confirmedProviders.has(p)).reverse() : [];
  }

  /**
   * Who keeps its place because it is still taking the file in (coming.ts). Nobody when `few` have it and not all of it is here: then whoever says so and lies would keep away those who could save it.
   * Seen on the disk, for what this device released it forgets with a restart.
   */
  private async stillComing(cid: string, t: TrackedCid, few: boolean, now: number): Promise<string[]> {
    const coming = this.coming.of(cid, now);
    if (few && coming.length > 0) for (const c of [cid, ...t.additionalCids]) if (!await this.store.hasLocalBlock(c).catch(() => false)) return [];
    return coming;
  }

  /**
   * The record says how others keep the file, for the fee counts that. While it changes over they keep more of it, so the larger counts. When the chain says the same is for
   * the commits to decide (storage-commits.ts → settle): every device of the account sees people leave. Another device that also gives the file out may have said otherwise later.
   */
  private async restate(cid: string, t: TrackedCid): Promise<void> {
    const keys = this.localKeys.get(t.ownerPub), said = this.files.index.get(cid);
    // Not out yet: as announced.
    if (!keys || this.sliceFiles.isNaming(cid) || !(t.slices || t.was || t.confirmedProviders.size > 0)) return;
    if (said?.formAdopted && (said.formAt ?? 0) > (t.changedAt ?? 0)) return;
    await this.files.keptIn(cid, t.ownerPub, !!t.slices && !isChanging(t), keys);
  }

  /** Names the slices of an own file and gives them out. Minutes for a film, so nobody waits for it: the file is staged meanwhile. */
  private placeInSlices(cid: string): void {
    const t = this.trackedCids.get(cid);
    if (!t) return;
    void (async () => {
      const named = await this.sliceFiles.name(cid, t);
      if (this.trackedCids.get(cid) !== t) return;      // withdrawn meanwhile
      if (!named || !isSliced(t)) { console.warn(`[StorageManager] ${cid.slice(0, 16)}… has no slices: not all of it is here`); return; }
      this.track(cid, t);                                // its lists are own blocks now
      t.lastDistributed = 0;
      this.saveTracked(cid, t);
      await this.askPresenceIfStale();
      await this.repairSlices(cid, t, Date.now());
    })().catch((e: unknown) => console.warn(`[StorageManager] ${cid.slice(0, 16)}… not given out in slices yet: ${e instanceof Error ? e.message : String(e)}`));
  }

  /** What the repair loop does for a file in slices: a request of its own for each new holder, for each gets another number. */
  private async repairSlices(cid: string, t: TrackedCid & { slices: SlicedFile }, now: number): Promise<void> {
    const isLive = (pub: string) => this.ledger.isProviderLive(pub, now), domainOf = this.domains.domainOf(), live = this.liveOf(t, now);
    if (live >= SLICES_AIM && !t.slices.placed) { t.slices.placed = true; this.saveTracked(cid, t); }
    if (!this.sliceFiles.isShort(t.slices, live) || this.changeOver.giveUp(cid, t, now)) return;
    const rounds = this.cidStuckCount.get(cid) ?? 0;
    if (now - t.lastDistributed < Math.min(25_000 * 2 ** rounds, 5 * 60_000) || this.pushing >= MAX_REPAIR_PUSHES) return;

    // Only who is on most of the time: with others, lost ones would be made again all day (sim/slices-network.ts).
    const last = t.lastDistributed, coming = await this.stillComing(cid, t, live < SLICES_SAFE, now);
    if (this.trackedCids.get(cid) !== t || t.lastDistributed !== last) return;
    const keys = this.localKeys.get(t.ownerPub), pending = new Set(this.sliceFiles.pending(t, rounds, coming)), fit = (pub: string) => pending.has(pub) || this.intakes.isSteady(pub);
    // Nor who has the whole file, until fifty have a slice: taking one, it would let the file go.
    const before = new Set(isChanging(t) ? t.was!.holders : []);
    // And who has just gone: in the hours after a start everybody else is taken for live.
    const after = new Set([...this.dropped.of(cid, now), ...[...t.confirmedProviders].filter(p => !isLive(p)), ...this.ledger.getStorageProviders().map(p => p.pub).filter(p => !fit(p))]);
    const offered = keys ? this.selectProviders(SLICES_AIM - live, t.confirmedProviders, after, [...pending]).filter(p => fit(p.pub) && !before.has(p.pub)) : [];
    const plan = this.sliceFiles.plan(t, offered.map(p => p.pub), isLive, domainOf);
    for (const gone of plan.drop) t.confirmedProviders.delete(gone);
    if (plan.drop.length > 0) {
      console.log(`[StorageManager] Lease lapsed for ${plan.drop.length} holder(s) of ${cid.slice(0, 16)}… — ${plan.live} slice(s) left`);
      this.saveTracked(cid, t);
    }
    if (keys && plan.add.length === 0 && live <= BACK_AT && !isChanging(t)) this.changeOver.shouldGoBack(cid, live);
    if (!keys || plan.add.length === 0) return;

    t.lastDistributed = now;
    this.cidStuckCount.set(cid, rounds + 1);              // `admitProven` clears it
    this.sliceFiles.give(t.slices, plan.add, now);
    noteAssigned(t.assigned ??= new Set(), plan.add.map(a => a.pub), t.confirmedProviders, MAX_SLICE_HOLDERS);
    this.pushing++;
    try {
      const to = new Map(offered.map(p => [p.pub, p])), lists = t.slices.lists.map(l => l.cid);
      this.withdrawalClock.note([cid, ...t.additionalCids, ...lists], t.ownerPub, now, 'publish');
      for (const { pub, number } of plan.add) {
        const blocks = await this.sliceFiles.blocksOf(t.slices, number);
        if (!blocks) { console.warn(`[StorageManager] A slice list of ${cid.slice(0, 16)}… cannot be read here now`); return; }
        const request = await this.buildCacheRequest(cid, t.ownerPub, keys, blocks.map(b => b.cid), [to.get(pub)!], undefined, undefined, { lists: lists.length, number });
        if (this.trackedCids.get(cid) !== t) return;      // withdrawn: a later request would bring it back
        t.publishedAt = Math.max(t.publishedAt ?? request.timestamp, request.timestamp);
        this.deliver('cache', request, request.targetProviders);
        if (!coming.includes(pub)) this.intakes.gave([pub], blocks.reduce((n, b) => n + b.size, 0));
      }
      this.saveTracked(cid, t);
      console.log(`[StorageManager] Slices: ${cid.slice(0, 16)}… at ${live}/${SLICES_AIM} → ${plan.add.length} more asked`);
      // What all of them keep alike; each fetches its slices itself.
      await pushBlocksToProviders(this.store, cid, lists, plan.add.map(a => to.get(a.pub)!)).catch(() => {});
    } finally { if (this.pushing-- === MAX_REPAIR_PUSHES && this.started) this.repairSoon(); }
  }

  /**
   * A signed cache request naming `targets`. Once released we are not a
   * source, so our address is left out — offering ourselves makes every
   * provider time out on us first.
   */
  private async buildCacheRequest(
    cid: string, uploaderPub: string, keys: KeyPair, additionalCids: string[],
    targets: StorageProvider[], live: number | undefined, target: number | undefined, slices?: CacheRequest['slices'],
  ): Promise<CacheRequest> {
    const ts = Date.now();
    // Our own signed publish: a delete of these CIDs signed before it is stale here too. (Slices are never here: `repairSlices` notes the file's own.)
    if (!slices) this.withdrawalClock.note([cid, ...additionalCids], uploaderPub, ts, 'publish');
    const ownAddr = await this.store.getSmokeHostname();
    const uploaderSmokeAddr = this.releasedCids.has(cid) ? undefined : ownAddr;
    const fallbacks = this.buildFallbackAddrs(cid, uploaderSmokeAddr);
    const terms = {
      cid,
      additionalCids: additionalCids.length > 0 ? additionalCids : undefined,
      targetProviders: targets.map(p => p.pub),
      uploaderPub,
      uploaderSmokeAddr,
      replyAddr: ownAddr,
      timestamp: ts,
      confirmedProviderCount: live,
      redundancyTarget: target,
      confirmedProviderSmokeAddrs: fallbacks.length > 0 ? fallbacks : undefined,
      slices,
    };
    return {
      ...terms, ownerOpen: this.ownerOpenOf(uploaderPub), signature: this.signMsg(cachePayload(this.ledger.network, terms), keys),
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
    if (existing?.slices || (!existing?.confirmedProviders.size && await this.sliceFiles.wants(additionalCids))) {
      this.stage(cid, uploaderPub, additionalCids);
      this.placeInSlices(cid);
      return { providers: [...existing?.confirmedProviders ?? []] };
    }
    const target = this.targetFor(cid, existing?.confirmedProviders ?? [], Date.now());
    const alreadyLive = existing ? this.liveHolderCount(existing.confirmedProviders) : 0;

    // Already at target — by live leases, not confirmations ever received.
    if (alreadyLive >= target) {
      console.log(`[StorageManager] distributeContent: ${cid.slice(0, 16)}... already at ${alreadyLive}/${target} live — skipping`);
      return { providers: Array.from(existing!.confirmedProviders) };
    }

    await this.askPresenceIfStale();
    const providers = this.selectProviders(target, existing?.confirmedProviders);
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
    const cids = [cid, ...additionalCids];
    const withdrawnBefore = cids.map(c => this.withdrawalClock.newestWithdrawal(c, uploaderPub));
    const request = await this.buildCacheRequest(cid, uploaderPub, keys, additionalCids, providers, alreadyLive, target);
    // Withdrawn during the await (publishDelete)? Tracking it
    // again would have the repair loop sign a request NEWER than the delete —
    // as guarded in that loop.
    const untracked = !!existing && this.trackedCids.get(cid) !== existing;
    if (untracked || cids.some((c, i) => {
      const now = this.withdrawalClock.newestWithdrawal(c, uploaderPub);
      return now !== undefined && now !== withdrawnBefore[i];
    })) {
      console.warn(`[StorageManager] distributeContent: ${cid.slice(0, 16)}… withdrawn while preparing — not publishing`);
      this.pendingCids.delete(cid);
      return { providers: [], error: 'Withdrawn while the cache request was being prepared' };
    }
    console.log(`[StorageManager] distributeContent: uploaderSmokeAddr=${request.uploaderSmokeAddr ?? '(none)'} sending CacheRequest to ${providers.length} providers: ${providers.map(p => p.pub.slice(0, 12)).join(', ')}`);

    this.deliver('cache', request, request.targetProviders);
    this.noteGiven(providers, cid, additionalCids);

    // Push too (unawaited) — see pushBlocksToProviders.
    if (!released) {
      pushBlocksToProviders(this.store, cid, additionalCids, providers).catch(() => {});
    }

    // Keep existing confirmed providers on re-distribution.
    const entry: TrackedCid = existing ?? { ownerPub: uploaderPub, confirmedProviders: new Set<string>(), additionalCids, lastDistributed: Date.now() };
    noteAssigned(entry.assigned ??= new Set(), providers.map(p => p.pub), entry.confirmedProviders);
    entry.lastDistributed = Date.now();
    entry.publishedAt = Math.max(entry.publishedAt ?? request.timestamp, request.timestamp);
    this.track(cid, entry);
    this.saveTracked(cid, entry);

    console.log(`[StorageManager] Cache request sent for ${cid.slice(0, 16)}... (+${additionalCids.length} extra) to ${providers.length} providers`);
    return { providers: providers.map(p => p.pub) };
  }

  // ── Publish handoff ───────────────────────────────────────────────────────
  // Complete ("safe to close") when `MIN_REPLICAS` LIVE holders confirm; until
  // then the CID is *staging* and persisted. The publisher's own copy goes only
  // at `RELEASE_AT` proven assigned domains (D6). Authorship grants no custody
  // (ARCHITECTURE.md §8.2).

  /**
   * Record a CID as staging: owned, held only here, and needing retry across
   * restarts. Staging is this owner's publish too: a delete it signed before
   * must not destroy the only copy (withdrawal-clock.ts).
   */
  private stage(cid: string, ownerPub: string, additionalCids: string[]): void {
    const entry: TrackedCid = this.trackedCids.get(cid)
      ?? { ownerPub, confirmedProviders: new Set<string>(), additionalCids, lastDistributed: 0 };
    const now = Date.now();
    entry.publishedAt = Math.max(entry.publishedAt ?? now, now);
    this.withdrawalClock.note([cid, ...additionalCids], ownerPub, now, 'publish');
    this.track(cid, entry);
    this.saveTracked(cid, entry);
    this.emit('storage:staging', { cid, live: this.liveOf(entry) });
  }

  /**
   * Has the network taken custody? True once `MIN_REPLICAS` live holders
   * confirm — the point where losing the uploader stops being fatal. Not
   * `REDUNDANCY_TARGET`, which a small fleet may never reach.
   */
  isHandedOff(cid: string): boolean {
    const tracked = this.trackedCids.get(cid);
    if (!tracked) return false;
    if (isChanging(tracked)) return true;                // those who had it have it still
    return this.liveOf(tracked) >= (tracked.slices ? SLICES_SAFE : MIN_REPLICAS);
  }

  /** The same for a file in slices, after an hourly question in which enough people showed theirs. The root and the lists stay: with them this device gives out lost slices again, made from ten others'. */
  private async letPartsGo(cid: string, shown: string[]): Promise<void> {
    const t = this.trackedCids.get(cid), now = Date.now(), { store } = this;
    if (!t || !isSliced(t) || t.letGo || !this.localKeys.has(t.ownerPub) || this.changeOver.isBusyWith(cid)) return;
    if (t.additionalCids.some(c => store.storedLately(c, now))) return;   // perhaps another file of the same bytes, not sent out yet
    if (!this.sliceFiles.mayLetGo(t, shown.filter(p => this.ledger.isProviderLive(p, now)), this.domains.domainOf(), now)) return;
    t.letGo = true;      // first: of two files of the same bytes each would else keep them for the other
    this.saveTracked(cid, t);
    let gone = 0;
    for (const c of t.additionalCids) if (!this.listedByOtherOwnFile(c, cid, this.isLetGo) && await store.hasLocalBlock(c)) { await store.deleteBlock(c); gone++; }
    if (gone === 0) return;
    console.log(`[StorageManager] Released own copy of ${cid.slice(0, 16)}… — ${shown.length} people have shown their slices`);
    this.emit('storage:publisher-released', { cid, live: shown.length });
  }

  /** {@link SliceFiles.isWaiting}: a part this device has let go, for a holder of a slice of it. */
  private async partAgain({ list, part, number }: SliceRef): Promise<Uint8Array | undefined> {
    const f = this.slicedBy(list);
    if (!f || !this.sliceFiles.isWaiting(f.t, Date.now(), number)) return undefined;
    const index = f.t.slices.lists.findIndex(l => l.cid === list) * SLICE_LIST_PARTS + part, cid = f.t.additionalCids[index];
    if (!cid) return undefined;
    if (f.t.letGo) { f.t.letGo = undefined; this.saveTracked(f.root, f.t); }
    return this.store.mended(f.root, cid, index, 120_000, false);
  }

  /**
   * Delete our own copy once `RELEASE_AT` distinct failure domains the owner
   * assigned have PROVEN they serve it (DECISIONS.md D6) — "the publisher keeps
   * no copy by default". ⚠ Local-only: NEVER via the withdrawal path, which
   * would erase the file network-wide at the moment of handoff. Liveness is
   * re-checked here and custody proven by this node's own hash-checked fetch,
   * not trusted from the caller or from any receipt.
   */
  private async releasePublisherCopy(cid: string): Promise<void> {
    const tracked = this.trackedCids.get(cid);
    if (!tracked) return;
    if (!this.localKeys.has(tracked.ownerPub)) return;   // not ours to release
    if (this.releasedCids.has(cid)) return;
    const changes = () => !!tracked.slices || isChanging(tracked) || this.sliceFiles.isNaming(cid) || this.changeOver.isBusyWith(cid);
    if (changes()) return;   // letPartsGo, change-over.ts

    // Cheap gate first: proving costs one fetch per holder.
    const live = this.liveHolderCount(tracked.confirmedProviders);
    if (!mayReleasePublisherCopy(live)) return;

    // A RECEIPT IS A CLAIM, NOT PROOF OF CUSTODY (SCREENING.md §13): holders
    // must serve the root, and a few bytes of a part, before we delete ours. That suffices because a
    // holder publishes no receipt until every chunk arrived. Only admitted
    // holders are asked — each was assigned by this owner (D7).
    const proven = await proveCustody(cid, tracked.confirmedProviders, {
      isLive: pub => this.ledger.isProviderLive(pub),
      addrOf: pub => this.providerOf(pub)?.smokeAddr ?? this.holderAddrs.get(cid)?.get(pub),
      fetch: (addr, c) => this.store.fetchBlockFromProvider(addr, c, 8_000),
      verify: (c, bytes) => this.store.verifyBlockIntegrity(c, bytes),
      also: addr => this.hasSomePart(addr, tracked),
    });
    if (this.trackedCids.get(cid) !== tracked || changes()) return;   // it began to change over meanwhile
    // A proof is this node's own observation: it renews those leases.
    for (const pub of proven) this.ledger.providerLedger.liveness.record(pub, true);
    // Counted by failure DOMAIN, as `liveHolderCount` and `planRepair` count:
    // five keys of one human or on one machine are one copy, an unshown one none.
    const domainOf = this.domains.domainOf();
    // A file still this new is one a paused holder is not counted for (D33.3): its cold blocks may not be readable.
    const serving = proven.filter(pub => this.presence.pauseStandingOf(pub) === 'serving');
    const provenDomains = new Set(serving.map(domainOf).filter(d => d !== undefined)).size;
    if (!mayReleasePublisherCopy(provenDomains)) {
      console.warn(`[StorageManager] Not releasing ${cid.slice(0, 16)}… — `
        + `${proven.length} of ${live} live holder(s) proved they serve it, in ${provenDomains} failure domain(s); `
        + `${RELEASE_AT} needed. Keeping our copy.`);
      return;   // no releasedCids entry: the next own observation retries this
    }

    this.releasedCids.add(cid);
    try {
      // The root cascades to chunks via the chunk index (less any another own
      // file lists — SmokeStore.listedByAnotherRoot); an inner CID that another own
      // file not yet released still lists stays: that file's copy is it.
      const shared = (c: string) => this.listedByOtherOwnFile(c, cid, this.isLetGo);
      for (const c of [cid, ...tracked.additionalCids.filter(c => !shared(c))]) {
        await this.store.deleteBlock(c).catch(() => { /* already gone */ });
      }
      console.log(`[StorageManager] Released own copy of ${cid.slice(0, 16)}… `
        + `— ${provenDomains} proven failure domain(s) have custody (authorship is not custody)`);
      this.emit('storage:publisher-released', { cid, live: provenDomains });
    } catch (err) {
      // Keeping the bytes is the safe failure.
      this.releasedCids.delete(cid);
      console.warn(`[StorageManager] Could not release own copy of ${cid.slice(0, 16)}… — ${String(err)}`);
    }
  }

  /**
   * Resolve once the network has taken custody, or on timeout. `handedOff: false`
   * means "still only on this device", not an error — retries continue either way.
   */
  async awaitHandoff(cid: string, timeoutMs = 60_000): Promise<{ handedOff: boolean; live: number }> {
    const deadline = Date.now() + timeoutMs;
    const live = () => { const t = this.trackedCids.get(cid); return t ? this.liveOf(t) : 0; };
    while (Date.now() < deadline) {
      const n = live();
      if (this.isHandedOff(cid)) {
        this.emit('storage:handoff-complete', { cid, live: n });
        return { handedOff: true, live: n };
      }
      await new Promise(r => setTimeout(r, 1_000));
    }
    return { handedOff: false, live: live() };
  }

  // ── Delete / replace ──────────────────────────────────────────────────────

  /** Who uploaded this CID, as far as THIS node can prove — each with the publish time kept with it (ownership.ts). */
  provableOwnersOf(cid: string): Promise<OwnerRecord[]> {
    return provableOwnersOf(cid,
      c => this.ownTrackedOf(c),
      c => this.store.getClaims(c));
  }

  /**
   * `pub`'s open block as request text (binary, base64): holders check it under
   * the consensus identity rule and rank the claim as attested (claims.ts, DECISIONS.md D18).
   */
  private ownerOpenOf(pub: string): string | undefined {
    const open = this.ledger.getAccountChain(pub)[0];
    return open?.type === 'open' ? blockToBase64(open) : undefined;
  }

  /**
   * An owner's archive tombstone for `cid`, verified by the caller
   * (node/withdrawal-sweep.ts): it may delete only what a gossip delete it
   * signed at `timestamp` could. Returns the CIDs whose claim by `ownerPub` it
   * removed, and those whose bytes went with it.
   */
  async applyArchiveWithdrawal(cid: string, ownerPub: string, timestamp: number): Promise<{ released: string[]; deleted: string[] }> {
    if (!this.store.isStarted()) return { released: [], deleted: [] };
    return applyWithdrawal([cid], ownerPub, timestamp, this.withdrawal);
  }

  /**
   * A PROVEN owner withdrew it at `at`. Written down only for an account of this device: a stranger's
   * deletion is no own withdrawal, and would hold up this device's own lines (owner-lines.ts → afterDeletion).
   */
  private forgetOwnedCid(cid: string, owner: string, at: number): void {
    this.untrack(cid);
    if (!this.localKeys.has(owner)) return;
    this.files.forget(cid, owner, at).catch(e => console.warn(`[StorageManager] The withdrawal of ${cid.slice(0, 16)}… is not written down yet:`, e));
    this.emit('file:index-updated');
  }

  /**
   * The time a deletion of an own file counts from: `at`, or just after all this device signed about the file, its holder list too.
   * Holders refuse one that is not newer (withdrawal-clock.ts), and the clock may have been set back: then it is ahead, and the record
   * for the archives says so beside its own time (`withdrawalRecord`).
   */
  deletionTime(cid: string, at = Date.now()): number {
    const t = this.trackedCids.get(cid);
    return Math.max(at, (t?.publishedAt ?? 0) + 1, (t?.listed?.at ?? 0) + 1, (this.files.index.get(cid)?.timestamp ?? 0) + 1);
  }

  /**
   * An own file this device sends out that was withdrawn on another one, or here with its bytes left (`stillToClear`): withdrawn here too, or the
   * repair loop would bring it back with requests newer than that deletion. Judged by what is the case, not when the tombstone comes, so a stop in between loses nothing: the
   * file is off the list of what is sent out only once its bytes are gone here. Until then the repair loop passes it over.
   */
  private async letGoWithdrawnElsewhere(): Promise<void> {
    if (!this.store.isStarted()) return;   // the next sync does it
    const gone = [...this.trackedCids].filter(([cid, t]) => this.localKeys.has(t.ownerPub) && this.files.withdrawnAt(cid) !== undefined);
    if (gone.length > 0) await this.askPresenceIfStale();   // just started, it knows nobody's address
    for (const [cid, t] of gone) {
      const keys = this.localKeys.get(t.ownerPub);
      if (!keys || this.files.withdrawnAt(cid) === undefined || this.trackedCids.get(cid) !== t) continue;
      console.log(`[StorageManager] ${cid.slice(0, 16)}… is deleted, and was still here — it goes here too`);
      let cleared = true;
      try {
        const parts = this.notShared([cid, ...t.additionalCids]).slice(1);
        await this.store.deleteBlock(cid);
        for (const c of parts) {
          if (await this.store.isCached(c)) continue;                       // kept for somebody
          if (this.store.storedLately(c)) cleared = false;                  // may be in a file just being published here: looked at again at the next sync
          else await this.store.deleteBlock(c);
        }
      } catch (e) {
        cleared = false;
        console.warn(`[StorageManager] ${cid.slice(0, 16)}… is not all gone from this disk, tried again at the next sync:`, e);
      }
      const withdrawn = this.files.withdrawnAt(cid);
      if (this.trackedCids.get(cid) !== t || withdrawn === undefined) continue;
      // Not the present: the file may have been published again elsewhere since.
      const at = this.deletionTime(cid, withdrawn);
      this.publishDelete([cid], t.ownerPub, keys, at);
      try { await this.withdrawRecord(cid, t.ownerPub, keys, at); } catch (e) { cleared = false; console.warn(`[StorageManager] The withdrawal of ${cid.slice(0, 16)}… is not written down:`, e); }
      if (this.trackedCids.has(cid)) continue;
      if (cleared) this.net.deleteTrackedCid(cid);
      else { this.track(cid, t); this.saveTracked(cid, t); }
    }
  }

  /**
   * Withdraw own content: send a signed DeleteRequest to every holder this
   * owner knows of (DECISIONS.md D8) and stop tracking the file here; its record is `removeFileAnnouncement`'s. A holder
   * that misses it learns the withdrawal from the archives' tombstone
   * (`removeFileAnnouncement` → NeuronNode.sweepWithdrawnContent). Tracking
   * must stop: a retry would sign a cache request NEWER than the delete, and holders that took it in would refuse the
   * delete as superseded (withdrawal-clock.ts).
   * ⚠ The request names the root alone, and each holder's cascade finds the rest: its time may be ahead (`deletionTime`), and the same content
   * published again has a new root but the old blocks, which that request, sent again, would take.
   * Deleting the local bytes is the
   * caller's (`NeuronNode.deleteContent`), and so is the record on disk that the file is here: it goes after them, for a full disk
   * takes no new one. Only the CIDs returned are to go: an inner CID another own file still lists is not
   * deleted (the same bytes published twice share it).
   */
  publishDelete(cids: string[], ownerPub: string, keys: KeyPair, ts = this.deletionTime(cids[0] ?? '')): string[] {
    cids = this.notShared(cids);
    const root = cids[0];
    if (root === undefined) return cids;
    const signature = this.signMsg(deletePayload(this.ledger.network, [root], ownerPub, ts), keys);
    this.withdrawalClock.note([root], ownerPub, ts, 'withdrawal');
    // Its holders, read before forgetting the file forgets them.
    const holders = new Set(cids.flatMap(c => this.holdersOf(c)));
    if (this.trackedCids.get(root)?.ownerPub === ownerPub) this.untrack(root, 'stays');
    this.deliver('delete', { cids: [root], ownerPub, timestamp: ts, signature }, holders);
    return cids;
  }

  /**
   * A file deleted here whose bytes are about to go: on the list of what this device has until the function returned is called, so that what
   * a stop or a failing disk leaves of it goes at the next sync (`letGoWithdrawnElsewhere`). On a disk too full to take this, the record
   * from before the deletion is still there and says the same.
   */
  stillToClear(cid: string, ownerPub: string, additionalCids: string[]): () => void {
    const t: TrackedCid = { ownerPub, confirmedProviders: new Set(), additionalCids, lastDistributed: 0 };
    this.track(cid, t);
    this.saveTracked(cid, t);
    return () => { if (this.trackedCids.get(cid) === t) this.untrack(cid); };
  }

  // ── Receipt handling ──────────────────────────────────────────────────────

  /**
   * A receipt sent to this node, which anyone can do: dropped unless signed by
   * its named requester — a forged one could complete a handoff and make the
   * uploader release its only copy (ARCHITECTURE.md §13 S1).
   */
  private handleDeliveredReceipt(receipt: StorageReceipt): void {
    if (!verifyReceipt(receipt)) {
      console.warn(`[StorageManager] Dropped receipt for ${String(receipt?.cid).slice(0, 16)}… — invalid or unsigned`);
      return;
    }
    this.handleReceipt(receipt).catch(() => {});
  }

  /**
   * Add a confirmed holder within the per-CID cap (confirmed-holders.ts); an
   * evicted holder's address goes with it.
   */
  private admitHolder(cid: string, tracked: TrackedCid, pub: string): boolean {
    const { admitted, evicted } = admitConfirmedHolder(
      tracked.confirmedProviders, pub, p => this.ledger.isProviderLive(p), tracked.slices ? MAX_SLICE_HOLDERS : undefined);
    for (const gone of evicted) this.holderAddrs.get(cid)?.delete(gone);
    return admitted;
  }

  /**
   * Apply a receipt whose signature has already been checked (or that we
   * signed). A receipt is a NOMINATION, never evidence (DECISIONS.md D7):
   *  - the holder's own receipt, bound to this owner, of a holder the owner
   *    assigned → queued for this node's own probe, which alone admits it;
   *  - a reader's receipt naming a counted holder whose lease lapsed → one probe;
   *  - this node's own spot-check receipt → the evidence spot-checks.ts already
   *    recorded; here only the bookkeeping that follows it, and the score.
   * Nothing else: a colluder's "m3 served it" kept fakes live and repair
   * placed no real copy (research/2026-09-26/C-liveness-timestamps.md, Q3).
   */
  async handleReceipt(receipt: StorageReceipt): Promise<void> {
    console.log(`[StorageManager] handleReceipt: cid=${receipt.cid.slice(0, 20)}… provider=${receipt.providerPub.slice(0, 12)}… success=${receipt.success} latency=${receipt.latencyMs}ms`);
    const self = receipt.requesterPub === receipt.providerPub;
    // Our own spot check: only a local key can have signed it.
    const own = !self && this.localKeys.has(receipt.requesterPub);
    const pub = receipt.providerPub;
    const tracked = this.trackedCids.get(receipt.cid);
    let probe: Promise<void> | undefined;
    if (receipt.success) {
      // Only a SELF-receipt may speak for the provider's address, and an older
      // one (replayed, or merely late) moves nothing.
      const selfAddr = self ? receipt.providerSmokeAddr : undefined;
      const freshAddr = !!selfAddr && this.freshSelfAddress(receipt);
      const holder = this.providerOf(pub);
      if (freshAddr && holder) {
        this.selfAddrAt.set(pub, { ts: receipt.timestamp, addr: selfAddr! });
        holder.smokeAddr = selfAddr;
      }
      if (tracked && self) {
        // Its own word that it holds the copy FOR this owner: a copy recorded
        // for another key is one that key can delete. And only a holder the
        // owner assigned — anyone can sign a receipt for a fresh key.
        const bound = receipt.ownerPub === tracked.ownerPub;
        const assigned = tracked.assigned?.has(pub) === true;
        if (bound && assigned) {
          probe = this.nominations.nominate(receipt.cid, pub, {
            bound: true, addr: freshAddr ? selfAddr : undefined, addrTs: freshAddr ? receipt.timestamp : undefined,
          });
        } else if (!tracked.confirmedProviders.has(pub)) {
          console.log(`[StorageManager] handleReceipt: ${pub.slice(0, 12)}… not nominated for ${receipt.cid.slice(0, 16)}… — `
            + (bound ? 'this owner never assigned it' : 'it holds the copy for another key'));
        }
      } else if (tracked && own) {
        const wasHandedOff = this.isHandedOff(receipt.cid);
        const prevSize = tracked.confirmedProviders.size;
        // Our spot check found a holder whose own bound receipt we still hold: proven.
        if (!tracked.confirmedProviders.has(pub) && this.nominations.isBound(receipt.cid, pub)
          && tracked.assigned?.has(pub)) {
          this.admitProven(receipt.cid, tracked, pub);
        }
        this.afterEvidence(receipt.cid, tracked, prevSize, wasHandedOff);
      } else if (tracked && tracked.confirmedProviders.has(pub) && !this.ledger.isProviderLive(pub)) {
        // A reader saw a holder we count as lapsed serve: worth one probe of our own.
        probe = this.nominations.nominate(receipt.cid, pub, { bound: false });
      }
      // Learn the address for fallback and per-CID targeted retrieval — routing
      // only: a KNOWN provider's address as we already hold it (a third-party
      // receipt's address is the reader's word), per CID only for CIDs we track
      // (gossip-observations.ts).
      const addr = this.observed.routableAddr(receipt);
      if (addr) {
        this.store.addPeerFallback(addr);
        this.observed.learnAddr(receipt.cid, addr);
      }
    }

    // A byte count applies only from a self-receipt — only the provider may
    // speak for its own disk. Display-only.
    if (typeof receipt.actualStoredBytes === 'number' && self) {
      const p = this.ledger.storageProviders.get(pub);
      if (p) p.lastActualStoredBytes = receipt.actualStoredBytes;
    }

    if (probe) await probe;

    // Only our own spot checks move latency and pass rate (D7) — a stranger's
    // receipts could otherwise steer selection weight.
    if (!own) return;
    const list = this.observed.recordScore(receipt);
    if (!list) return;
    const provider = this.ledger.storageProviders.get(pub);
    if (provider) {
      const score = receiptScore(list);
      provider.spotCheckPassRate = score.passRate;
      if (score.avgLatencyMs !== undefined) provider.avgLatencyMs = score.avgLatencyMs;
    }
  }

  /**
   * This owner's own probe of a nominee: fetch the CID from it and hash-check
   * the bytes. A success is an own observation — it renews the lease, clears
   * the eviction streak, feeds co-failure and calibration — and admits the
   * nominee if its own receipt was bound to this owner. A failure records
   * NOTHING: the probe was a stranger's suggestion, and timed to a flaky
   * moment it would count against an honest holder; failures are the spot
   * checks' to record (spot-checks.ts), and a failure never renews a lease.
   */
  private async probeNominee(cid: string, pub: string, n: Readonly<Nomination>): Promise<void> {
    if (!this.trackedCids.has(cid) || !this.store.isStarted()) return;
    // The nominee's own fresh address, else the freshest we hold for it.
    const addr = n.addr ?? this.freshestAddrOf(pub) ?? this.providerOf(pub)?.smokeAddr ?? this.holderAddrs.get(cid)?.get(pub);
    if (!addr) {
      console.log(`[StorageManager] Probe of ${pub.slice(0, 12)}… for ${cid.slice(0, 16)}… skipped — no address for it`);
      return;
    }
    const start = Date.now();
    let ok = false;
    try {
      // Everybody can have the root from anybody; of a file in slices it is asked for one only its own number has.
      const t = this.trackedCids.get(cid), own = t?.slices && (await this.sliceFiles.blocksAt(t.slices, pub))?.slice(t.slices.lists.length);
      if (t?.slices && !own?.length) throw new Error('no number');
      const block = own ? own[Math.floor(Math.random() * own.length)]!.cid : cid;
      ok = await this.store.verifyBlockIntegrity(block, await this.store.fetchBlockFromProvider(addr, block, own ? 30_000 : 8_000)) && (!!own || await this.hasSomePart(addr, t));
    } catch { ok = false; }
    if (!ok) {
      console.log(`[StorageManager] Probe of ${pub.slice(0, 12)}… for ${cid.slice(0, 16)}… failed — not counted, nothing recorded`);
      return;
    }
    const latencyMs = Date.now() - start;
    this.signals.recordSuccess(cid, pub);
    this.domains.record(pub, true);
    this.ledger.providerLedger.liveness.record(pub, true);
    this.calibration.recordProbe(pub, 1, true, latencyMs);
    // Withdrawn while we fetched: nothing left to admit it to.
    const tracked = this.trackedCids.get(cid);
    if (!tracked) return;
    const wasHandedOff = this.isHandedOff(cid);
    const prevSize = tracked.confirmedProviders.size;
    if (n.bound && tracked.assigned?.has(pub)) {
      this.admitProven(cid, tracked, pub, n.addr && n.addrTs !== undefined ? { addr: n.addr, ts: n.addrTs } : undefined);
    }
    this.afterEvidence(cid, tracked, prevSize, wasHandedOff);
  }

  /**
   * A few bytes at a random place of a random part. Everybody can have the root from anybody, and who has only a slice has it too. They are held against the copy here;
   * without one, or with a damaged one, it is enough that it has the part.
   */
  private async hasSomePart(addr: string, t: TrackedCid | undefined): Promise<boolean> {
    const { store } = this, part = t?.additionalCids[Math.floor(Math.random() * t.additionalCids.length)];
    if (!part) return true;
    const size = await store.blockSize(part).catch(() => undefined), start = Math.floor(Math.random() * Math.max(1, (size ?? 1) - DATA_CHECK_BYTES + 1)), end = Math.min(size ?? Infinity, start + DATA_CHECK_BYTES);
    const got = await store.fetchRangeFromProvider(addr, part, start, end).catch(() => null);
    if (!got?.byteLength) return false;
    const mine = size === undefined ? null : await store.localRange(part, start, end).catch(() => null);
    if (!mine || (got.byteLength === mine.byteLength && got.every((b, i) => b === mine[i]))) return true;
    const whole = await store.getBlock(part).catch(() => null);
    return !(whole && await store.verifyBlockIntegrity(part, whole));
  }

  /**
   * Admit a holder this owner has itself seen serve the CID, assigned and
   * bound to this owner by its own receipt — within the cap. Its address goes
   * with it: `proveCustody` reads it, and a cross-shard holder may have no
   * other source.
   */
  private admitProven(cid: string, tracked: TrackedCid, pub: string, selfAddr?: { addr: string; ts: number }): void {
    if (!this.admitHolder(cid, tracked, pub)) {
      console.log(`[StorageManager] ${pub.slice(0, 12)}… served ${cid.slice(0, 16)}… but was not admitted: `
        + 'the set is full and it is not live, or all are');
      return;
    }
    if (selfAddr && selfAddr.ts > (this.selfAddrAt.get(pub)?.ts ?? -Infinity)) this.selfAddrAt.set(pub, selfAddr);
    const freshest = this.freshestAddrOf(pub) ?? this.providerOf(pub)?.smokeAddr;
    if (freshest) {
      let byHolder = this.holderAddrs.get(cid);
      if (!byHolder) this.holderAddrs.set(cid, (byHolder = new Map()));
      byHolder.set(pub, freshest);
    }
    this.cidStuckCount.delete(cid);          // a new holder — reset the backoff
  }

  /** What follows any own observation of an own CID: handoff, release, repair pacing, persistence. */
  private afterEvidence(cid: string, tracked: TrackedCid, prevSize: number, wasHandedOff: boolean, mayRelease = true): void {
    const live = this.liveOf(tracked);
    // Say why a confirmed holder does not count (SCREENING.md §2): unknown to
    // discovery, lease lapsed, or sharing a failure domain with another.
    let why = '';
    if (live < tracked.confirmedProviders.size) {
      const now = Date.now();
      const all = [...tracked.confirmedProviders];
      const unknown = all.filter(p => !this.providerOf(p)).length;
      const lapsed = all.filter(p => this.providerOf(p) && !this.ledger.isProviderLive(p, now)).length;
      const unshown = all.filter(p => this.ledger.isProviderLive(p, now) && this.proofs.humanOf(p) === undefined).length;
      const cut = all.filter(p => this.ledger.isProviderLive(p, now) && this.proofs.isCut(p)).length;
      const paused = all.filter(p => this.ledger.isProviderLive(p, now) && this.presence.pauseStandingOf(p, now) === 'lapsed').length;
      why = ` (${unknown} unknown, ${lapsed} lease lapsed, ${unshown} not shown to be anyone, ${cut} revoked by their main, `
        + `${paused} paused longer than a lease, the rest share failure domains)`;
    }
    console.log(`[StorageManager] ${cid.slice(0, 20)}… now ${live} live holder(s) of ${tracked.confirmedProviders.size} confirmed${why}`);
    if (!wasHandedOff && this.isHandedOff(cid)) {
      console.log(`[StorageManager] Handoff complete for ${cid.slice(0, 16)}… (${live} live holders) — safe to close`);
      this.emit('storage:handoff-complete', { cid, live });
      // Say why the bytes stay (SCREENING.md §2): a small fleet may never reach it.
      if (!tracked.slices && live < RELEASE_AT && !this.releasedCids.has(cid)) {
        console.log(`[StorageManager] Keeping own copy of ${cid.slice(0, 16)}… — ${live} live failure domain(s); `
          + `it is released at ${RELEASE_AT} proven (DECISIONS.md D6)`);
      }
    }
    // Try on EVERY qualifying observation, not just the transition: a release
    // declined for unproven custody must be retried. Not for a file nobody was asked about (`reconsider`): proving
    // asks every holder, and after a restart that would be all files at once.
    if (mayRelease && live >= RELEASE_AT) void this.releasePublisherCopy(cid);
    // Still short: make it eligible again ~5 s from now (the backoff was just cleared).
    if (tracked.slices ? this.sliceFiles.isShort(tracked.slices, live) : live < this.targetFor(cid, tracked.confirmedProviders, Date.now())) {
      tracked.lastDistributed = Date.now() - 20_000;
    }
    this.saveTracked(cid, tracked);
    if (tracked.confirmedProviders.size !== prevSize) {
      this.emit('storage:providers-updated', { cid, count: tracked.confirmedProviders.size });
    }
  }

  /**
   * May this (verified) self-receipt move its provider's address? Only if
   * signed after every address record that provider signed and we applied —
   * self-receipts and beacons alike — and not future-dated.
   */
  private freshSelfAddress(receipt: StorageReceipt, now = Date.now()): boolean {
    const ts = receipt.timestamp;
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts > now + SELF_ADDR_MAX_SKEW_MS) return false;
    const newest = Math.max(
      this.selfAddrAt.get(receipt.providerPub)?.ts ?? -Infinity,
      this.presence.freshestBeacon(receipt.providerPub, now)?.ts ?? -Infinity,
    );
    return ts > newest;
  }

  /** The address from the provider's newest record we hold — self-receipt or beacon. */
  private freshestAddrOf(pub: string, now = Date.now()): string | undefined {
    const self = this.selfAddrAt.get(pub);
    const beacon = this.presence.freshestBeacon(pub, now);
    if (beacon?.smokeAddr && (!self || beacon.ts > self.ts)) return beacon.smokeAddr;
    return self?.addr;
  }

  // ── Queries ───────────────────────────────────────────────────────────────

  getReceipts(providerPub: string): StorageReceipt[] {
    return this.observed.receiptsFor(providerPub);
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
      live: this.liveOf(tracked),
      ever: tracked.confirmedProviders.size,
    };
  }

  /** The blocks under `cid` besides its root, as this device sent the file out; undefined if it never did. */
  partsOf(cid: string): string[] | undefined {
    return this.trackedCids.get(cid)?.additionalCids;
  }

  /**
   * File records for files this node OWNS — not a view of the network.
   * For anything else, ask the archives (`node.lookupFiles`).
   */
  getFileIndex(): Map<string, FileIndexRecord> {
    return this.files.index;
  }

  /**
   * Own records another device of these accounts announced or withdrew, asked
   * of the archives (own-files.ts → syncFromArchives; DECISIONS.md D8).
   */
  async syncOwnFiles(...fetch: Parameters<OwnFiles['syncFromArchives']>): Promise<number> {
    const changed = await this.files.syncFromArchives(...fetch);
    await this.letGoWithdrawnElsewhere();
    return changed;
  }

  /** Drop other accounts' file records — the one-time migration off the global index (own-files.ts). */
  async pruneForeignFileIndex(): Promise<void> {
    return this.files.prune();
  }

  /** `isPublic` (stored unencrypted) lets the owner list its holders (D32 (a)); unsaid, it does not. */
  async announceFile(
    cid: string, sizeBytes: number, mimeType: string | undefined, uploaderPub: string, keys: KeyPair, isPublic = false,
  ): Promise<void> {
    const t = this.trackedCids.get(cid), slices = t ? (t.slices ? !isChanging(t) : !t.was && t.confirmedProviders.size === 0 && await this.sliceFiles.wants(t.additionalCids)) : this.sliceFiles.wantsSize(sizeBytes);
    await this.files.announce(cid, sizeBytes, mimeType, uploaderPub, keys, isPublic, slices);
    // This device changed the record, so this device commits it (D2).
    this.commits.schedule(uploaderPub);
  }

  /**
   * What `pub` stores and pays (D2), for the Storage tab: the chain's figures
   * (`EngineLedger.storageStatus`) and the local record, which differs from the
   * committed one only until the debounced commit lands.
   */
  storageAccount(pub: string, now = Date.now()): (NonNullable<ReturnType<EngineLedger['storageStatus']>> & {
    localStoredBytes: number; uncoveredFiles: number;
    /** From when on less is free for it, because its person does not show the space it offers, or offers too little (content/gives.ts). `from` may have passed. */
    lessFree?: { from: number; bytes: number; /** What keeps it, on all devices together. */ offerGB: number };
  }) | null {
    const status = this.ledger.storageStatus(pub, now);
    if (!status) return null;
    const files = this.files.filesOf(pub), { less } = this.payRelays.freeOf(pub);
    return {
      ...status, ...(less ? { lessFree: { from: less.from * STORAGE_EPOCH_MS, bytes: less.free, offerGB: GIVES_GB } } : {}),
      localStoredBytes: this.commits.localStoredBytes(pub),
      uncoveredFiles: files.filter(f => !this.commits.isCovered(pub, f.cid, now)).length,
    };
  }

  /** Is this own file kept at full redundancy right now (custody follows coverage, D2)? */
  isFileCovered(ownerPub: string, cid: string, now = Date.now()): boolean {
    return this.commits.isCovered(ownerPub, cid, now);
  }

  /** `at`: the time of the delete request sent with it. */
  async removeFileAnnouncement(cid: string, ownerPub: string, keys: KeyPair, at = this.deletionTime(cid)): Promise<void> {
    const written = this.withdrawRecord(cid, ownerPub, keys, at);
    this.commits.schedule(ownerPub);
    await written;
  }

  /** Writes down a withdrawal the disk did not take at first; rejects if it still does not. */
  writeWithdrawal(cid: string): Promise<void> { return this.files.writeDown(cid); }
  /** Whose file it was, if it is deleted and that is not written down: it may be deleted again. */
  ownerOfUnwritten(cid: string): string | undefined { return this.files.unwrittenOf(cid); }

  /** Writes the withdrawal down and tells the archives, at once and whatever the disk does; rejects if it is not written. No storage commit: for a deletion made elsewhere that device writes it, and two would fork the chain. */
  private async withdrawRecord(cid: string, ownerPub: string, keys: KeyPair, at: number): Promise<void> {
    const tombstone = withdrawalRecord(cid, ownerPub, at, keys);
    const written = this.files.forget(cid, ownerPub, at, true);
    this.untrack(cid, 'stays');   // until its bytes are gone, as publishDelete says
    this.observed.forgetCid(cid);
    this.net.publishFileAnnouncement(tombstone);
    this.emit('file:index-updated');
    // A withdrawal must be LEARNABLE from an archive, or a holder that missed
    // the tombstone keeps serving withdrawn content.
    void this.files.confirm(cid, ownerPub, at, () => this.net.publishFileAnnouncement(tombstone));
    this.broadcastStorageStats(ownerPub, keys).catch(() => {});
    await written;
  }

  /** Return known provider smoke addresses for a specific CID, for targeted retrieval. */
  getCidSmokeAddrs(cid: string): string[] {
    return Array.from(this.observed.addrsFor(cid) ?? []);
  }

  /**
   * What every app read reports (SmokeStore → `readBlock`; PROPOSALS D10): a
   * served block credits its server, a file read is demand, a block no source
   * could serve re-places the file now.
   */
  private readObserver(): ReadObserver {
    return {
      // The file's known holders, then the block's own (a chunk is tracked under its root).
      sourcesFor: (root, cid) => [...new Set([
        ...this.getCidSmokeAddrs(root), ...(cid === root ? [] : this.getCidSmokeAddrs(cid)),
      ])],
      listedFor: (root) => this.listed.sourcesFor(root),
      listedServed: (root, addr) => this.listed.served(root, addr),
      listedFailed: (root, addr) => this.listed.failed(root, addr),
      slicesOf: (root) => {
        const t = this.trackedCids.get(root), known = this.listed.slicesOf(root);
        return known.length === 0 && t?.slices ? [this.sliceSources(t.slices.lists.map(l => l.cid), t.slices.numbers, [...t.confirmedProviders])] : known;
      },
      sliceFailed: (root, addr) => this.listed.sliceFailed(root, addr),
      // Unawaited: kept off the read path.
      blockRead: (r) => { void this.noteServed(r.servedBy); },
      // Rate × service time = concurrency (Little's Law, custody.ts →
      // `concurrentReads`), which drives replication.
      // Its size, with that time, is what a read draws from a holder's bandwidth (targetFor).
      fileRead: (root, serviceMs, bytes) => this.signals.recordRead(root, Date.now(), serviceMs, bytes),
      readFailed: (root) => this.repairOnReadFailure(root),
    };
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
