import { milliUnits } from '../core/amount';
import { NetworkType } from '../core/dag-ledger';
import { EngineLedger } from '../ledger/engine-ledger';
import type { QuorumPolicy } from '../engine/core/attestation';
import { Libp2pNetwork, bakedBootstrapAddrs, type DialTarget } from './libp2p-network';
import {
  resolveAccountDetailed, relayHttpBase, fetchBlockByHash, fetchTakenSends, SENDS_NAMED_MAX, fetchProviders, fetchProviderGenesis, fetchFileRecords, fetchPresence, fetchSeats, postCheckResult, postPresence,
  fetchCalibration, postCalibration, postHolderList, fetchCheckpointStart, fetchEarlierBlock,
} from './account-resolver';
import { foldProviderBlocks } from '../engine/content/provider-discovery';
import { verifyStorageMsg } from './storage-signing';
import { MAX_LISTS_PER_ANSWER, verifiedHolderLists } from '../engine/content/holder-list';
import { foldFileRecords, liveUploaders, newestVerifiedFor, ranksAt, FILE_QUERY_LIMIT_MAX, type FileRecord } from '../engine/content/file-index';
import { SmokeStore, setTurnCredentialBases } from './smoke-store';
import { StorageManager } from './storage-manager';
import type { RelayWord } from './storage/watch';
import type { KeyPair } from '../core/crypto';
import { EventEmitter } from '../core/events';
import { multiaddr } from '@multiformats/multiaddr';
import { verifyBlock, type Block as EngineBlock } from '../engine/core/block';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { sign as engineSign, verify as engineVerify } from '../engine/core/keys';
import { type CommitteeVote } from '../engine/consensus/finality';
import { getDeviceId } from './node/device';
import { kv } from './kv';
import { ledgerAccountFrom, ownAccountRecord, signAccountData, verifyAccountData } from './node/account-records';
import { subAccountName } from '../engine/core/sub-accounts';
import { resolveAccountWith } from './node/account-resolution';
import { publishBlocks, PublishScheduler } from './node/publish';
import {
  sweepWithdrawn, requireAnswer, WITHDRAWAL_FULL_CHECK_KEY, PER_CID_RECORD_LIMIT, RECENT_WITHDRAWALS_LIMIT,
} from './node/withdrawal-sweep';
import { Claims } from './node/claims';
import { OwnDevices } from './node/own-devices';
import { gated, type OwnWriteGate } from './node/own-writes';
import { ClaimEvidence } from './node/claim-evidence';
import { ChainStarts } from './node/chain-starts';
import { FOREIGN_SHARD_MS, Interest, deviceFits, humanShown } from './node/interest';
import { checkpointBeforeSend, checkpointForStorage } from './node/checkpoints';
import { revokeSub, type RevokeAttempt } from './node/sub-cut';
import { recallableAt, recallSend, refereesVoided, type RecallAttempt } from './node/recall';
import type { SignerKeys } from '../ledger/engine/types';
import { gossipSubAdapter, type PubsubLike } from './node/peers';
import { RelayBases, checkRelayLivenessWith, RELAY_LIVENESS_INTERVAL_MS } from './node/relays';
import { RELAY_FAIL_EVICT } from './p2p/known-relays';
import { PendingBlocks, BoundedSeen, inboxSignalKey, inboxSignalPayload, MAX_INBOX, MAX_PENDING_BLOCKS } from './node/ingest';
import { localCommitteeVotes } from './node/votes';
import { FutureDeferrals } from '../engine/net/future-deferrals';
import { discoveryRetryDelay, discoveryPollMs } from './node/discovery';

export interface NodeStats {
  status: 'stopped' | 'running' | 'validating';
  uptime: number;
  network: NetworkType;
  peerId: string;
  peerCount: number;
}

/** A server's own-chain write refused for now (node/own-writes.ts); the browser never sees it. */
const WAIT_FOR_RELAYS = 'the last block is not on enough relays yet: try again shortly';
/** A write its owner waits for: how often it is tried while the relays catch up, or while this device does, and the pause between. ASSUMED. */
const OWN_WRITE_TRIES = 6, OWN_WRITE_WAIT_MS = 1_000;

/** File records asked of one relay before a read. */
const SOURCE_ROWS = 10;
/** After the first listed holder is reachable, how long the other relays get before the read starts. ASSUMED. */
const LISTS_GRACE_MS = 500;
/** The most a read waits to learn its sources. ASSUMED. */
const LEARN_SOURCES_MS = 5_000;

/** Claims started at once by gossip alone: each costs the relays requests, and a payer's key is free. The rest wait for the inbox signal or the minute's check. ASSUMED. */
const MAX_WAKES = 4;

let contentStoreFor: () => SmokeStore = () => new SmokeStore();

/** Where nodes built after this keep their blocks; smoke's browser store by default. A server sets it before building its node. */
export function useContentStore(factory: () => SmokeStore): void { contentStoreFor = factory; }

export class NeuronNode extends EventEmitter {
  ledger: EngineLedger;
  net: Libp2pNetwork;
  /** Smoke content store (IndexedDB/OPFS + HTTP-over-WebRTC). */
  store: SmokeStore;
  storage: StorageManager;
  /** Archive query bases + the base → multiaddr map behind reportRelayBase (node/relays.ts). */
  private readonly relays: RelayBases;
  /** Every claim path behind the own-head safety gate (node/claims.ts). */
  private readonly claims: Claims;
  private readonly claimEvidence: ClaimEvidence;
  private readonly ownDevices: OwnDevices;
  private readonly starts: ChainStarts;
  /** A server's rule for its own chain (node/own-writes.ts); never set in the browser. */
  private ownWriteGate: OwnWriteGate | undefined;

  private status: 'stopped' | 'running' | 'validating' = 'stopped';
  private startTime: number | null = null;
  private resyncInterval: ReturnType<typeof setInterval> | null = null;
  private publishInterval: ReturnType<typeof setInterval> | null = null;
  private resyncDebounce: ReturnType<typeof setTimeout> | null = null;
  private pendingInboundTimer: ReturnType<typeof setInterval> | null = null;
  private providerDiscoveryTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * One-shot timers armed by start(), addLocalKey() and the discovery retries.
   * stop() clears them all: left running, a stop()/start() cycle doubled every
   * start-up task and every retry chain. An entry leaves when it fires or on stop().
   */
  private readonly lifecycleTimers = new Set<ReturnType<typeof setTimeout>>();
  /**
   * Bumped by stop(). An async chain (a discovery retry, the provider poll)
   * captures it and stops re-arming once it changes — its timer may already
   * have fired and be awaiting a fetch when stop() runs, so clearing timers
   * alone cannot catch it.
   */
  private lifecycleEpoch = 0;
  /** Engine blocks waiting for their parent — TTL plus total and per-account caps (node/ingest.ts). */
  private pendingEngineBlocks = new PendingBlocks<EngineBlock>();
  /** T2: gossiped blocks dated past our clock + skew, judged once due (engine/net/future-deferrals.ts). */
  private deferredEngineBlocks = new FutureDeferrals<EngineBlock>();
  /**
   * Gossiped blocks that arrive while start() has not yet replayed the store;
   * they go through the live ingest right after the replay. Null outside that
   * window, capped at MAX_PENDING_BLOCKS (a dropped block's dedup is cleared,
   * so a re-broadcast retries). Needed because nothing persists a block before
   * the ledger accepts it: one that arrived unheard would be lost.
   */
  private preReplayBlocks: EngineBlock[] | null = null;
  /** Accounts dirtied since the last resync — an empty set skips the pass. */
  private dirtyAccounts: Set<string> = new Set();
  /**
   * Blocks already broadcast, so an incremental publish sends only newer ones.
   * Weak: an entry goes when its block leaves the ledger — nothing to sweep.
   */
  private publishedBlocks = new WeakSet<EngineBlock>();
  /** Debounced publish; a debounced publish that any caller asked to be full stays full. */
  private publishScheduler = new PublishScheduler((full) => { void this.publishLocalData(full); });
  /** IDB version watermarks at the last resync, so resync reads only newer writes. */
  private lastSyncedAccountVersion = 0;
  private lastSyncedEngineBlockVersion = 0;

  localKeys: Map<string, KeyPair> = new Map();
  private processedInbox = new BoundedSeen(MAX_INBOX);
  private readonly interest = new Interest({
    isLocal: (pub) => this.localKeys.has(pub), isHeld: (pub) => this.ledger.getAccountHead(pub) !== null,
  });
  private waking = 0;
  private watchedInboxes: Set<string> = new Set();
  private relayLivenessInterval: ReturnType<typeof setInterval> | null = null;

  /** `identityPolicy`: tests only — the ledger's default is the baked set (D0). */
  constructor(network: NetworkType = 'testnet', identityPolicy?: QuorumPolicy) {
    super();
    this.ledger = new EngineLedger(network, undefined, identityPolicy);
    this.net = new Libp2pNetwork(network);
    // Before the replay the ledger is empty and cannot tell: everything is buffered, and asked about when drained.
    this.net.setBlockFilter((b) => this.preReplayBlocks !== null || !!this.interest.wants(b));
    this.store = contentStoreFor();
    this.relays = new RelayBases({
      knownRelayAddrs: () => this.net.getKnownRelays().map((r) => r.addr),
      bootstrapAddrs: () => bakedBootstrapAddrs(),
      httpBase: (a) => relayHttpBase(a),
    }, {
      recordRelaySeen: (addr) => this.net.recordRelaySeen(addr),
      markRelayFailed: (addr) => this.net.markRelayFailed(addr),
    });
    this.ownDevices = new OwnDevices({
      ledger: this.ledger, isLocal: (pub) => this.localKeys.has(pub),
      genesis: (pubs) => fetchProviderGenesis(this.relayResolveBases(), this.ledger.network, pubs),   // at most GENESIS_QUERY_MAX, those the baked relays named first
      take: (block) => this.handleIncomingEngineBlock(block),
      follow: (pub) => this.engineResyncAccount(pub),
    });
    this.claims = new Claims({
      learnDevices: (pub, named) => { void this.ownDevices.learn(pub, named).catch(() => {}); },
      ledger: this.ledger, net: this.net, localKeys: this.localKeys,
      bases: () => this.relays.bakedFirst(),
      resync: (accountId, sendHash) => this.engineResyncAccount(accountId, sendHash),
      emit: (event, data) => this.emit(event, data),
      later: (fn, ms) => this.later(fn, ms),
      ownWriteGate: () => this.ownWriteGate,
      fromOthers: (block) => { this.publishedBlocks.add(block); },
      // D21: a send old enough to have been recalled is claimed only if no referee voided it.
      voidedByReferees: async (sendHash) => {
        const send = this.ledger.allBlocks.get(sendHash);
        if (!send || Date.now() < recallableAt(send, this.ledger.checkpointPolicy)) return false;
        return refereesVoided(this.relayResolveBases(), this.ledger.network, sendHash, this.ledger.checkpointPolicy);
      },
    });
    // D31 (a): an account we follow is held from its checkpoint, ours never.
    this.starts = new ChainStarts({
      ledger: this.ledger,
      isOwn: (pub) => this.localKeys.has(pub),
      admits: (genesis) => this.admits(genesis),
      fits: (genesis) => this.fits(genesis),
      fetchStart: (pub, accept) => fetchCheckpointStart(this.relayResolveBases(), pub, this.ledger.network, accept),
      fetchEarlier: (hash, accept) => fetchEarlierBlock(this.relayResolveBases(), hash, this.ledger.network, accept),
      load: () => this.net.loadChainStarts(),
      save: (row) => this.net.saveChainStart(row),
      remove: (pub) => this.net.deleteChainStart(pub),
    });
    // S42: a receive of a send already past its recall horizon waits for the referees' `claim`.
    this.claimEvidence = new ClaimEvidence({
      ledger: this.ledger,
      bases: () => this.relayResolveBases(),
      markShown: (hash) => this.net.markEngineClaimShown(hash),
      republish: (block) => { try { this.net.publishEngineBlock(block); } catch { /* best-effort */ } },
    });
    this.storage = new StorageManager(this.ledger, this.net, this.store, this.localKeys);
    // Only the archives can CONFIRM a file announcement landed; StorageManager
    // owns no relay bases, so the query is injected.
    // The owner's OWN newest verified record, tombstones included: lookupFiles
    // folds tombstones away, so a withdrawal could never be confirmed and was
    // re-published (as identical bytes gossip dedups) until the attempts ran out.
    // Presence is asked of the relays, never gossiped (DECISIONS.md D8).
    this.storage.setGenesisTransport((pubs) => fetchProviderGenesis(this.relayResolveBases(), this.ledger.network, pubs, undefined, undefined,
      (base, ok) => this.reportRelayBase(base, ok)));
    this.storage.setPresenceTransport({
      post: (env) => postPresence(this.relayResolveBases(), this.ledger.network, env),
      fetch: (pubs, onBeacons, onGot) => fetchPresence(this.relayResolveBases(), this.ledger.network, pubs, undefined, undefined,
        (base, ok) => this.reportRelayBase(base, ok), onBeacons, onGot),
    });
    this.storage.setFeeLocker((pub, mine) => this.lockStorageFee(pub, mine), pub => this.claims.ownChainIsCurrent(pub, undefined, true));
    this.storage.setSeatsTransport({
      seats: (ask) => fetchSeats(this.relayResolveBases(), this.ledger.network, ask),
      report: (r) => postCheckResult(this.relayResolveBases(), this.ledger.network, r),
    });
    this.storage.setPayBases(() => this.relays.bakedFirst());
    // Calibration results likewise (D11): posted by probers, asked about holders.
    this.storage.setCalibrationTransport({
      post: (body) => postCalibration(this.relayResolveBases(), this.ledger.network, body),
      fetch: (providers) => fetchCalibration(this.relayResolveBases(), this.ledger.network, providers, undefined, undefined,
        (base, ok) => this.reportRelayBase(base, ok)),
    });
    // And the owner's signed holder lists of its public files (D32 (a)).
    this.storage.setHolderListTransport((list) => postHolderList(this.relayResolveBases(), this.ledger.network, list));
    this.storage.setRelayWord((cid, owner) => this.relayWordOn(cid, owner));
    this.storage.setArchiveProbe(async (cid: string, uploaderPub: string) => {
      const { records, answered } = await fetchFileRecords(
        this.relayResolveBases(), this.ledger.network, { cid, limit: 50 });
      if (answered === 0) throw new Error('no archive answered');
      const mine = await newestVerifiedFor(records, cid, uploaderPub,
        (payload, pub, signature) => verifyStorageMsg(signature, payload, pub));
      return { present: !!mine, removed: !!mine?.removed, at: mine && ranksAt(mine) };
    });
  }

  private eventsWired = false;

  /** Every own-chain block this node creates by itself asks `gate` first (a server, before start()). */
  useOwnWriteGate(gate: OwnWriteGate): void {
    this.ownWriteGate = gate;
    this.storage.setOwnWriteGate(gate);
  }

  /** A one-shot timer stop() cancels (lifecycleTimers). */
  private later(fn: () => void, ms: number): void {
    const t = setTimeout(() => { this.lifecycleTimers.delete(t); fn(); }, ms);
    this.lifecycleTimers.add(t);
  }

  private wireEvents(): void {
    if (this.eventsWired) return;
    this.eventsWired = true;

    this.net.on('account:synced', async (data: unknown) => {
      const acc = data as Record<string, unknown>;
      const pub = String(acc.pub);
      if (acc._sig) {
        const valid = verifyAccountData(acc);
        if (!valid) { console.warn(`[Node] Rejected account ${pub.slice(0, 12)}... - invalid signature`); return; }
      }
      const knownBefore = this.ledger.accounts.has(pub);
      // Always register (merge or create) — returning early for known accounts
      // once caused one-way sync.
      this.ledger.registerAccount(ledgerAccountFrom(acc, String(acc.username), pub));
      this.emit('account:synced', acc);
      // A NEW peer has data — reply with everything so the handshake completes
      // both ways. A known one is only re-announcing (every 20 s), and a full
      // reply to that was the full republish the timer no longer does.
      this.schedulePublish(500, !knownBefore);
    });

    // ('engineblock:received' is wired in start(), before the network starts.)

    // A locally-detected double-spend → gossip the evidence on the equivocator's
    // shard so its holders and followers freeze it.
    this.ledger.on('account:equivocated', (ev: unknown) => {
      const e = ev as { accountId: string; a: EngineBlock; b: EngineBlock };
      this.emit('account:equivocated', { pub: e.accountId });
      try { this.net.publishEngineConflict(this.ledger.getShardOf(e.accountId), e.a, e.b); } catch { /* best-effort */ }
    });
    // Inbound double-spend evidence → verify + freeze the account (idempotent).
    this.net.on('engineconflict:received', (d: unknown) => {
      const { a, b } = d as { a: EngineBlock; b: EngineBlock };
      this.ledger.applyEvidenceFromBlocks(a, b);
    });

    // Committee finality: local validators sorted onto a block's committee vote;
    // the ledger verifies + tallies inbound votes, and 2/3 of seats marks it `final`.
    this.ledger.on('block:added', (b: unknown) => this.maybeCastCommitteeVotes(b as EngineBlock));
    this.net.on('enginevote:received', (v: unknown) => {
      try { this.ledger.applyCommitteeVote(v as CommitteeVote); } catch { /* malformed vote */ }
    });
    this.ledger.on('block:final', (d: unknown) => this.emit('block:final', d));

    this.ledger.on('block:added',      (b: unknown) => this.emit('block:added', b));
    this.ledger.on('block:confirmed',  (b: unknown) => this.emit('block:confirmed', b));
    // (No 'block:conflict': the engine ledger never emits it — an equivocation
    // is 'account:equivocated', handled above.)
    this.ledger.on('block:rejected',   (b: unknown) => this.emit('block:rejected', b));

    this.net.on('peer:connected', (id: unknown) => {
      this.emit('peer:connected', id);
      // Re-broadcast local data for the new peer — debounced, and delayed 2 s
      // so the GossipSub mesh forms first.
      this.schedulePublish(2000, true);
    });
    this.net.on('peer:disconnected', (id: unknown) => this.emit('peer:disconnected', id));

    this.net.on('generation:changed', (isReset: unknown) => {
      if (isReset) {
        // A testnet reset — wipe in-memory state; the UI reloads (ui/events.ts).
        this.ledger.reset();
        this.starts.clear();
        this.localKeys.clear();
        this.processedInbox.clear();
        this.interest.clear();
        this.emit('generation:reset'); // → ui/events.ts → location.reload()
      } else {
        // Generation-only update (IDB not cleared): re-publish so our messages
        // pass peers' _gen filter.
        this.later(() => { void this.publishLocalData(); }, 1000);
      }
    });

    // Every storage event NeuronChainAPI declares, from the collaborator that raises it.
    for (const ev of ['storage:registered', 'storage:deregistered']) {
      this.ledger.on(ev, (d: unknown) => this.emit(ev, d));
    }
    for (const ev of ['storage:cached', 'storage:deleted']) {
      this.storage.on(ev, (d: unknown) => this.emit(ev, d));
    }

    for (const pub of this.localKeys.keys()) {
      this.startInboxWatch(pub);
      this.net.subscribeEngineShard(this.ledger.getShardOf(pub)); // hold our own accounts' shards
    }
  }

  // ── Engine-block ingest ───────────────────────────────────────────────────
  // The only block ingest: the legacy AccountBlock auto-receive / conflict-vote
  // path is deleted (it fed on legacy IDB blocks the engine always rejects, and
  // signed with app keys where the engine needs engine keys). addBlock is synchronous.

  /** Gossip intake. A stable reference, so wiring it again is a no-op (EventEmitter keeps a Set). */
  private readonly onGossipedEngineBlock = async (block: unknown): Promise<void> => {
    const b = block as EngineBlock;
    if (this.preReplayBlocks) {
      if (this.preReplayBlocks.length < MAX_PENDING_BLOCKS) this.preReplayBlocks.push(b);
      else this.net.forgetEngineBlock(b.hash);
      return;
    }
    await this.takeGossiped(b);
  };

  /** What gossip delivered, by what it is to us. What others hand over because this node asked for it goes straight to handleIncomingEngineBlock. */
  private async takeGossiped(block: EngineBlock): Promise<void> {
    const want = this.interest.wants(block);
    // Asked twice: the relays may take seconds to say who is behind a device, and a reset or a stop() meanwhile ends the wish.
    if (want === 'chain' && await this.admits(block, () => this.interest.mayQuestion(block.accountId)) && this.interest.wants(block) === 'chain') {
      await this.handleIncomingEngineBlock(block);
      return;
    }
    // Not held: the same block must be taken when its chain is pulled.
    this.net.forgetEngineBlock(block.hash);
    if (want === 'inbound') this.wakeClaim(block);
  }

  private admits(genesis: EngineBlock, mayAsk?: () => boolean): Promise<boolean> {
    return humanShown(genesis, {
      ledger: this.ledger, isLocal: (pub) => this.localKeys.has(pub),
      genesis: (pubs) => fetchProviderGenesis(this.relayResolveBases(), this.ledger.network, pubs),
    }, mayAsk);
  }

  private fits(genesis: EngineBlock): boolean {
    return deviceFits(genesis, { ledger: this.ledger, isLocal: (pub) => this.localKeys.has(pub) });
  }

  /** A transfer to us from an account not followed: what the inbox signal would have started, should that be lost. */
  private wakeClaim(send: EngineBlock): void {
    const to = send.recipient!, key = `gossip:${send.hash}`;
    if (this.waking >= MAX_WAKES || this.processedInbox.has(key) || this.processedInbox.has(inboxSignalKey(send.hash, send.accountId))
      || this.ledger.transferSettled(send.hash)) return;
    this.processedInbox.add(key);
    this.waking++;
    void this.claimOrPull(to, send.accountId, send.hash).catch(() => {}).finally(() => { this.waking--; });
  }

  /** G2: claim via a proof packet (no sender chain held); fall back to the chain pull if no relay can serve one yet. */
  private async claimOrPull(to: string, sender: string, sendHash: string): Promise<void> {
    const epoch = this.lifecycleEpoch;
    if (!await this.claims.claimViaProof(to, sender, sendHash) && epoch === this.lifecycleEpoch) this.engineResyncAccount(sender, sendHash);
  }

  /**
   * A reset (from any path, including one landing inside start()) drops what
   * was gossiped under the old generation and not yet ingested: drained after
   * the wipe, it was written to the fresh store and republished under the new
   * generation's `_gen`, which peers accept. Wired with onGossipedEngineBlock.
   */
  private readonly onResetDropBuffered = (isReset: unknown): void => {
    if (!isReset) return;
    if (this.preReplayBlocks) this.preReplayBlocks = [];
    this.pendingEngineBlocks = new PendingBlocks<EngineBlock>();
    this.deferredEngineBlocks.clear();
  };

  /**
   * Gossip reaches the store only here, once the ledger has accepted the
   * block: an orphan waits in memory (pendingEngineBlocks) and is written when
   * its parent lands; a refused block is never written, except a fork sibling
   * kept as double-spend evidence. Written before validation, a refused block
   * was re-seated at the next start (ARCHITECTURE §13 S28; SCREENING.md §13).
   */
  private async handleIncomingEngineBlock(block: EngineBlock): Promise<void> {
    // T2 (D1), first sight only: a block dated past our clock + skew waits,
    // unjudged and unstored; dedup is cleared so a re-broadcast can land too.
    // Never applied on replay (replayPersisted), so it cannot cut a stored chain.
    if (!this.deferredEngineBlocks.admit(block, Date.now())) {
      this.net.forgetEngineBlock(block.hash);
      return;
    }
    if (!this.fits(block)) { this.net.forgetEngineBlock(block.hash); return; }
    const seenAt = Date.now();
    let result = this.ledger.addBlock(block, seenAt);
    // Its chain is held from a checkpoint and it names an older send: fetch that, then judge it again.
    if (result.needs?.length && await this.starts.show(block.accountId, result.needs)) result = this.ledger.addBlock(block, seenAt);
    if (result.success) {
      // Saved and somebody else's to send: the 20 s pass sends only what this node made. A full pass still offers it to a new peer.
      await this.net.saveEngineBlock(block, seenAt).then(() => { this.publishedBlocks.add(block); }, () => {});
      this.dirtyAccounts.add(block.accountId);
      this.emit('engineblock:received', block);
      await this.claims.autoReceiveEngine(block);
      const children = this.pendingEngineBlocks.take(block.hash);
      if (children) {
        for (const child of children) await this.handleIncomingEngineBlock(child);
      }
    } else if (result.error === 'missing prior chain' || result.error === 'non-sequential') {
      // Parent (or an intermediate block) not yet applied: queue and clear dedup.
      this.net.forgetEngineBlock(block.hash);
      this.pendingEngineBlocks.add(block, Date.now());
    } else {
      // A fork sibling the ledger kept as evidence (it froze the account) is
      // written now: freezes are memory-only, and only the stored pair makes
      // the restart replay re-freeze before the sweep claims the voided send.
      if ((result.error === 'stale/conflicting' || result.error === 'conflicting open')
        && this.ledger.allBlocks.get(block.hash) === block) {
        await this.net.saveEngineBlock(block).catch(() => {});
      }
      // Bad hash/sig/genesis/conflict — drop, but let a re-broadcast retry.
      this.net.forgetEngineBlock(block.hash);
    }
  }

  /**
   * For each local bonded validator, VRF self-sortition for `block`'s shard; on
   * winning seats, vote, count it locally and gossip it. Non-validators (the
   * common case) do nothing — zero common-path cost.
   */
  private maybeCastCommitteeVotes(block: EngineBlock): void {
    for (const vote of localCommitteeVotes(block, this.localKeys, this.ledger)) {
      this.ledger.applyCommitteeVote(vote); // count our own vote
      try { this.net.publishEngineVote(vote); } catch { /* best-effort */ }
    }
  }

  private startInboxWatch(pub: string): void {
    if (this.watchedInboxes.has(pub)) return;
    this.watchedInboxes.add(pub);
    this.net.watchInbox(pub, async (signal) => {
      const key = inboxSignalKey(signal.blockHash, signal.sender);
      if (this.processedInbox.has(key)) return;
      // Engine identity: the sender signs with its engine key over accountId. Unsigned, anyone could name any account for us to pull.
      const payload = inboxSignalPayload(signal.blockHash, signal.sender, pub, signal.amount);
      if (!signal.signature || !engineVerify(signal.signature, payload, signal.sender)) { console.warn(`[Inbox] Rejected signal - invalid signature`); return; }
      this.processedInbox.add(key);
      this.emit('inbox:signal', signal);
      if (!this.ledger.transferSettled(signal.blockHash)) await this.claimOrPull(pub, signal.sender, signal.blockHash);
    });
  }

  /**
   * Pull an engine account's chain tail from the shard's holders. Blocks arrive
   * on the engine-blocks topic → handleIncomingEngineBlock; this only asks.
   * A foreign chain not held yet starts at its checkpoint when a relay has one
   * (chain-starts.ts); `sendHash`: the payment it is pulled for, which may be older.
   */
  private engineResyncAccount(accountId: string, sendHash?: string): void {
    const shard = this.ledger.getShardOf(accountId);
    // Verbose; enable in the browser console with localStorage.neuron_debug = '1'.
    try { if (localStorage.getItem('neuron_debug') === '1') console.log(`[engine] pull acct=${accountId.slice(0, 12)}… shard=${shard} have=${this.ledger.getAccountHead(accountId)?.index ?? -1}`); } catch { /* no localStorage */ }
    this.interest.ask(accountId);
    // The holder's answer comes on the shard's topic. Our own devices are heard for good, others for a while.
    const own = (pub?: string) => pub !== undefined && this.localKeys.has(pub);
    if (own(accountId) || own(this.ledger.subParentOf(accountId))) this.net.subscribeEngineShard(shard);
    else this.net.watchEngineShard(shard, FOREIGN_SHARD_MS);
    const ask = () => this.net.requestEngineDelta(accountId, this.ledger.getAccountHead(accountId)?.index ?? -1, shard);
    const epoch = this.lifecycleEpoch;
    void this.startChain(accountId, sendHash).then(() => {
      if (epoch !== this.lifecycleEpoch) return;   // stopped meanwhile
      ask();
      this.later(ask, 1500);   // once more, after the new shard's mesh forms
    });
  }

  private async startChain(accountId: string, sendHash?: string): Promise<void> {
    if (this.localKeys.has(accountId)) return;
    const checkpoint = await this.starts.start(accountId);
    if (checkpoint) {
      this.dirtyAccounts.add(accountId);
      for (const child of this.pendingEngineBlocks.take(checkpoint.hash) ?? []) await this.handleIncomingEngineBlock(child);
    }
    const older = checkpoint ? this.ledger.provenBeforeStart(accountId) : [];
    if (sendHash && !this.ledger.allBlocks.has(sendHash)) older.push(sendHash);
    if (older.length) await this.starts.show(accountId, older);
  }

  addLocalKey(pub: string, keys: KeyPair): void {
    this.localKeys.set(pub, keys);
    void this.starts.forget(pub).catch(() => {});
    this.net.subscribeEngineShard(this.ledger.getShardOf(pub)); // queues if not running
    if (this.status !== 'stopped') {
      this.startInboxWatch(pub);
      // An account added after start (recovery, new device) pulls its own chain
      // and asks the archive for sends made while it was offline.
      this.later(() => {
        this.engineResyncAccount(pub); void this.claims.checkPendingInbound(pub); this.syncOwnFilesSoon(); void this.nameOwnDevice(pub);
        void this.claims.sweepUnclaimedReceives();
      }, 1500);
    }
  }

  /**
   * A device's name ends in its main account's, which a server or an app's own account does not know: it asks the relays. Without a
   * name no relay keeps the record, and nobody can look the device up to pay it.
   */
  async nameOwnDevice(pub: string): Promise<void> {
    const acc = this.ledger.getAccountByPub(pub), open = this.ledger.getAccountChain(pub).find(b => b.type === 'sub-open'), keys = this.localKeys.get(pub);
    if (!acc || acc.username || !open?.parent || !keys || !await this.resolveAccount(open.parent)) return;
    const main = this.ledger.getAccountByPub(open.parent)?.username, username = main && subAccountName(main, open.label ?? '');
    if (!username) return;
    this.ledger.updateAccountFields(pub, { username, createdAt: open.timestamp, faceMapHash: '' });
    this.net.saveAccount(signAccountData(ownAccountRecord(acc), keys));
  }

  /** A device just approved writes its first block itself, on its own machine: asked for until it is here, for two minutes. The minute's check finds a later one. */
  expectDevice(main: string, device: string, tries = 24): void {
    if (this.status !== 'running' || tries <= 0 || this.ledger.isSubAccount(device)) return;
    void this.ownDevices.learn(main, [device], true).catch(() => {}).finally(() => this.later(() => this.expectDevice(main, device, tries - 1), 5_000));
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.status !== 'stopped') return;
    // Gossip intake opens before the network does; until the replay below has
    // run, blocks wait in preReplayBlocks.
    this.preReplayBlocks = [];
    this.net.on('engineblock:received', this.onGossipedEngineBlock);
    this.net.on('generation:changed', this.onResetDropBuffered);
    await this.net.start();

    // WebRTC signalling rides the GossipSub mesh rather than a relay WebSocket
    // hub, so the hub is not a single point of failure.
    const gsAdapter = gossipSubAdapter(
      this.net.libp2p.services.pubsub as unknown as PubsubLike,
      this.net.libp2p.peerId.toString(), this.ledger.network,
    );

    await this.store.start(gsAdapter);
    await this.storage.start();
    this.wireEvents();

    const accounts = await this.net.loadAccounts();

    for (const [pub, accData] of accounts) {
      this.ledger.registerAccount(ledgerAccountFrom(accData, String(accData.username || ''), String(accData.pub || pub)));
    }

    // Replay persisted engine blocks (sorted open→dependent) in ONE
    // fixpoint: proof-claimed foreign blocks (nft-mint, send, nft-send) have no
    // chain context, so addBlock rejects them and they are re-seated via
    // restoreVerifiedBlock — but BEFORE any chain stuck on them is given up,
    // or a round-tripped NFT's next burn/send cuts the owner's chain mid-replay
    // (EngineLedger.replayPersisted). Idempotent vs the per-wallet open replay.
    // The store holds only what this ledger holds (accepted, own, proof-claimed,
    // or a fork sibling kept as evidence) — the publish loop writes allBlocks.
    await this.starts.restore();
    const meta = await this.net.loadEngineBlockMeta();
    this.ledger.replayPersisted(await this.net.loadAllEngineBlocks(), (hash) => meta.get(hash));
    // Then what was gossiped meanwhile, through the live ingest (it persists on accept).
    const early = this.preReplayBlocks ?? [];
    this.preReplayBlocks = null;
    for (const block of early) await this.takeGossiped(block);

    // Seed peer fallbacks from known smoke addresses. They come from off-chain
    // presence beacons, so on a cold start this is usually empty.
    for (const provider of this.ledger.getStorageProviders()) {
      if (provider.smokeAddr) this.store.addPeerFallback(provider.smokeAddr);
    }

    this.lastSyncedAccountVersion = this.net.getAccountVersionCounter();
    this.lastSyncedEngineBlockVersion = this.net.getEngineBlockVersionCounter();

    this.resyncInterval = setInterval(() => this.resyncFromNet(), 60_000);
    this.relayLivenessInterval = setInterval(() => this.checkRelayLiveness(), RELAY_LIVENESS_INTERVAL_MS);
    // Every 20 s: publish what is new since the last publish, sweep.
    this.publishInterval = setInterval(() => {
      this.publishLocalData(false);
      this.claims.sweepUnclaimedReceives();
      void this.claimEvidence.sweep().catch(() => {});
      void this.releaseDeferredBlocks();
    }, 20_000);

    this.later(() => { void this.publishLocalData(); }, 3000);
    // TURN credentials are minted per relay, so smoke needs the relay bases.
    // Provider discovery (storage blocks gossip per shard, so without it the
    // pool is only us) retries early because the first try races relay setup.
    setTurnCredentialBases(this.relayResolveBases());
    this.later(() => { void this.discoverProvidersWithRetry(); }, 8000);
    this.scheduleProviderDiscovery();
    // Bootstrap: pull our own chains (archives serve them) and ask for inbound
    // sends made while offline — delayed so connections and shard meshes form.
    this.later(() => {
      for (const pub of this.localKeys.keys()) {
        this.engineResyncAccount(pub);
        void this.claims.checkPendingInbound(pub);
      }
      void this.claims.sweepUnclaimedReceives();   // pulls the payers of what was left on offer, then claims
      this.syncOwnFilesSoon();
    }, 6000);
    // Backstop: a missed inbox signal heals within a minute, without a reload.
    this.pendingInboundTimer = setInterval(() => {
      for (const pub of this.localKeys.keys()) this.claims.checkPendingInbound(pub);
    }, 60_000);

    this.status = 'running';
    this.startTime = Date.now();
    this.emit('node:started');
  }

  /** Judge the T2-deferred blocks that have come due, oldest first (a chain's own order). */
  private async releaseDeferredBlocks(): Promise<void> {
    for (const block of this.deferredEngineBlocks.takeDue(Date.now())) {
      await this.handleIncomingEngineBlock(block);
    }
  }

  private async resyncFromNet(): Promise<void> {
    if (this.dirtyAccounts.size === 0) return;
    this.dirtyAccounts.clear();
    try {
      const accounts = await this.net.loadChangedAccounts(this.lastSyncedAccountVersion);
      let newAccounts = 0;
      for (const [pub, accData] of accounts) {
        if (!accData.username) continue;
        if (accData._sig) {
          const valid = verifyAccountData(accData);
          if (!valid) continue;
        }
        const existing = this.ledger.accounts.has(pub);
        this.ledger.registerAccount(ledgerAccountFrom(accData, String(accData.username), String(accData.pub || pub)));
        if (!existing) newAccounts++;
      }

      // No legacy AccountBlock pass: the engine rejects every one (wrong hash
      // encoding), so it only ever registered placeholder accounts for them.
      // Engine blocks persisted since the last resync that this ledger lacks.
      // This node writes only what its ledger holds, so these come from another
      // writer of the same store (another tab); addBlock re-validates them.
      for (const block of await this.net.loadEngineBlocksSince(this.lastSyncedEngineBlockVersion)) {
        if (!this.ledger.allBlocks.has(block.hash)) await this.handleIncomingEngineBlock(block);
      }

      this.lastSyncedAccountVersion = this.net.getAccountVersionCounter();
      this.lastSyncedEngineBlockVersion = this.net.getEngineBlockVersionCounter();

      // `newBlocks` was only ever counted on that legacy pass, so it was 0 in practice.
      if (newAccounts > 0) {
        this.emit('resync', { newAccounts, newBlocks: 0 });
      }
    } catch (err) { console.error('[Resync] error:', err); }
  }

  requestResync(): void {
    if (this.status === 'stopped') return;
    if (this.resyncDebounce) clearTimeout(this.resyncDebounce);
    this.resyncDebounce = setTimeout(() => { this.resyncDebounce = null; this.resyncFromNet(); }, 500);
  }

  private schedulePublish(delayMs: number, full: boolean): void {
    this.publishScheduler.schedule(delayMs, full);
  }

  /**
   * Broadcast local state: our OWN account records, then engine blocks — every
   * held block when `full` (a new peer, or an explicit re-broadcast), otherwise
   * only blocks not yet broadcast. Key blobs are never gossiped (saveKeyBlob
   * POSTs them).
   */
  async publishLocalData(full = true): Promise<void> {
    for (const [pub, acc] of this.ledger.accounts) {
      const keys = this.localKeys.get(pub);
      // FOREIGN account: publish NOTHING (G1). Only the owner republishes; echoing
      // a frozen copy could also revert the owner's key/PIN rotations.
      if (!keys) continue;
      // NO balance/nonce — balance is chain state, never directory state (ownAccountRecord).
      this.net.saveAccount(signAccountData(ownAccountRecord(acc), keys));
    }

    // Each on its shard topic. Receivers dedup on hash; a full pass is bounded
    // by what this node holds (own + followed).
    publishBlocks(this.ledger.allBlocks.values(), this.publishedBlocks, full, (b) => {
      if (this.ledger.inStartedPrefix(b)) return;
      this.net.publishEngineBlock(b);
      // Sent, it counts as seen; but one kept alone is still missing from its chain, and must be taken when that is pulled.
      if (!this.ledger.onHeldChain(b)) this.net.forgetEngineBlock(b.hash);
    });
  }

  async stop(): Promise<void> {
    this.stopValidating();
    if (this.resyncInterval) { clearInterval(this.resyncInterval); this.resyncInterval = null; }
    if (this.publishInterval) { clearInterval(this.publishInterval); this.publishInterval = null; }
    if (this.relayLivenessInterval) { clearInterval(this.relayLivenessInterval); this.relayLivenessInterval = null; }
    if (this.pendingInboundTimer) { clearInterval(this.pendingInboundTimer); this.pendingInboundTimer = null; }
    if (this.providerDiscoveryTimer) { clearTimeout(this.providerDiscoveryTimer); this.providerDiscoveryTimer = null; }
    if (this.resyncDebounce) { clearTimeout(this.resyncDebounce); this.resyncDebounce = null; }
    for (const t of this.lifecycleTimers) clearTimeout(t);
    this.lifecycleTimers.clear();
    this.lifecycleEpoch++;
    this.publishScheduler.cancel();
    this.storage.stop();
    await this.store.stop();
    await this.net.stop();
    this.net.removeAllListeners();
    this.ledger.removeAllListeners();
    this.eventsWired = false;
    this.preReplayBlocks = null;
    this.deferredEngineBlocks.clear();
    this.processedInbox.clear();
    this.interest.clear();
    this.claims.stopped();
    this.watchedInboxes.clear();
    this.status = 'stopped';
    this.startTime = null;
    this.emit('node:stopped');
  }

  startValidating(): void {
    if (this.status === 'stopped') return;
    this.status = 'validating';
    this.emit('validating:started');
  }

  stopValidating(): void {
    if (this.status === 'validating') { this.status = 'running'; this.emit('validating:stopped'); }
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Before this device sends `amount` from `pub`: write the chain's checkpoint
   * first if one is due (node/checkpoints.ts), so the recipient's light claim
   * is short and covered (D19). Best effort — never blocks the send.
   */
  async checkpointBeforeSend(pub: string, keys: SignerKeys, amount: number | bigint): Promise<void> {
    const milli = milliUnits(amount);
    if (milli === undefined) return;   // the send itself refuses it
    try {
      const written = await gated(this.ownWriteGate, pub, async () => {
        const r = await checkpointBeforeSend(this.ledger, this.relayResolveBases(), pub, keys, milli, undefined, undefined, undefined, () => this.storage.readyPay(pub));
        return { r, sub: r.block ? await this.submitBlock(r.block) : undefined };
      });
      if (!written) { console.log(`[Checkpoint] not checked: ${WAIT_FOR_RELAYS}`); return; }
      const { r, sub } = written;
      if (r.block && sub) {
        console.log(`[Checkpoint] wrote #${r.block.index} (${r.reason})${sub.success ? '' : ` — submit failed: ${sub.error}`}`);
      } else if (r.error) {
        console.log(`[Checkpoint] due (${r.reason}) but not written: ${r.error}`);
      }
    } catch (e) { console.warn('[Checkpoint] skipped:', e); }
  }

  /** Lock the fee for what `pub` stores, if a checkpoint for it is due (engine/core/storage-lock.ts). Resolves to why it must wait. */
  private async lockStorageFee(pub: string, mine: boolean): Promise<string | undefined> {
    const keys = this.localKeys.get(pub);
    if (!keys) return undefined;
    const written = await gated(this.ownWriteGate, pub, async () => {
      const r = await checkpointForStorage(this.ledger, this.relayResolveBases(), pub, engineKeysFromAppPrivate(keys.priv), undefined, undefined, mine, () => this.storage.readyPay(pub));
      return { r, sub: r.block ? await this.submitBlock(r.block) : undefined };
    });
    if (!written) return WAIT_FOR_RELAYS;
    if (written.r.block && written.sub?.success) console.log(`[Checkpoint] wrote #${written.r.block.index} (${written.r.reason})`);
    return written.r.error ?? (written.sub && !written.sub.success ? written.sub.error ?? 'not accepted' : undefined);
  }

  /**
   * D21: recall our own unclaimed send past its horizon — referees cosign,
   * the recall block is written and published. Explicit, user-initiated: one
   * writer per chain.
   */
  async recallSend(pub: string, sendHash: string, keys: SignerKeys): Promise<RecallAttempt> {
    const send = this.ledger.getAccountChain(pub).find(b => b.hash === sendHash);
    if (!send || send.type !== 'send') return { error: 'not a send of this account' };
    if (!await this.catchUpOwnChain(pub)) return { error: WAIT_FOR_RELAYS };
    return await gated(this.ownWriteGate, pub, async (): Promise<RecallAttempt> => {
      const r = await recallSend(this.ledger, this.relayResolveBases(), pub, send, keys);
      if (!r.block) return r;
      const sub = await this.submitBlock(r.block);
      return sub.success ? r : { error: sub.error ?? 'submit failed' };
    }) ?? { error: WAIT_FOR_RELAYS };
  }

  /**
   * Before this device sends NFT `tokenId` on: the checkpoint a light claim
   * needs, if the token arrived since the last one (D24). Returns why the
   * transfer must wait, if it must. Retried past the cosigner's replay interval
   * (relay/checkpoints.ts → REBUILD_MIN_MS): our receive may be seconds old.
   */
  async checkpointBeforeNftSend(pub: string, keys: SignerKeys, tokenId: string): Promise<string | undefined> {
    for (let attempt = 0; ; attempt++) {
      const written = await gated(this.ownWriteGate, pub, async () => {
        const r = await checkpointBeforeSend(this.ledger, this.relayResolveBases(), pub, keys, 0n, Date.now(), undefined, tokenId);
        return { r, sub: r.block ? await this.submitBlock(r.block) : undefined };
      });
      if (!written) return WAIT_FOR_RELAYS;
      const { r, sub } = written;
      if (r.block && sub) {
        console.log(`[Checkpoint] wrote #${r.block.index} (${r.reason})${sub.success ? '' : ` — submit failed: ${sub.error}`}`);
        return sub.success ? undefined : sub.error ?? 'checkpoint not accepted';
      }
      if (!r.error || r.reason !== 'custody') return undefined;
      if (attempt >= 2) return `This NFT cannot be sent on yet: ${r.error}`;
      await new Promise(done => setTimeout(done, 5_500));
    }
  }

  /**
   * Revoke our sub-account `sub` (D25): the referees sign the cut, the
   * `sub-revoke` is written and published. A referee that vouched for blocks we
   * lack makes us catch up on the device's chain first; one that lacks blocks
   * we hold (a device added seconds ago, whose first publish found no
   * subscriber on its shard) is sent them.
   */
  async revokeSub(main: string, sub: string, keys: SignerKeys): Promise<RevokeAttempt> {
    for (let attempt = 0; ; attempt++) {
      const written = await gated(this.ownWriteGate, main, async () => {
        const r = await revokeSub(this.ledger, this.relayResolveBases(), main, sub, keys);
        return { r, done: r.block ? await this.submitBlock(r.block) : undefined };
      });
      if (!written) return { error: WAIT_FOR_RELAYS };
      const { r, done } = written;
      if (r.block && done) return done.success ? r : { error: done.error ?? 'submit failed' };
      if ((r.floor === undefined && !r.missing) || attempt >= 2) return r;
      if (r.missing) for (const b of this.ledger.getAccountChain(sub)) this.net.publishEngineBlock(b);
      if (r.floor !== undefined) this.engineResyncAccount(sub);
      await new Promise(done => setTimeout(done, 3_000));
    }
  }

  async submitBlock(eb: EngineBlock): Promise<{ success: boolean; error?: string }> {
    const result = this.ledger.addBlock(eb);
    if (result.success) {
      // Best-effort: a publish failure never breaks the local commit.
      try { this.net.publishEngineBlock(eb); } catch { /* best-effort */ }
      if (eb.index === 0 && this.localKeys.has(eb.accountId)) for (const ms of [5_000, 20_000]) this.later(() => { void this.claims.checkPendingInbound(eb.accountId); }, ms);   // did it arrive?
      // Wake the recipient's inbox — it does not follow the sender's shard.
      // NFTs too: without it a transferred NFT appeared only after a refresh.
      if ((eb.type === 'send' || eb.type === 'nft-send') && eb.recipient) {
        try { await this.sendEngineInboxSignal(eb); } catch { /* best-effort */ }
        void this.claims.autoReceiveEngine(eb);   // to another account on this device: a node hears none of its own gossip
      }
    }
    return result;
  }

  /**
   * One block of an account of ours, asked for by its owner: caught up first, then `before` (the checkpoint that may have
   * to precede it; what it returns stops the write), then made, joined and sent. On a server it waits for the block before
   * it to reach the relays.
   */
  async writeOwn(pub: string, make: () => Promise<{ block?: EngineBlock; error?: string }>, before?: () => Promise<string | void>): Promise<{ block?: EngineBlock; error?: string }> {
    if (!await this.catchUpOwnChain(pub)) return { error: WAIT_FOR_RELAYS };
    const wait = await before?.();
    if (wait) return { error: wait };
    for (let attempt = 0; ; attempt++) {
      const written = await this.tryWrite(pub, make);
      if (written) return written;
      if (attempt >= OWN_WRITE_TRIES) return { error: WAIT_FOR_RELAYS };
      await new Promise(done => setTimeout(done, OWN_WRITE_WAIT_MS));
    }
  }

  /** Undefined: a server's block before it is not on its relays yet. */
  private tryWrite(pub: string, make: () => Promise<{ block?: EngineBlock; error?: string }>): Promise<{ block?: EngineBlock; error?: string } | undefined> {
    return gated(this.ownWriteGate, pub, async () => {
      const made = await make();
      if (!made.block) return made;
      const sub = await this.submitBlock(made.block);
      return sub.success ? made : { error: sub.error ?? 'not accepted' };
    });
  }

  /**
   * A relay that holds more of our chain than we do: another device wrote on it, and a block of ours on the older head
   * would freeze the account for good. It gets a few seconds to show those blocks; one that only states them, and shows
   * nothing, must not be able to stop a person's payment. A server, which nobody watches, does not write then (false).
   */
  private async catchUpOwnChain(pub: string): Promise<boolean> {
    for (let attempt = 0; attempt < OWN_WRITE_TRIES; attempt++) {
      if (await this.claims.ownChainIsCurrent(pub)) return true;
      await new Promise(done => setTimeout(done, OWN_WRITE_WAIT_MS));
    }
    return !this.ownWriteGate;
  }

  /** Publish an engine-signed inbox signal to a send's recipient. */
  private async sendEngineInboxSignal(block: EngineBlock): Promise<void> {
    const appKeys = this.localKeys.get(block.accountId);
    if (!appKeys || !block.recipient) return;
    const amount = Number(block.amount ?? 0);
    const payload = inboxSignalPayload(block.hash, block.accountId, block.recipient, amount);
    const signature = engineSign(payload, engineKeysFromAppPrivate(appKeys.priv).priv);
    this.net.publishInboxSignal(block.recipient, block.accountId, block.hash, amount, signature);
  }

  /**
   * Learn about providers outside our own shards from the archives, verified
   * (ARCHITECTURE.md §8.4). Best-effort: failure means a smaller selection pool.
   */
  async refreshStorageProviders(limit = 20): Promise<number> {
    try {
      const bases = this.relayResolveBases();
      const blocks = await fetchProviders(
        bases, this.ledger.network, limit, undefined, undefined,
        (base, ok) => this.reportRelayBase(base, ok),
      );
      // A held chain hides what discovery says of its account, and its shard is no longer heard: one that was left behind is pulled.
      const behind = new Set(blocks.filter(b => b.index > (this.ledger.getAccountHead(b.accountId)?.index ?? Infinity) && verifyBlock(b)).map(b => b.accountId));
      for (const pub of behind) this.engineResyncAccount(pub);
      const records = foldProviderBlocks(blocks);
      this.ledger.setDiscoveredProviders(records);
      this.storage.applyKnownPresence();
      // Then where they are: beacons are asked of the relays (D8), so a fresh
      // device can address the providers it just discovered.
      // And who: a provider counts as a copy only once its human is shown (D33.2).
      await Promise.all([this.storage.refreshPresence(), this.storage.showHumans()]);
      this.emit('storage:providers-updated');
      return records.length;
    } catch {
      return 0;   // offline or no archive reachable — keep whatever we had
    }
  }

  /**
   * Look up file records from the archives and verify them locally (a node holds
   * only its own; ARCHITECTURE.md §8.5). `archiveTotals` stays per-archive —
   * summing overlapping archives would invent a network total.
   */
  async lookupFiles(query: { cid?: string; owner?: string; limit?: number } = {}):
    Promise<{ records: FileRecord[]; archiveTotals: number[] }> {
    try {
      const { records, archiveTotals } = await fetchFileRecords(
        this.relayResolveBases(), this.ledger.network, query, undefined, undefined,
        (base, ok) => this.reportRelayBase(base, ok),
      );
      // Engine-signed by `announceFile` — the app verifier rejects every one.
      const verified = await foldFileRecords(records, (payload, pub, signature) =>
        verifyStorageMsg(signature, payload, pub));
      return { records: [...verified.values()], archiveTotals };
    } catch {
      return { records: [], archiveTotals: [] };   // offline or no archive reachable
    }
  }

  /**
   * Before reading a CID this node did not publish: ask the archives who
   * uploaded it and which holders each uploader signed for (D32 (a)), and the
   * relays where all of those and the known providers are, so the read has
   * somewhere to go (DECISIONS.md D8). From the raw rows, not `lookupFiles`,
   * which keeps one uploader per CID. Best-effort.
   *
   * Each relay's answer is used as it arrives, or one slow relay would withhold
   * every other's lists: resolves LISTS_GRACE_MS after the first listed holder's
   * address, later answers joining in the background; without one, when all are in.
   */
  async learnSourcesFor(cid: string): Promise<void> {
    const network = this.ledger.network;
    const known = new Map<string, boolean>();
    const verify = (payload: string, pub: string, signature: string) => {
      const k = `${pub}|${signature}|${payload}`;
      let ok = known.get(k);
      if (ok === undefined) known.set(k, ok = verifyStorageMsg(signature, payload, pub));
      return ok;
    };
    const records: FileRecord[] = [], lists: unknown[] = [];
    let answers = 0, learning = 0, learned = '';
    let found = () => {};
    const firstFound = new Promise<void>(r => { found = r; });
    const all = Promise.allSettled(this.relayResolveBases().map(async (asked) => {
      const a = await fetchFileRecords([asked], network, { cid, limit: SOURCE_ROWS, holders: true }, undefined, undefined,
        (base, ok) => this.reportRelayBase(base, ok));
      records.push(...a.records.slice(0, SOURCE_ROWS + MAX_LISTS_PER_ANSWER));
      lists.push(...a.lists);
      const answer = ++answers;
      const uploaders = [...(await liveUploaders(records, cid, verify)).keys()];
      const good = await verifiedHolderLists(lists, records, cid, network, verify);
      if (answer !== answers) return;                    // a later answer verifies these rows too
      const what = JSON.stringify([[...uploaders].sort(), good.map(l => l.signature).sort()]);
      if (what === learned) return;
      learned = what;
      const mine = ++learning;
      await this.storage.learnSources(cid, uploaders, good, found, () => mine === learning);
    }));
    await Promise.race([all, firstFound.then(() => new Promise(r => setTimeout(r, LISTS_GRACE_MS)))]);
  }

  /**
   * What every read of a CID that may be someone else's does first, from the UI
   * and the API alike: learn its sources, unless the file is here. Bounded by
   * LEARN_SOURCES_MS; never throws.
   */
  async prepareRead(cid: string, keys?: KeyPair): Promise<void> {
    if (await this.store.hasLocalBlock(cid).catch(() => false)) {
      // A manifest kept from an earlier look is not the file. No manifest: the block is all there is.
      const held = await this.store.checkAvailability(cid, keys).catch(() => undefined);
      if (!held?.meta || held.available) return;
    }
    await Promise.race([this.learnSourcesFor(cid).catch(() => {}), new Promise(r => setTimeout(r, LEARN_SOURCES_MS))]);
  }

  /**
   * This node's accounts' own file records, as their other devices announced
   * or withdrew them — asked of the archives, since no client subscribes to
   * the file topic (DECISIONS.md D8). Bounded per account by one page of
   * live records and one of tombstones (FILE_QUERY_LIMIT_MAX each), and
   * once the tombstones fill theirs, a few files by name (own-files.ts).
   */
  async syncOwnFiles(): Promise<number> {
    if (this.localKeys.size === 0) return 0;
    const report = (base: string, ok: boolean) => this.reportRelayBase(base, ok);
    const bases = this.relayResolveBases();
    const network = this.ledger.network;
    return this.storage.syncOwnFiles(async (owner) => {
      const [live, withdrawn] = await Promise.all([
        fetchFileRecords(bases, network, { owner, limit: FILE_QUERY_LIMIT_MAX }, undefined, undefined, report),
        fetchFileRecords(bases, network, { owner, withdrawn: true, limit: FILE_QUERY_LIMIT_MAX }, undefined, undefined, report),
      ]);
      return [...live.records, ...withdrawn.records] as unknown as Record<string, unknown>[];
    }, async (owner, cid) => (await fetchFileRecords(bases, network, { owner, cid, limit: 5 }, undefined, undefined, report)).records as unknown as Record<string, unknown>[]);
  }

  /** With nobody waiting for it. The discovery poll does it again. */
  private syncOwnFilesSoon(): void {
    this.syncOwnFiles().catch((e: unknown) => console.warn('[Node] Own file records not asked for:', e));
  }

  /**
   * What the relays say about one owner's file, or undefined unless EVERY known one answered, and as many as an account
   * needs attesters: "no withdrawal" from some says nothing about the others (storage/watch.ts). A dead one is retired
   * from the table after a few failures (`reportRelayBase`), the baked ones never.
   */
  private async relayWordOn(cid: string, owner: string): Promise<RelayWord | undefined> {
    const all = this.relayResolveBases(), named = all.filter(b => b !== ''), asked = named.length > 0 ? named : all;
    const network = this.ledger.network;
    const enough = Object.values(this.ledger.identityPolicy.require).reduce((n, r) => n + r.min, 0);
    const { records, lists, answered } = await fetchFileRecords(asked, network, { cid, owner, holders: true, limit: 5 }, undefined, undefined,
      (base, ok) => this.reportRelayBase(base, ok));
    if (answered < asked.length || answered < enough) return undefined;
    const verify = (payload: string, pub: string, signature: string) => verifyStorageMsg(signature, payload, pub);
    const newest = await newestVerifiedFor(records, cid, owner, verify);
    const list = (await verifiedHolderLists(lists, records, cid, network, verify)).find(l => l.owner === owner);
    return { ...(newest?.removed ? { withdrawnAt: ranksAt(newest) } : {}), ...(list ? { list } : {}) };
  }

  /**
   * Drop content whose owner has withdrawn it. A delete is one fire-and-forget
   * gossip message (SCREENING.md §7), so a holder that missed it would keep the
   * bytes forever; instead archives keep signed tombstones (`tombstoneRetainMs()`)
   * and holders converge. Cost is bounded by recent deletions, not CIDs held.
   * ⚠ Every tombstone is verified and must come from the CID's provable owner,
   * and deletes only what that owner's gossip delete could — this drives
   * destruction on a holder.
   */
  async sweepWithdrawnContent(): Promise<number> {
    const report = (base: string, ok: boolean) => this.reportRelayBase(base, ok);
    const dropped = await sweepWithdrawn({
      isStarted: () => this.store.isStarted(),
      listCached: () => this.store.listCached(),
      ownersOf: async (cid) => (await this.storage.provableOwnersOf(cid)).map(r => r.owner),
      withdraw: async (cid, owner, ts) => {
        const r = await this.storage.applyArchiveWithdrawal(cid, owner, ts);
        return r.deleted.includes(cid) ? 'deleted' : r.released.includes(cid) ? 'released' : undefined;
      },
      lastFullCheck: () => {
        try { return Number(kv().get(WITHDRAWAL_FULL_CHECK_KEY) || 0); } catch { return 0; }
      },
      recordFullCheck: (at) => {
        try { kv().set(WITHDRAWAL_FULL_CHECK_KEY, String(at)); } catch { /* best effort */ }
      },
      now: () => Date.now(),
      // fetchFileRecords never throws; requireAnswer throws when no archive
      // answered, so an offline sweep neither records a full check complete
      // nor mistakes silence for "no withdrawals".
      fetchForCid: (cid) => requireAnswer(fetchFileRecords(
        this.relayResolveBases(), this.ledger.network, { cid, limit: PER_CID_RECORD_LIMIT },
        undefined, undefined, report,
      )),
      fetchRecent: () => requireAnswer(fetchFileRecords(
        this.relayResolveBases(), this.ledger.network, { withdrawn: true, limit: RECENT_WITHDRAWALS_LIMIT },
        undefined, undefined, report,
      )),
      verify: (payload, pub, signature) => verifyStorageMsg(signature, payload, pub),
      // The same event a gossip delete raises (delete-replace.ts): an owner's withdrawal completed here.
      onDropped: (cid, owner) => this.emit('storage:deleted', { ownerPub: owner, cids: [cid] }),
    });
    if (dropped > 0) {
      console.log(`[Node] Dropped ${dropped} withdrawn CID(s) the owner deleted while we were not listening`);
      this.storage.broadcastStorageStatsForLocalProviders().catch(() => {});
      this.emit('storage:providers-updated');
    }
    return dropped;
  }

  /**
   * Re-arm the provider poll at a population-scaled, jittered cadence
   * (discoveryPollMs). Population is estimated from the providers we know of.
   */
  private scheduleProviderDiscovery(): void {
    if (this.providerDiscoveryTimer) clearTimeout(this.providerDiscoveryTimer);
    const population = this.ledger.getStorageProviders().length;
    const epoch = this.lifecycleEpoch;
    this.providerDiscoveryTimer = setTimeout(() => {
      this.providerDiscoveryTimer = null;
      void this.refreshStorageProviders()
        // Piggybacked on this poll rather than adding another cadence.
        .then(() => this.sweepWithdrawnContent())
        .then(() => this.syncOwnFiles())
        .then(() => this.growOffer())
        .catch(() => 0)
        // Not after a stop() (even one followed by a start(), which armed its own poll).
        .finally(() => { if (this.net.running && epoch === this.lifecycleEpoch) this.scheduleProviderDiscovery(); });
    }, discoveryPollMs(population));
  }

  /** Discover, retrying while nothing is found — the first attempt races relay setup. */
  private async discoverProvidersWithRetry(attempt = 0): Promise<void> {
    const epoch = this.lifecycleEpoch;
    const found = await this.refreshStorageProviders();
    if (epoch !== this.lifecycleEpoch) return;   // stopped meanwhile: a restart runs its own chain
    const delay = discoveryRetryDelay(found, attempt);
    if (delay === undefined) return;
    this.later(() => { void this.discoverProvidersWithRetry(attempt + 1); }, delay);
  }

  /** Register as a storage provider. capacityGB = 0 deregisters. */
  async registerStorage(pub: string, capacityGB: number, keys: KeyPair): Promise<{ success: boolean; error?: string }> {
    // An offer made anew is not leaving, whatever this device said of an earlier one; one that is only resized still is.
    const anew = !(this.ledger.storageProviders.get(pub)?.capacityGB) || this.storage.registeredOnAnotherDevice(pub);
    const r = await this.writeOffer(pub, keys, () => this.ledger.createStorageRegister(pub, capacityGB, engineKeysFromAppPrivate(keys.priv), getDeviceId()));
    if (r.success && anew) this.storage.leaveAs(pub, false);
    return r;
  }

  /** An offer that is nearly full, and may grow by itself, does (storage/offer-growth.ts). */
  private async growOffer(): Promise<void> {
    const next = await this.storage.outgrown(), keys = next && this.localKeys.get(next.pub);
    if (!keys) return;
    const r = await this.registerStorage(next.pub, next.capacityGB, keys);
    console.log(`[Node] The offer of space is nearly full: ${r.success ? `now ${next.capacityGB} GB` : `it could not grow (${r.error})`}`);
    if (r.success) this.emit('storage:providers-updated');
  }

  /** A server's program asks again by itself (storage-node/headless-node.ts), so there it is one try and no request of its own. */
  private async writeOffer(pub: string, keys: KeyPair, make: () => Promise<{ block?: EngineBlock; error?: string }>): Promise<{ success: boolean; error?: string }> {
    const { block, error } = await (this.ownWriteGate ? this.tryWrite(pub, make) : this.writeOwn(pub, make)) ?? { error: WAIT_FOR_RELAYS };
    if (!block) return { success: false, error };
    setTimeout(() => this.storage.broadcastStorageStats(pub, keys).catch(() => {}), 2_000);
    return { success: true };
  }

  /**
   * Re-publish local state so peers respond with theirs — for when provider stats
   * look stale because a register block predated our joining the mesh.
   */
  async broadcastLocalState(): Promise<void> {
    await this.publishLocalData(true);
  }

  /** Deregister from the storage ledger entirely. */
  async deregisterStorage(pub: string, keys: KeyPair): Promise<{ success: boolean; error?: string }> {
    return this.writeOffer(pub, keys, () => this.ledger.createStorageDeregister(pub, engineKeysFromAppPrivate(keys.priv)));
  }

  /** Distribute stored CIDs to network providers. Pass every CID that must be held together (e.g. metaCid + contentCid). */
  async distributeContent(cids: string | string[], uploaderPub: string, keys: KeyPair): Promise<{ providers: string[]; error?: string }> {
    const cidArr = Array.isArray(cids) ? cids : [cids];
    return this.storage.distributeContent(cidArr[0], uploaderPub, keys, cidArr.slice(1));
  }

  /**
   * Delete content locally, stop tracking it, and broadcast a signed delete
   * request to its holders (StorageManager.publishDelete). Done once it is written down and told: bytes the disk does not let go now go at the next sync.
   * Rejects if it cannot be written down: holders and relays are told and the bytes are gone all the same, and it is tried again
   * while the node runs. If it never succeeds, the file is listed again after a restart, until a relay's answer or a second deletion takes it off.
   * That is the browser. On a server the first write that fails ends the program (storage-node/data-dir.ts), here before any byte has gone.
   */
  async deleteContent(cids: string[], ownerPub: string, keys: KeyPair): Promise<void> {
    if (!cids[0]) return;
    const at = this.storage.deletionTime(cids[0]);
    cids = this.storage.publishDelete(cids, ownerPub, keys, at);
    // Told to the relays here, not by the caller: a holder that was off learns it nowhere else.
    const written = this.storage.removeFileAnnouncement(cids[0]!, ownerPub, keys, at).catch(() => {});   // asked about below
    // Before anything is waited for: a stop leaves no bytes that are on no list.
    const cleared = this.storage.stillToClear(cids[0]!, ownerPub, cids.slice(1));
    await written;
    let all = true;
    for (const cid of cids) {
      try { await this.store.deleteBlock(cid); } catch (e) { all = false; console.warn(`[Node] ${cid.slice(0, 16)}… is not gone from this disk, tried again at the next sync:`, e); }
    }
    if (all) cleared();
    await this.storage.writeWithdrawal(cids[0]!);   // a full disk has room for it only now
  }

  // ── Community relay registry ──────────────────────────────────────────────

  async announceRelay(addr: string, keys: KeyPair): Promise<void> {
    await this.net.publishRelayAnnouncement(addr, keys);
  }

  getKnownRelays() {
    return this.net.getKnownRelays();
  }

  connectedPeerIds(): string[] { return (this.net.libp2p?.getConnections?.() ?? []).map(c => c.remotePeer.toString()); }

  /** Off the list as if it had failed as often as evicts one. */
  async forgetRelay(addr: string): Promise<void> { for (let i = 0; i < RELAY_FAIL_EVICT; i++) await this.net.markRelayFailed(addr); }

  // ── G1: on-demand account resolution ──────────────────────────────────────

  /** A query's per-base outcome → the relay registry (RelayBases.report). */
  private reportRelayBase(base: string, ok: boolean): void { this.relays.report(base, ok); }

  /** Relay HTTP bases for archive queries: known relays + baked bootstraps + '' (same-origin). */
  private relayResolveBases(): string[] { return this.relays.bases(); }

  /**
   * Resolve a username or accountId to its pub, fetching and verifying the
   * record from the archives when needed; registers + caches it so the send
   * path's synchronous resolveToPublicKey() works afterwards. Falls back to the
   * local cache (possibly null) when no relay produces a verifiable record.
   */
  async resolveAccount(identifier: string): Promise<string | null> {
    return resolveAccountWith(identifier, {
      resolveLocal: (id) => this.ledger.resolveToPublicKey(id),
      isOwnAccount: (pub) => this.localKeys.has(pub),
      query: (q) => resolveAccountDetailed(this.relayResolveBases(), q, this.ledger.network),
      adopt: async (account, rec) => {
        const mine = this.ledger.getAccountByUsername(account.username);
        if (mine && mine.pub !== account.pub && this.localKeys.has(mine.pub)) { account.username = ''; rec = null; }   // no relay gives our own name away
        this.ledger.registerAccount(account, true);
        // Cache locally — NO gossip re-publish: we are not the owner. Without a name that holds it is not kept: the next start would believe it.
        if (rec) await this.net.cacheAccount(rec as unknown as Record<string, unknown>);
        this.emit('account:synced', rec ?? { pub: account.pub });
      },
    });
  }

  /** Whether a relay can look this account up, whatever this device knows of it. */
  async relaysKnow(pub: string): Promise<boolean> { return !!(await resolveAccountDetailed(this.relayResolveBases(), { pub }, this.ledger.network)).record; }

  /** When each account last asked; one entry for each account asked for here. */
  private readonly takenAskedAt = new Map<string, number>();
  /** A sender holds nothing of its recipients' chains, so it asks which of its payments were taken: once a minute at most, the newest 1,000 that still wait. */
  async lookForTaken(pub: string, now = Date.now()): Promise<void> {
    const waiting = this.ledger.ownUnclaimedSends(pub).slice(-1_000);
    if (waiting.length === 0 || now - (this.takenAskedAt.get(pub) ?? -Infinity) < 60_000) return;
    this.takenAskedAt.set(pub, now);
    for (let i = 0; i < waiting.length; i += SENDS_NAMED_MAX) {
      for (const hash of await fetchTakenSends(this.relayResolveBases(), waiting.slice(i, i + SENDS_NAMED_MAX), this.ledger.network)) this.ledger.shownTaken.add(hash);
    }
  }

  /** Explorer: fetch one verified block by hash from the archives. Display-only — never applied to the ledger. */
  async fetchNetworkBlock(hash: string): Promise<EngineBlock | null> {
    try {
      return await fetchBlockByHash(this.relayResolveBases(), hash, this.ledger.network);
    } catch { return null; }
  }

  private async checkRelayLiveness(): Promise<void> {
    if (this.status === 'stopped') return;
    await checkRelayLivenessWith({
      relays: () => this.net.getKnownRelays(),
      connectedPeerIds: () => this.connectedPeerIds(),
      dial: async (addr) => { await this.net.libp2p.dial(multiaddr(addr) as unknown as DialTarget); },
      upsert: (addr, announcerPub) => this.net.upsertKnownRelay(addr, announcerPub),
      markFailed: (addr) => this.net.markRelayFailed(addr),
    });
  }

  getStats(): NodeStats {
    const netStats = this.net.getStats();
    return {
      status: this.status, uptime: this.startTime ? Date.now() - this.startTime : 0,
      network: this.ledger.network, peerId: netStats.peerId,
      peerCount: netStats.peerCount,
    };
  }

}
