import { NetworkType } from '../core/dag-ledger';
import { EngineLedger, CHALLENGE_WINDOW_MS, REQUIRED_ATTESTERS, type LedgerAccount } from '../ledger/engine-ledger';
import { Libp2pNetwork, bakedBootstrapAddrs, type DialTarget } from './libp2p-network';
import { resolveAccountFromRelays, relayHttpBase, looksLikeAccountPub, fetchPendingSends, fetchBlockByHash, fetchHeadProof, fetchMintProof, fetchProviders, fetchFileRecords } from './account-resolver';
import { foldProviderBlocks } from '../engine/content/provider-discovery';
import { pollIntervalMs } from '../engine/content/custody';
import { signStorageMsg, verifyStorageMsg } from './storage-signing';
import { foldFileRecords, verifiedWithdrawals, type FileRecord } from '../engine/content/file-index';
import { allDevRelayBases } from './dev-relay-proxy';
import { SmokeStore, GossipSubAdapter, setTurnCredentialBases } from './smoke-store';
import { StorageManager } from './storage-manager';
import { AccountBlock } from '../core/dag-block';
import type { Account } from '../core/account';
import { VoteManager, Vote } from '../core/vote';
import { KeyPair, signData, verifySignature } from '../core/crypto';
import { EventEmitter } from '../core/events';
import { multiaddr } from '@multiformats/multiaddr';
import { createSnapshot, parseSnapshot, SNAPSHOT_TRIGGER_BYTES } from '../core/snapshot';
import { type Block as EngineBlock } from '../engine/core/block';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { sign as engineSign, verify as engineVerify } from '../engine/core/keys';
import { castCommitteeVote, type CommitteeVote } from '../engine/consensus/finality';

/**
 * A stable per-device ID in localStorage (survives reloads, unlike the peerId).
 * ⚠ A HINT only — self-asserted, so it may merge failure domains, never split them.
 */
export function getDeviceId(): string {
  try {
    let id = localStorage.getItem('neuronchain_device_id');
    if (!id) { id = crypto.randomUUID(); localStorage.setItem('neuronchain_device_id', id); }
    return id;
  } catch { return ''; }
}

const COUNTRY_CODE_KEY = 'neuronchain_country_code';
const COUNTRY_CODE_TS_KEY = 'neuronchain_country_code_ts';
const COUNTRY_CODE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // re-check weekly
/**
 * Base interval for re-asking the archives which storage providers exist —
 * not the 4 h storage tick, so a newly registered provider is seen promptly.
 * Cheap: the answer is capped at 50 records. Scaled by `pollIntervalMs`.
 */
const PROVIDER_DISCOVERY_BASE_MS = 10 * 60 * 1000;

/** Early retry delays while the relay connections are still coming up. */
const PROVIDER_DISCOVERY_RETRIES_MS = [15_000, 30_000, 60_000];

let _countryCode: string | null | undefined = undefined; // undefined = not yet resolved

/**
 * ISO 3166-1 alpha-2 country code for this device, via ipapi.co (only the code
 * is kept), cached 7 days. Undefined on failure.
 */
export async function getCountryCode(): Promise<string | undefined> {
  if (_countryCode !== undefined) return _countryCode ?? undefined;
  try {
    const ts = parseInt(localStorage.getItem(COUNTRY_CODE_TS_KEY) ?? '0', 10);
    if (Date.now() - ts < COUNTRY_CODE_TTL_MS) {
      const cached = localStorage.getItem(COUNTRY_CODE_KEY);
      if (cached) { _countryCode = cached; return cached; }
    }
  } catch { /* ignore */ }
  try {
    const res = await fetch('https://ipapi.co/country/', { signal: AbortSignal.timeout(5_000) });
    if (res.ok) {
      const code = (await res.text()).trim().slice(0, 2).toUpperCase();
      if (/^[A-Z]{2}$/.test(code)) {
        _countryCode = code;
        try {
          localStorage.setItem(COUNTRY_CODE_KEY, code);
          localStorage.setItem(COUNTRY_CODE_TS_KEY, String(Date.now()));
        } catch { /* ignore */ }
        return code;
      }
    }
  } catch { /* network error or timeout — proceed without country */ }
  _countryCode = null;
  return undefined;
}

export interface NodeStats {
  status: 'stopped' | 'running' | 'validating';
  uptime: number;
  network: NetworkType;
  peerId: string;
  peerCount: number;
  synapses: number;
}

export class NeuronNode extends EventEmitter {
  ledger: EngineLedger;
  net: Libp2pNetwork;
  /** Smoke content store (IndexedDB/OPFS + HTTP-over-WebRTC). */
  store: SmokeStore;
  storage: StorageManager;

  private status: 'stopped' | 'running' | 'validating' = 'stopped';
  private startTime: number | null = null;
  private voteProcessInterval: ReturnType<typeof setInterval> | null = null;
  private resyncInterval: ReturnType<typeof setInterval> | null = null;
  private publishInterval: ReturnType<typeof setInterval> | null = null;
  private resyncDebounce: ReturnType<typeof setTimeout> | null = null;
  private publishDebounce: ReturnType<typeof setTimeout> | null = null;
  private pendingInboundTimer: ReturnType<typeof setInterval> | null = null;
  private providerDiscoveryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Blocks waiting for their parent, keyed by previousHash; evicted after PENDING_BLOCK_TTL_MS. */
  private pendingBlocks: Map<string, { blocks: AccountBlock[]; addedAt: number }> = new Map();
  /** Engine blocks waiting for their parent (same TTL). */
  private pendingEngineBlocks: Map<string, { blocks: EngineBlock[]; addedAt: number }> = new Map();
  private static readonly PENDING_BLOCK_TTL_MS = 5 * 60 * 1000;
  /** Accounts dirtied since the last resync — an empty set skips the pass. */
  private dirtyAccounts: Set<string> = new Set();
  /** Time of the last publishLocalData call (currently written, never read). */
  private lastPublishedAt = 0;
  /** IDB version watermarks at the last resync, so resync reads only newer writes. */
  private lastSyncedAccountVersion = 0;
  private lastSyncedBlockVersion = 0;
  private lastSyncedEngineBlockVersion = 0;

  localKeys: Map<string, KeyPair> = new Map();
  private processedInbox: Set<string> = new Set();
  private lastSnapshotBytes = 0;
  private snapshotPending = false;
  private watchedInboxes: Set<string> = new Set();
  private static readonly MAX_INBOX = 10_000;
  private dialingPeers: Set<string> = new Set();
  private relayLivenessInterval: ReturnType<typeof setInterval> | null = null;

  constructor(network: NetworkType = 'testnet') {
    super();
    this.ledger = new EngineLedger(network, undefined, { min: REQUIRED_ATTESTERS, requiredTypes: ['personhood'] });
    this.net = new Libp2pNetwork(network);
    this.store = new SmokeStore();
    this.storage = new StorageManager(this.ledger, this.net, this.store, this.localKeys);
    // Only the archives can CONFIRM a file announcement landed; StorageManager
    // owns no relay bases, so the query is injected.
    this.storage.setArchiveProbe(async (cid: string) => {
      const { records } = await this.lookupFiles({ cid, limit: 1 });
      const hit = records.find((r) => r.cid === cid);
      return { present: !!hit, removed: !!(hit as { removed?: boolean } | undefined)?.removed };
    });
  }

  private eventsWired = false;

  private wireEvents(): void {
    if (this.eventsWired) return;
    this.eventsWired = true;

    this.net.on('account:synced', async (data: unknown) => {
      const acc = data as Record<string, unknown>;
      const pub = String(acc.pub);
      if (acc._sig) {
        const valid = await NeuronNode.verifyAccountData(acc);
        if (!valid) { console.warn(`[Node] Rejected account ${pub.slice(0, 12)}... - invalid signature`); return; }
      }
      // Always register (merge or create) — returning early for known accounts
      // once caused one-way sync.
      this.ledger.registerAccount({
        username: String(acc.username), pub,
        balance: Number(acc.balance || 0), nonce: Number(acc.nonce || 0),
        createdAt: Number(acc.createdAt || 0), faceMapHash: String(acc.faceMapHash || ''),
        linkedAnchor: acc.linkedAnchor ? String(acc.linkedAnchor) : undefined,
        pqPub: acc.pqPub ? String(acc.pqPub) : undefined,
        pqKemPub: acc.pqKemPub ? String(acc.pqKemPub) : undefined,
        pinSalt: acc.pinSalt ? String(acc.pinSalt) : undefined,
        pinVerifier: acc.pinVerifier ? String(acc.pinVerifier) : undefined,
      });
      this.emit('account:synced', acc);
      // A peer has data — reply with ours so the handshake completes both ways.
      if (this.publishDebounce) clearTimeout(this.publishDebounce);
      this.publishDebounce = setTimeout(() => {
        this.publishDebounce = null;
        this.publishLocalData();
      }, 500);
    });

    this.net.on('block:received', async (block: unknown) => {
      await this.handleIncomingBlock(block as AccountBlock);
    });

    this.net.on('engineblock:received', async (block: unknown) => {
      await this.handleIncomingEngineBlock(block as EngineBlock);
    });

    // A locally-detected double-spend → gossip the evidence on the equivocator's
    // shard so its holders and followers freeze it.
    this.ledger.on('account:equivocated', (ev: unknown) => {
      const e = ev as { accountId: string; a: EngineBlock; b: EngineBlock };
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

    this.net.on('vote:received', async (vote: unknown) => {
      const v = vote as Vote;
      const valid = await VoteManager.verifyVote(v);
      if (!valid) { console.warn(`[Node] Rejected vote from ${v.voterPub?.slice(0, 12)}... - invalid signature`); return; }
      this.ledger.castVote(v);
      this.emit('vote:received', v);
    });

    this.ledger.on('block:added',      (b: unknown) => this.emit('block:added', b));
    this.ledger.on('block:confirmed',  (b: unknown) => this.emit('block:confirmed', b));
    this.ledger.on('block:conflict',   (b: unknown) => this.emit('block:conflict', b));
    this.ledger.on('block:rejected',   (b: unknown) => this.emit('block:rejected', b));
    this.ledger.on('contract:deployed',(d: unknown) => this.emit('contract:deployed', d));
    this.ledger.on('contract:executed',(d: unknown) => this.emit('contract:executed', d));
    this.ledger.on('contract:error',   (d: unknown) => this.emit('contract:error', d));

    // Persist contract state to IDB whenever it changes.
    this.ledger.on('contract:state-changed', async (d: unknown) => {
      const { contractId, state } = d as { contractId: string; state: Record<string, unknown> };
      const contract = this.ledger.contracts.get(contractId);
      if (contract) {
        await this.net.saveContract(contractId, { owner: contract.owner, code: contract.code, name: contract.name, deployedAt: contract.deployedAt, state });
      }
    });

    this.net.on('peer:addrs', async (data: unknown) => {
      const { peerId, addrs, smokeAddr } = data as { peerId: string; addrs: string[]; smokeAddr?: string };
      await this.dialPeer(peerId, addrs);
      // Smoke address → bounded fetch-fallback set.
      if (smokeAddr) this.store.addPeerFallback(smokeAddr);
    });

    this.net.on('peer:connected', (id: unknown) => {
      this.emit('peer:connected', id);
      // Re-broadcast local data for the new peer — debounced, and delayed 2 s
      // so the GossipSub mesh forms first.
      if (this.publishDebounce) clearTimeout(this.publishDebounce);
      this.publishDebounce = setTimeout(() => {
        this.publishDebounce = null;
        this.publishLocalData();
      }, 2000);
    });
    this.net.on('peer:disconnected', (id: unknown) => this.emit('peer:disconnected', id));

    // Apply a gossiped snapshot only when the ledger is empty (bootstrap).
    this.net.on('snapshot:announced', async (info: unknown) => {
      const { cid } = info as { cid: string; sizeBytes: number; epochBlock: string };
      if (this.ledger.allBlocks.size > 0) return;
      try {
        const data = await this.store.retrieve(cid, 60_000);
        if (data) await this.applySnapshot(data);
      } catch { /* snapshot unavailable - normal sync will follow */ }
    });

    this.net.on('generation:changed', (isReset: unknown) => {
      if (isReset) {
        // A testnet reset — wipe in-memory state; main.ts reloads.
        this.ledger.reset();
        this.localKeys.clear();
        this.processedInbox.clear();
        this.emit('generation:reset'); // → main.ts → location.reload()
      } else {
        // Generation-only update (IDB not cleared): re-publish so our messages
        // pass peers' _gen filter.
        setTimeout(() => this.publishLocalData(), 1000);
      }
    });

    this.ledger.on('storage:settled', (d: unknown) => this.emit('storage:settled', d));
    this.storage.on('storage:cached',          (d: unknown) => this.emit('storage:cached', d));

    for (const pub of this.localKeys.keys()) {
      this.startInboxWatch(pub);
      this.net.subscribeEngineShard(this.ledger.getShardOf(pub)); // hold our own accounts' shards
    }
  }

  private async dialPeer(peerId: string, addrs: string[]): Promise<void> {
    if (!this.net.libp2p) return;
    const connected = this.net.libp2p.getConnections().some(c => c.remotePeer.toString() === peerId);
    if (connected) return;
    if (this.dialingPeers.has(peerId)) return;
    this.dialingPeers.add(peerId);
    try {

    // Try simplified /p2p/{relay}/p2p-circuit/p2p/{peer} addrs over our open
    // connections first: received addrs with wss/http-path components can fail
    // the circuit transport's dialFilter ("Can't interpret protocol p2p-circuit").
    const constructed: string[] = [];
    for (const conn of this.net.libp2p.getConnections()) {
      const relayId = conn.remotePeer.toString();
      if (relayId !== peerId) {
        constructed.push(`/p2p/${relayId}/p2p-circuit/p2p/${peerId}`);
      }
    }

    const toTry = [...constructed, ...addrs];
    for (const addrStr of toTry) {
      try {
        await this.net.libp2p.dial(multiaddr(addrStr) as unknown as DialTarget);
        return;
      } catch { /* try next addr */ }
    }
    } finally {
      this.dialingPeers.delete(peerId);
    }
  }

  async connectToKnownPeers(): Promise<void> {
    const known = [...this.net.knownPeerAddrs.entries()];
    const myAddrs = (this.net.libp2p?.getMultiaddrs?.() ?? []).map(a => a.toString());
    const conns = (this.net.libp2p?.getConnections?.() ?? []).map(c => c.remotePeer.toString());
    for (const [peerId, entry] of known) {
      await this.dialPeer(peerId, entry.addrs);
    }
  }

  /**
   * Add a block; on success, retry any children queued for it. Legacy path: the
   * engine rejects every AccountBlock (content-hash mismatch), so the casts to
   * EngineBlock in this path never apply one.
   */
  private async handleIncomingBlock(b: AccountBlock): Promise<void> {
    if (b.type === 'open' && !this.ledger.accounts.has(b.accountPub)) {
      this.ledger.registerAccount({ username: b.accountPub, pub: b.accountPub, balance: 0, nonce: 0, createdAt: b.timestamp, faceMapHash: b.faceMapHash || '' });
    }
    const result = await this.ledger.addBlock(b as unknown as EngineBlock);
    if (result.success) {
      this.emit('block:received', b);
      this.voteIfConflict(b);
      this.autoReceive(b);
      const entry = this.pendingBlocks.get(b.hash);
      if (entry) {
        this.pendingBlocks.delete(b.hash);
        for (const child of entry.blocks) await this.handleIncomingBlock(child);
      }
      this.dirtyAccounts.add(b.accountPub);
    } else if (result.error === 'previousHash mismatch') {
      // Parent not yet here: queue it, and clear gossip dedup so a re-broadcast
      // can also retry it. Stale entries are evicted first.
      this.net.forgetBlock(b.hash);
      const now = Date.now();
      for (const [k, v] of this.pendingBlocks) {
        if (now - v.addedAt > NeuronNode.PENDING_BLOCK_TTL_MS) this.pendingBlocks.delete(k);
      }
      const existing = this.pendingBlocks.get(b.previousHash);
      if (existing) {
        existing.blocks.push(b);
      } else {
        this.pendingBlocks.set(b.previousHash, { blocks: [b], addedAt: now });
      }
    } else {
      // Allow the re-broadcast cycle to retry other transient failures.
      this.net.forgetBlock(b.hash);
    }
  }

  /** Legacy conflict vote: approve the earliest block, reject locked accounts, abstain without parent context. */
  private async voteIfConflict(block: AccountBlock): Promise<void> {
    if (this.ledger.votes.getStatus(block.hash) !== 'conflict') return;

    // No parent context ⇒ abstain, so an uninformed vote cannot bias the outcome.
    const hasParentContext = block.index === 0 || this.ledger.allBlocks.has(block.previousHash);
    if (!hasParentContext) {
      for (const [pub, keys] of this.localKeys) {
        const balance = this.ledger.getAccountBalance(pub);
        if (balance <= 0) continue;
        const head = this.ledger.getAccountHead(pub);
        const vote = await VoteManager.createVote(block.hash, false, balance, keys, head?.hash, true);
        this.ledger.castVote(vote);
        this.net.publishVote(vote);
      }
      return;
    }

    // Locked accounts are always rejected; otherwise earliest timestamp wins, ties by hash.
    const isLocked = this.net.isLockedOut(block.accountPub);
    const siblings = this.ledger.votes.getSiblings!(block.hash);
    let approve = !isLocked;
    if (approve) {
      for (const sibHash of siblings) {
        const sib = this.ledger.allBlocks.get(sibHash);
        if (!sib) continue;
        if (sib.timestamp < block.timestamp || (sib.timestamp === block.timestamp && sibHash < block.hash)) {
          approve = false;
          break;
        }
      }
    }
    for (const [pub, keys] of this.localKeys) {
      const balance = this.ledger.getAccountBalance(pub);
      if (balance <= 0) continue;
      const head = this.ledger.getAccountHead(pub);
      const vote = await VoteManager.createVote(block.hash, approve, balance, keys, head?.hash);
      this.ledger.castVote(vote);
      this.net.publishVote(vote);
    }
  }

  private async autoReceive(block: AccountBlock): Promise<void> {
    if (block.type !== 'send' || !block.recipient) return;
    const keys = this.localKeys.get(block.recipient);
    if (!keys) return;
    setTimeout(async () => {
      const result = await this.ledger.createReceive(block.recipient!, block.hash, keys);
      if (result.block) {
        await this.ledger.addBlock(result.block);
        this.net.publishBlock(result.block as unknown as AccountBlock);
        this.emit('auto:received', { from: block.accountPub, amount: block.amount });
      }
    }, 500);
  }

  // ── Engine-block ingest ───────────────────────────────────────────────────
  // Parallel to the legacy AccountBlock path; never routes through
  // voteIfConflict/serializeBlock. addBlock is synchronous.

  private async handleIncomingEngineBlock(block: EngineBlock): Promise<void> {
    const result = this.ledger.addBlock(block);
    if (result.success) {
      this.dirtyAccounts.add(block.accountId);
      this.emit('engineblock:received', block);
      await this.autoReceiveEngine(block);
      const entry = this.pendingEngineBlocks.get(block.hash);
      if (entry) {
        this.pendingEngineBlocks.delete(block.hash);
        for (const child of entry.blocks) await this.handleIncomingEngineBlock(child);
      }
    } else if (result.error === 'missing prior chain' || result.error === 'non-sequential') {
      // Parent (or an intermediate block) not yet applied: queue and clear dedup.
      this.net.forgetEngineBlock(block.hash);
      const now = Date.now();
      for (const [k, v] of this.pendingEngineBlocks) {
        if (now - v.addedAt > NeuronNode.PENDING_BLOCK_TTL_MS) this.pendingEngineBlocks.delete(k);
      }
      const existing = this.pendingEngineBlocks.get(block.previousHash);
      if (existing) existing.blocks.push(block);
      else this.pendingEngineBlocks.set(block.previousHash, { blocks: [block], addedAt: now });
    } else {
      // Bad hash/sig/genesis/conflict — drop, but let a re-broadcast retry.
      this.net.forgetEngineBlock(block.hash);
    }
  }

  private async autoReceiveEngine(block: EngineBlock): Promise<void> {
    if (block.type !== 'send' && block.type !== 'nft-send') return;
    if (!block.recipient) return;
    const appKeys = this.localKeys.get(block.recipient); // localKeys is keyed by engine accountId
    if (!appKeys) return; // not addressed to a local account
    const signer = engineKeysFromAppPrivate(appKeys.priv);
    const isNft = block.type === 'nft-send';
    // Recipient-witnessed finality: wait the challenge window, then claim ONLY
    // if the sender hasn't been proven to double-spend. NFTs claim the same way.
    setTimeout(async () => {
      if (this.ledger.isEquivocated(block.accountId)) return; // sender double-spent → don't honor
      // Never claim on a stale own-head (see ownChainIsCurrent); the entry
      // survives for the 20 s sweep.
      if (!(await this.ownChainIsCurrent(block.recipient!))) return;
      const result = isNft
        ? await this.ledger.createReceiveNft(block.recipient!, block.hash, signer)
        : await this.ledger.createReceive(block.recipient!, block.hash, signer);
      if (result.block) {
        this.ledger.addBlock(result.block);
        this.net.publishEngineBlock(result.block);
        if (isNft) this.emit('nft:received', { from: block.accountId, tokenId: block.tokenId });
        else this.emit('auto:received', { from: block.accountId, amount: Number(block.amount ?? 0) });
      }
    }, CHALLENGE_WINDOW_MS);
  }

  /**
   * For each local bonded validator, VRF self-sortition for `block`'s shard; on
   * winning seats, vote, count it locally and gossip it. Non-validators (the
   * common case) do nothing — zero common-path cost.
   */
  private maybeCastCommitteeVotes(block: EngineBlock): void {
    if (block.shard === undefined) return;
    const seed = this.ledger.currentSeed();
    if (!seed) return;
    const epoch = this.ledger.currentEpoch;
    const total = this.ledger.totalValidatorWeight();
    const committeeSize = this.ledger.committeeSize;
    for (const [pub, keys] of this.localKeys) {
      if (!this.ledger.isValidator(pub)) continue;
      let vote: CommitteeVote | null;
      try {
        const enginePriv = engineKeysFromAppPrivate(keys.priv).priv;
        vote = castCommitteeVote(
          enginePriv, pub, { hash: block.hash, shard: block.shard },
          seed, epoch, this.ledger.validatorWeight(pub), total, committeeSize,
        );
      } catch { continue; }
      if (!vote) continue; // not sorted onto this committee this epoch
      this.ledger.applyCommitteeVote(vote); // count our own vote
      try { this.net.publishEngineVote(vote); } catch { /* best-effort */ }
    }
  }

  // Fallback claim path: the receive events fire once per block hash (gossip
  // dedup), so a missed delivery is never re-emitted. This works off the
  // ledger's unclaimed sends however they arrived. Runs 4 s after start, every
  // 20 s, and 1 s after addLocalKey().
  private async sweepUnclaimedReceives(): Promise<void> {
    for (const [pub, keys] of this.localKeys) {
      const signer = engineKeysFromAppPrivate(keys.priv); // localKeys holds app keys; the engine needs engine keys
      // Safety gate (ownChainIsCurrent), checked only when there is work, so
      // the common empty sweep costs nothing.
      const hasWork = this.ledger.getUnclaimedForAccount(pub).length > 0
        || this.ledger.getUnclaimedNftsForAccount(pub).length > 0;
      if (hasWork && !(await this.ownChainIsCurrent(pub))) continue;
      for (const { sendBlockHash, fromPub, amount } of this.ledger.getUnclaimedForAccount(pub)) {
        const result = await this.ledger.createReceive(pub, sendBlockHash, signer);
        if (result.block) {
          this.ledger.addBlock(result.block);
          this.net.publishEngineBlock(result.block);
          this.emit('auto:received', { from: fromPub, amount });
        }
      }
      // NFTs too — needed for same-node transfers, since a node gets none of its own gossip.
      for (const { nftSendHash, fromPub, tokenId } of this.ledger.getUnclaimedNftsForAccount(pub)) {
        const result = await this.ledger.createReceiveNft(pub, nftSendHash, signer);
        if (result.block) {
          this.ledger.addBlock(result.block);
          this.net.publishEngineBlock(result.block);
          this.emit('nft:received', { from: fromPub, tokenId });
        }
      }
    }
  }

  private startInboxWatch(pub: string): void {
    if (this.watchedInboxes.has(pub)) return;
    this.watchedInboxes.add(pub);
    this.net.watchInbox(pub, async (signal) => {
      const key = `${signal.blockHash}:${signal.sender}`;
      if (this.processedInbox.has(key)) return;
      if (signal.signature) {
        // Engine identity: the sender signs with its engine key over accountId.
        const payload = `inbox:${signal.blockHash}:${signal.sender}:${pub}:${signal.amount}`;
        if (!engineVerify(signal.signature, payload, signal.sender)) { console.warn(`[Inbox] Rejected signal - invalid signature`); return; }
      }
      this.processedInbox.add(key);
      if (this.processedInbox.size > NeuronNode.MAX_INBOX) {
        const first = this.processedInbox.values().next().value!;
        this.processedInbox.delete(first);
      }
      this.emit('inbox:signal', signal);
      // G2: claim via a proof packet (no sender chain held); fall back to the
      // chain pull if no relay can serve one yet.
      if (!this.ledger.allBlocks.has(signal.blockHash)) {
        const proven = await this.claimViaProof(pub, signal.sender, signal.blockHash);
        if (!proven) this.engineResyncAccount(signal.sender);
      }
    });
  }

  private async resyncAccount(accountPub: string): Promise<void> {
    try {
      if (!this.ledger.accounts.has(accountPub)) {
        const accData = await this.net.loadAccount(accountPub);
        if (accData?.username) {
          if (accData._sig) {
            const valid = await NeuronNode.verifyAccountData(accData);
            if (!valid) { console.warn(`[Resync] Rejected account - invalid signature`); return; }
          }
          this.ledger.registerAccount({
            username: String(accData.username), pub: String(accData.pub || accountPub),
            balance: Number(accData.balance || 0), nonce: Number(accData.nonce || 0),
            createdAt: Number(accData.createdAt || 0), faceMapHash: String(accData.faceMapHash || ''),
            linkedAnchor: accData.linkedAnchor ? String(accData.linkedAnchor) : undefined,
            pqPub: accData.pqPub ? String(accData.pqPub) : undefined,
            pqKemPub: accData.pqKemPub ? String(accData.pqKemPub) : undefined,
            pinSalt: accData.pinSalt ? String(accData.pinSalt) : undefined,
            pinVerifier: accData.pinVerifier ? String(accData.pinVerifier) : undefined,
          });
        }
      }
      const blocks = await this.net.loadAccountChain(accountPub);
      let newBlocks = 0;
      for (const block of blocks) {
        if (!this.ledger.allBlocks.has(block.hash)) {
          const result = await this.ledger.addBlock(block as unknown as EngineBlock);
          if (result.success) { newBlocks++; this.voteIfConflict(block); this.autoReceive(block); }
        }
      }
      if (newBlocks > 0) { this.emit('resync', { newAccounts: 0, newBlocks }); }
    } catch (err) { console.error('[Resync] error:', err); }
  }

  /**
   * Pull an engine account's chain tail from the shard's holders. Blocks arrive
   * on the engine-blocks topic → handleIncomingEngineBlock; this only asks.
   */
  private engineResyncAccount(accountId: string): void {
    const shard = this.ledger.getShardOf(accountId);
    // Verbose; enable in the browser console with localStorage.neuron_debug = '1'.
    try { if (localStorage.getItem('neuron_debug') === '1') console.log(`[engine] pull acct=${accountId.slice(0, 12)}… shard=${shard} have=${this.ledger.getAccountHead(accountId)?.index ?? -1}`); } catch { /* no localStorage */ }
    // Follow on demand, so the holder's re-broadcast reaches us.
    this.net.subscribeEngineShard(shard);
    const haveIndex = this.ledger.getAccountHead(accountId)?.index ?? -1;
    this.net.requestEngineDelta(accountId, haveIndex, shard);
    // Retry once after the new shard's mesh forms.
    setTimeout(() => {
      const idx = this.ledger.getAccountHead(accountId)?.index ?? -1;
      this.net.requestEngineDelta(accountId, idx, shard);
    }, 1500);
  }

  addLocalKey(pub: string, keys: KeyPair): void {
    this.localKeys.set(pub, keys);
    this.net.subscribeEngineShard(this.ledger.getShardOf(pub)); // queues if not running
    if (this.status !== 'stopped') {
      this.startInboxWatch(pub);
      setTimeout(() => this.sweepUnclaimedReceives(), 1000);
      // An account added after start (recovery, new device) pulls its own chain
      // and asks the archive for sends made while it was offline.
      setTimeout(() => { this.engineResyncAccount(pub); this.checkPendingInbound(pub); }, 1500);
    }
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.status !== 'stopped') return;
    await this.net.start();

    // WebRTC signalling rides the GossipSub mesh rather than a relay WebSocket
    // hub, so the hub is not a single point of failure.
    const pubsub = this.net.libp2p.services.pubsub as unknown as {
      publish(topic: string, data: Uint8Array): Promise<void>;
      subscribe(topic: string): void;
      addEventListener(event: string, handler: EventListener): void;
      removeEventListener(event: string, handler: EventListener): void;
    };
    const gsAdapter: GossipSubAdapter = {
      peerId: this.net.libp2p.peerId.toString(),
      networkId: this.ledger.network,
      publish: (topic, data) => { pubsub.publish(topic, data).catch(() => {}); },
      subscribe: (topic) => pubsub.subscribe(topic),
      addEventListener: (evt, cb) => pubsub.addEventListener(evt, cb),
      removeEventListener: (evt, cb) => pubsub.removeEventListener(evt, cb),
    };

    await this.store.start(gsAdapter);
    // Our smoke address (the libp2p peer ID) goes into peer-addrs broadcasts.
    this.store.getSmokeHostname().then(addr => { if (addr) this.net.setSmokeAddr(addr); });
    await this.storage.start();
    this.wireEvents();

    const [chains, accounts, contracts] = await Promise.all([
      this.net.loadAccountChains(),
      this.net.loadAccounts(),
      this.net.loadContracts(),
    ]);

    for (const [pub, accData] of accounts) {
      this.ledger.registerAccount({
        username: String(accData.username || ''), pub: String(accData.pub || pub),
        balance: Number(accData.balance || 0), nonce: Number(accData.nonce || 0),
        createdAt: Number(accData.createdAt || 0), faceMapHash: String(accData.faceMapHash || ''),
        linkedAnchor: accData.linkedAnchor ? String(accData.linkedAnchor) : undefined,
        pqPub: accData.pqPub ? String(accData.pqPub) : undefined,
        pqKemPub: accData.pqKemPub ? String(accData.pqKemPub) : undefined,
        pinSalt: accData.pinSalt ? String(accData.pinSalt) : undefined,
        pinVerifier: accData.pinVerifier ? String(accData.pinVerifier) : undefined,
      });
    }

    for (const [, chain] of chains) {
      for (const block of chain) await this.ledger.addBlock(block as unknown as EngineBlock);
    }
    // Replay persisted engine blocks (sorted open→dependent). Idempotent vs
    // main.ts's per-wallet open replay.
    for (const block of await this.net.loadAllEngineBlocks()) {
      const applied = this.ledger.addBlock(block);
      // Proof-claimed foreign blocks (nft-mint, send) have no chain context, so
      // addBlock rejects them; re-seat them or the NFT renders empty. Ownership
      // still comes from our own receive block.
      if (!applied.success) this.ledger.restoreVerifiedBlock(block);
    }

    // Seed peer fallbacks from known smoke addresses. They come from off-chain
    // presence beacons, so on a cold start this is usually empty.
    for (const provider of this.ledger.getStorageProviders()) {
      if (provider.smokeAddr) this.store.addPeerFallback(provider.smokeAddr);
    }

    for (const [id, cData] of contracts) {
      if (!this.ledger.contracts.has(id)) {
        this.ledger.contracts.set(id, {
          owner: String(cData.owner || ''), code: String(cData.code || ''),
          state: {}, name: String(cData.name || ''), deployedAt: Number(cData.deployedAt || 0),
        });
      }
    }

    this.lastSyncedAccountVersion = this.net.getAccountVersionCounter();
    this.lastSyncedBlockVersion = this.net.getBlockVersionCounter();
    this.lastSyncedEngineBlockVersion = this.net.getEngineBlockVersionCounter();

    this.voteProcessInterval = setInterval(() => this.ledger.processConflicts(), 3000);
    this.resyncInterval = setInterval(() => this.resyncFromNet(), 60_000);
    this.relayLivenessInterval = setInterval(() => this.checkRelayLiveness(), 5 * 60 * 1000);
    // Every 20 s: re-publish (NOT incremental — see publishLocalData), sweep, snapshot.
    this.publishInterval = setInterval(() => {
      this.publishLocalData(false);
      this.sweepUnclaimedReceives();
      this.maybeCreateSnapshot().catch(console.error);
    }, 20_000);

    setTimeout(() => this.publishLocalData(), 3000);
    setTimeout(() => this.sweepUnclaimedReceives(), 4000);
    setTimeout(() => this.connectToKnownPeers(), 5000);
    // TURN credentials are minted per relay, so smoke needs the relay bases.
    // Provider discovery (storage blocks gossip per shard, so without it the
    // pool is only us) retries early because the first try races relay setup.
    setTurnCredentialBases(this.relayResolveBases());
    setTimeout(() => { void this.discoverProvidersWithRetry(); }, 8000);
    this.scheduleProviderDiscovery();
    // Bootstrap: pull our own chains (archives serve them) and ask for inbound
    // sends made while offline — delayed so connections and shard meshes form.
    setTimeout(() => {
      for (const pub of this.localKeys.keys()) {
        this.engineResyncAccount(pub);
        this.checkPendingInbound(pub);
      }
    }, 6000);
    // Backstop: a missed inbox signal heals within a minute, without a reload.
    this.pendingInboundTimer = setInterval(() => {
      for (const pub of this.localKeys.keys()) this.checkPendingInbound(pub);
    }, 60_000);

    this.status = 'running';
    this.startTime = Date.now();
    this.emit('node:started');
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
          const valid = await NeuronNode.verifyAccountData(accData);
          if (!valid) continue;
        }
        const existing = this.ledger.accounts.has(pub);
        this.ledger.registerAccount({
          username: String(accData.username), pub: String(accData.pub || pub),
          balance: Number(accData.balance || 0), nonce: Number(accData.nonce || 0),
          createdAt: Number(accData.createdAt || 0), faceMapHash: String(accData.faceMapHash || ''),
          linkedAnchor: accData.linkedAnchor ? String(accData.linkedAnchor) : undefined,
          pqPub: accData.pqPub ? String(accData.pqPub) : undefined,
          pqKemPub: accData.pqKemPub ? String(accData.pqKemPub) : undefined,
          pinSalt: accData.pinSalt ? String(accData.pinSalt) : undefined,
          pinVerifier: accData.pinVerifier ? String(accData.pinVerifier) : undefined,
        });
        if (!existing) newAccounts++;
      }

      const newBlockList = await this.net.loadBlocksSince(this.lastSyncedBlockVersion);
      let newBlocks = 0;
      for (const block of newBlockList) {
        if (!this.ledger.accounts.has(block.accountPub)) {
          this.ledger.registerAccount({ username: block.accountPub.slice(0, 16), pub: block.accountPub, balance: 0, nonce: 0, createdAt: Date.now(), faceMapHash: '' });
        }
        if (!this.ledger.allBlocks.has(block.hash)) {
          const result = await this.ledger.addBlock(block as unknown as EngineBlock);
          if (result.success) { newBlocks++; this.voteIfConflict(block); this.autoReceive(block); }
        }
      }
      // Engine blocks persisted since the last resync — a safety net for gossip
      // the live mesh missed.
      for (const block of await this.net.loadEngineBlocksSince(this.lastSyncedEngineBlockVersion)) {
        if (!this.ledger.allBlocks.has(block.hash)) await this.handleIncomingEngineBlock(block);
      }

      this.lastSyncedAccountVersion = this.net.getAccountVersionCounter();
      this.lastSyncedBlockVersion = this.net.getBlockVersionCounter();
      this.lastSyncedEngineBlockVersion = this.net.getEngineBlockVersionCounter();

      if (newAccounts > 0 || newBlocks > 0) {
        this.emit('resync', { newAccounts, newBlocks });
      }
    } catch (err) { console.error('[Resync] error:', err); }
  }

  requestResync(): void {
    if (this.status === 'stopped') return;
    if (this.resyncDebounce) clearTimeout(this.resyncDebounce);
    this.resyncDebounce = setTimeout(() => { this.resyncDebounce = null; this.resyncFromNet(); }, 500);
  }

  // Account records are keyed by the engine accountId, so they MUST be signed
  // and verified with ENGINE keys — the app JWK path silently rejected every
  // remote record. Payload must match account-resolver's accountRecordPayload.
  private async signAccountData(acc: Record<string, unknown>, keys: KeyPair): Promise<Record<string, unknown>> {
    const payload = `account:${acc.pub}:${acc.username}:${acc.createdAt}:${acc.faceMapHash}`;
    const signer = engineKeysFromAppPrivate(keys.priv);
    return { ...acc, _sig: engineSign(payload, signer.priv) };
  }

  private static verifyAccountData(acc: Record<string, unknown>): boolean {
    if (!acc._sig || !acc.pub) return false;
    const payload = `account:${acc.pub}:${acc.username}:${acc.createdAt}:${acc.faceMapHash}`;
    return engineVerify(String(acc._sig), payload, String(acc.pub));
  }

  /**
   * Broadcast local state: our OWN account records, then every engine block in
   * the ledger. `full` is currently ignored — every call re-publishes all of
   * `allBlocks`. Key blobs are never gossiped (saveKeyBlob POSTs them).
   */
  async publishLocalData(full = true): Promise<void> {
    this.net.publishGeneration();

    for (const [pub, acc] of this.ledger.accounts) {
      const keys = this.localKeys.get(pub);
      // FOREIGN account: publish NOTHING (G1). Only the owner republishes; echoing
      // a frozen copy could also revert the owner's key/PIN rotations.
      if (!keys) continue;
      // NO balance/nonce: a directory entry's `_sig` covers only pub/username/
      // createdAt/faceMapHash, and a tick before chain replay once made
      // `balance: 0` authoritative by version. Balance is chain state, never
      // directory state.
      const accData: Record<string, unknown> = {
        username: acc.username, pub: acc.pub,
        createdAt: acc.createdAt, faceMapHash: acc.faceMapHash,
        linkedAnchor: acc.linkedAnchor ?? undefined,
        pqPub: acc.pqPub ?? undefined,
        pqKemPub: acc.pqKemPub ?? undefined,
        pinSalt: acc.pinSalt ?? undefined,
        pinVerifier: acc.pinVerifier ?? undefined,
      };
      this.net.saveAccount(pub, await this.signAccountData(accData, keys));
    }

    // Re-broadcast every held engine block on its shard topic. Receivers dedup
    // on hash; cost is bounded by what this node holds (own + followed).
    for (const block of this.ledger.allBlocks.values()) {
      this.net.publishEngineBlock(block);
    }
    this.lastPublishedAt = Date.now();
  }

  async stop(): Promise<void> {
    this.stopValidating();
    if (this.voteProcessInterval) { clearInterval(this.voteProcessInterval); this.voteProcessInterval = null; }
    if (this.resyncInterval) { clearInterval(this.resyncInterval); this.resyncInterval = null; }
    if (this.publishInterval) { clearInterval(this.publishInterval); this.publishInterval = null; }
    if (this.relayLivenessInterval) { clearInterval(this.relayLivenessInterval); this.relayLivenessInterval = null; }
    if (this.pendingInboundTimer) { clearInterval(this.pendingInboundTimer); this.pendingInboundTimer = null; }
    if (this.providerDiscoveryTimer) { clearTimeout(this.providerDiscoveryTimer); this.providerDiscoveryTimer = null; }
    if (this.resyncDebounce) { clearTimeout(this.resyncDebounce); this.resyncDebounce = null; }
    if (this.publishDebounce) { clearTimeout(this.publishDebounce); this.publishDebounce = null; }
    this.storage.stop();
    await this.store.stop();
    await this.net.stop();
    this.net.removeAllListeners();
    this.ledger.removeAllListeners();
    this.eventsWired = false;
    this.processedInbox.clear();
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

  // ── Epoch snapshots ───────────────────────────────────────────────────────

  /**
   * Once the estimated chain size has grown by SNAPSHOT_TRIGGER_BYTES since the
   * last snapshot, store a compressed snapshot and announce its CID for bootstrapping.
   */
  async maybeCreateSnapshot(): Promise<void> {
    if (this.snapshotPending) return;
    const currentBytes = this.ledger.estimateBlockchainSizeBytes();
    if (currentBytes - this.lastSnapshotBytes < SNAPSHOT_TRIGGER_BYTES) return;

    this.snapshotPending = true;
    try {
      const accounts = Array.from(this.ledger.accounts.values());
      const blocks = Array.from(this.ledger.allBlocks.values());
      const head = blocks.reduce((best, b) => (!best || b.timestamp > best.timestamp) ? b : best, blocks[0] as EngineBlock | undefined);
      const epochBlock = head?.hash ?? '0'.repeat(64);

      // ⚠ snapshot.ts still takes the legacy shapes, and an engine block's bigint
      // balance makes its JSON.stringify throw — this path cannot succeed yet.
      const data = await createSnapshot(this.ledger.network, accounts as Account[], blocks as unknown as AccountBlock[], epochBlock);
      const cid = await this.store.store(data);

      this.net.publishSnapshot(cid, data.byteLength, epochBlock);
      this.lastSnapshotBytes = currentBytes;
      this.emit('snapshot:created', { cid, bytes: data.byteLength });
    } catch (err) {
      console.error('[Snapshot] creation failed:', err);
    } finally {
      this.snapshotPending = false;
    }
  }

  /** Apply a snapshot — only to an empty ledger (bootstrap), never over existing state. */
  async applySnapshot(data: Uint8Array): Promise<boolean> {
    if (this.ledger.allBlocks.size > 0) return false;

    const snap = await parseSnapshot(data);
    if (!snap || snap.network !== this.ledger.network) return false;

    for (const acc of snap.accounts) this.ledger.registerAccount(acc);
    for (const block of snap.blocks) await this.ledger.addBlock(block as unknown as EngineBlock);

    this.lastSnapshotBytes = this.ledger.estimateBlockchainSizeBytes();
    this.emit('snapshot:applied', { epochBlock: snap.epochBlock, blocks: snap.blocks.length });
    return true;
  }

  // ── Public API ────────────────────────────────────────────────────────────

  async submitBlock(block: AccountBlock | EngineBlock): Promise<{ success: boolean; error?: string }> {
    const eb = block as unknown as EngineBlock;
    const result = this.ledger.addBlock(eb);
    if (result.success) {
      // Best-effort: a publish failure never breaks the local commit.
      try { this.net.publishEngineBlock(eb); } catch { /* best-effort */ }
      // Wake the recipient's inbox — it does not follow the sender's shard.
      // NFTs too: without it a transferred NFT appeared only after a refresh.
      if ((eb.type === 'send' || eb.type === 'nft-send') && eb.recipient) {
        try { await this.sendEngineInboxSignal(eb); } catch { /* best-effort */ }
      }
    }
    return result;
  }

  /** Publish an engine-signed inbox signal to a send's recipient. */
  private async sendEngineInboxSignal(block: EngineBlock): Promise<void> {
    const appKeys = this.localKeys.get(block.accountId);
    if (!appKeys || !block.recipient) return;
    const amount = Number(block.amount ?? 0);
    const payload = `inbox:${block.hash}:${block.accountId}:${block.recipient}:${amount}`;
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
      const records = foldProviderBlocks(blocks);
      this.ledger.setDiscoveredProviders(records);
      this.storage.applyKnownPresence();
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
   * Drop content whose owner has withdrawn it. A delete is one fire-and-forget
   * gossip message (SCREENING.md §7), so a holder that missed it would keep the
   * bytes forever; instead archives keep signed tombstones (`TOMBSTONE_RETAIN_MS`)
   * and holders converge. Cost is bounded by recent deletions, not CIDs held.
   * ⚠ Every tombstone is verified and must come from the uploader we cached FOR —
   * this drives destruction on a holder.
   */
  async sweepWithdrawnContent(): Promise<number> {
    if (!this.store.isStarted()) return 0;
    let held: Set<string>;
    try { held = new Set(await this.store.listCached()); } catch { return 0; }
    if (held.size === 0) return 0;

    let records: FileRecord[];
    try {
      ({ records } = await fetchFileRecords(
        this.relayResolveBases(), this.ledger.network, { withdrawn: true, limit: 200 },
        undefined, undefined, (base, ok) => this.reportRelayBase(base, ok),
      ));
    } catch { return 0; }                       // no archive reachable — try next poll
    if (records.length === 0) return 0;

    const withdrawn = await verifiedWithdrawals(records, (payload, pub, signature) =>
      verifyStorageMsg(signature, payload, pub));

    let dropped = 0;
    for (const [cid, withdrewIt] of withdrawn) {
      if (!held.has(cid)) continue;
      // Only the uploader this node cached the content FOR may withdraw it —
      // anyone can sign a tombstone for a CID. Unknown owner: keep the bytes
      // (an uncounted spare; eviction reclaims space under real pressure).
      const owner = (await this.store.getCachedMeta(cid).catch(() => null))?.uploaderPub;
      if (!owner || !withdrewIt.has(owner)) continue;
      // Cascades to the chunks through the cache-group index saved when caching.
      await this.store.deleteBlock(cid).catch(() => {});
      dropped++;
    }
    if (dropped > 0) {
      console.log(`[Node] Dropped ${dropped} withdrawn CID(s) the owner deleted while we were not listening`);
      this.storage.broadcastStorageStatsForLocalProviders().catch(() => {});
      this.emit('storage:providers-updated');
    }
    return dropped;
  }

  /**
   * Re-arm the provider poll at a population-scaled, jittered cadence: `P`
   * clients on a fixed timer hit the archives at `P/T` (ARCHITECTURE.md §11,
   * principle 5). Population is estimated from the providers we know of.
   */
  private scheduleProviderDiscovery(): void {
    const population = this.ledger.getStorageProviders().length;
    this.providerDiscoveryTimer = setTimeout(() => {
      void this.refreshStorageProviders()
        // Piggybacked on this poll rather than adding another cadence.
        .then(() => this.sweepWithdrawnContent())
        .catch(() => 0)
        .finally(() => { if (this.net.running) this.scheduleProviderDiscovery(); });
    }, pollIntervalMs(PROVIDER_DISCOVERY_BASE_MS, population));
  }

  /** Discover, retrying while nothing is found — the first attempt races relay setup. */
  private async discoverProvidersWithRetry(attempt = 0): Promise<void> {
    const found = await this.refreshStorageProviders();
    if (found > 0 || attempt >= PROVIDER_DISCOVERY_RETRIES_MS.length) return;
    setTimeout(
      () => { void this.discoverProvidersWithRetry(attempt + 1); },
      PROVIDER_DISCOVERY_RETRIES_MS[attempt]!,
    );
  }

  /** Register as a storage provider. capacityGB = 0 deregisters. */
  async registerStorage(pub: string, capacityGB: number, keys: KeyPair): Promise<{ success: boolean; error?: string }> {
    const result = await this.ledger.createStorageRegister(
      pub, capacityGB, engineKeysFromAppPrivate(keys.priv), getDeviceId(),
    );
    if (!result.block) return { success: false, error: result.error };
    const submitResult = await this.submitBlock(result.block);
    if (submitResult.success) {
      setTimeout(() => this.storage.broadcastStorageStats(pub, keys).catch(() => {}), 2_000);
    }
    return submitResult;
  }

  /**
   * Re-publish local state so peers respond with theirs — for when provider stats
   * look stale because a register block predated our joining the mesh.
   */
  async broadcastLocalState(): Promise<void> {
    await this.publishLocalData(false);
  }

  /** Deregister from the storage ledger entirely. */
  async deregisterStorage(pub: string, keys: KeyPair): Promise<{ success: boolean; error?: string }> {
    const result = await this.ledger.createStorageDeregister(pub, engineKeysFromAppPrivate(keys.priv));
    if (!result.block) return { success: false, error: result.error };
    const submitResult = await this.submitBlock(result.block);
    if (submitResult.success) {
      setTimeout(() => this.storage.broadcastStorageStats(pub, keys).catch(() => {}), 2_000);
    }
    return submitResult;
  }

  /** Distribute stored CIDs to network providers. Pass every CID that must be held together (e.g. metaCid + contentCid). */
  async distributeContent(cids: string | string[], uploaderPub: string, keys: KeyPair): Promise<{ providers: string[]; error?: string }> {
    const cidArr = Array.isArray(cids) ? cids : [cids];
    return this.storage.distributeContent(cidArr[0], uploaderPub, keys, cidArr.slice(1));
  }

  /** Delete content locally and broadcast a signed delete request to its holders. */
  async deleteContent(cids: string[], ownerPub: string, keys: KeyPair): Promise<void> {
    for (const cid of cids) {
      await this.store.deleteBlock(cid);
    }
    const ts = Date.now();
    // ENGINE-signed: providers verify against `ownerPub`, an engine id.
    const payload = `delete:${cids.join(',')}:${ownerPub}:${ts}`;
    const signature = signStorageMsg(payload, keys);
    this.net.publishDeleteRequest({ cids, ownerPub, timestamp: ts, signature });
  }

  /**
   * Replace content: delete old CIDs locally, broadcast a signed ReplaceRequest
   * so every network provider swaps old→new, then distribute the new CIDs.
   * Pass all related CIDs (meta + inner content) for both old and new versions.
   */
  async replaceContent(
    oldCids: string[],
    newCids: string[],
    ownerPub: string,
    keys: KeyPair,
  ): Promise<{ providers: string[]; error?: string }> {
    for (const cid of oldCids) {
      await this.store.deleteBlock(cid);
    }
    return this.storage.replaceContent(
      oldCids[0], newCids[0], ownerPub, keys,
      oldCids.slice(1), newCids.slice(1),
    );
  }

  // ── Community relay registry ──────────────────────────────────────────────

  async announceRelay(addr: string, keys: KeyPair): Promise<void> {
    await this.net.publishRelayAnnouncement(addr, keys);
  }

  getKnownRelays() {
    return this.net.getKnownRelays();
  }

  // ── G1: on-demand account resolution ──────────────────────────────────────

  /** Relay HTTP bases for archive queries: known relays + baked bootstraps + '' (same-origin). */
  relayHttpBases(): string[] { return this.relayResolveBases(); }

  /** HTTP base → the multiaddr it came from (markRelayFailed keys on addr); rebuilt per call. */
  private readonly resolveBaseAddr = new Map<string, string>();

  /**
   * Feed an archive query's per-base outcome into the relay registry, so a dead
   * base is retired after RELAY_FAIL_EVICT consecutive failures instead of being
   * queried forever. The same-origin base ('') has no addr and is never reported.
   */
  private reportRelayBase(base: string, ok: boolean): void {
    const addr = this.resolveBaseAddr.get(base);
    if (!addr) return;
    if (ok) this.net.recordRelaySeen(addr);
    else void this.net.markRelayFailed(addr);
  }

  private relayResolveBases(): string[] {
    const addrs = new Set<string>();
    for (const r of this.net.getKnownRelays()) if (r.addr) addrs.add(r.addr);
    for (const a of bakedBootstrapAddrs()) addrs.add(a);
    const bases = new Set<string>(['']);
    this.resolveBaseAddr.clear();
    for (const a of addrs) {
      const base = relayHttpBase(a);
      if (base) this.resolveBaseAddr.set(base, a);
      bases.add(base);
    }
    // ⚠ DEV ONLY, REMOVE BEFORE PRODUCTION (dev-relay-proxy.ts): proxied bases
    // for the HTTPS tunnel, where raw-IP `http://` is mixed content. Empty in builds.
    for (const b of allDevRelayBases()) bases.add(b);
    return [...bases];
  }

  /**
   * Resolve a username or accountId to its pub, fetching and verifying the
   * record from the archives when needed; registers + caches it so the send
   * path's synchronous resolveToPublicKey() works afterwards. Falls back to the
   * local cache (possibly null) when no relay produces a verifiable record.
   */
  async resolveAccount(identifier: string): Promise<string | null> {
    const local = this.ledger.resolveToPublicKey(identifier);
    // Trust the local answer only when AUTHORITATIVE: our own account, or the
    // identifier already IS a pub. A cached foreign username must be re-confirmed
    // before value routes by it (a stale one once misrouted a transfer). The
    // cache stays the fallback when no relay answers.
    if (local && (this.localKeys.has(local) || looksLikeAccountPub(identifier))) return local;

    const query = looksLikeAccountPub(identifier)
      ? { pub: identifier.toLowerCase() }
      : { username: identifier };
    const rec = await resolveAccountFromRelays(this.relayResolveBases(), query, this.ledger.network);
    if (!rec) return local;

    const account: LedgerAccount & Record<string, unknown> = {
      username: String(rec.username), pub: String(rec.pub),
      // Zero because a directory record does not KNOW the balance (it is outside
      // `_sig`). Real balances come from chain/proof (G2). registerAccount is
      // insert-only, so this never overwrites a balance learned properly.
      balance: 0, nonce: 0,
      createdAt: Number(rec.createdAt || 0), faceMapHash: String(rec.faceMapHash || ''),
      linkedAnchor: rec.linkedAnchor ? String(rec.linkedAnchor) : undefined,
      pqPub: rec.pqPub ? String(rec.pqPub) : undefined,
      pqKemPub: rec.pqKemPub ? String(rec.pqKemPub) : undefined,
      pinSalt: rec.pinSalt ? String(rec.pinSalt) : undefined,
      pinVerifier: rec.pinVerifier ? String(rec.pinVerifier) : undefined,
    };
    this.ledger.registerAccount(account);
    // Cache locally — NO gossip re-publish: we are not the owner.
    await this.net.cacheAccount(rec as unknown as Record<string, unknown>);
    this.emit('account:synced', rec);
    return String(rec.pub);
  }

  /** Explorer: fetch one verified block by hash from the archives. Display-only — never applied to the ledger. */
  async fetchNetworkBlock(hash: string): Promise<EngineBlock | null> {
    try {
      return await fetchBlockByHash(this.relayResolveBases(), hash, this.ledger.network);
    } catch { return null; }
  }

  /**
   * Offline-transfer discovery: ask the archives which sends are addressed to
   * `pub` and claim each unknown one via proof (chain pull as fallback) — how a
   * recipient that was offline, or a recovered device, finds them. A hint only.
   */
  private async checkPendingInbound(pub: string): Promise<void> {
    try {
      const { headIndex, sends } = await fetchPendingSends(this.relayResolveBases(), pub, this.ledger.network);
      // SAFETY GATE (see ownChainIsCurrent): behind the archive ⇒ resync and let
      // the 60 s backstop claim once current.
      const localHead = this.ledger.getAccountHead(pub)?.index ?? -1;
      if (headIndex > localHead) {
        this.engineResyncAccount(pub);
        return;
      }
      for (const h of sends) {
        // Already holding the send ⇒ claimed or about to be.
        if (this.ledger.allBlocks.has(h.blockHash)) continue;
        if (!await this.claimViaProof(pub, h.sender, h.blockHash)) this.engineResyncAccount(h.sender);
      }
    } catch { /* best-effort — the 60s backstop retries */ }
  }

  /**
   * G2 — claim a payment or NFT from a proof packet instead of pulling the
   * sender's chain (~3.4 KB flat; sim/counterparty.ts). The ledger verifies it
   * and registers JUST the send; then the normal challenge-window claim runs,
   * with the sender's shard subscribed so fraud evidence reaches us.
   * False ⇒ the caller should fall back to the chain pull.
   */
  private async claimViaProof(recipientPub: string, senderId: string, sendBlockHash: string): Promise<boolean> {
    try {
      // Stale own-head: report "handled" so the caller does NOT chain-pull;
      // the 60 s backstop retries once we have caught up.
      if (!(await this.ownChainIsCurrent(recipientPub))) return true;
      const packet = await fetchHeadProof(this.relayResolveBases(), senderId, sendBlockHash, this.ledger.network);
      if (!packet || packet.sendBlock.hash !== sendBlockHash) return false;

      // An NFT also needs its verified MINT record (on the minter's chain),
      // fetched BEFORE registering the transfer or it claims as an empty tile.
      const tokenId = packet.sendBlock.tokenId;
      if (packet.sendBlock.type === 'nft-send') {
        if (!tokenId) return false;
        if (!this.ledger.getNftInfo(tokenId)) {
          const mint = await fetchMintProof(this.relayResolveBases(), tokenId, this.ledger.network);
          if (!mint) return false;                                  // fall back to the chain pull
          if (!this.ledger.registerVerifiedMint(mint, tokenId).ok) return false;
          // Persist: nothing else rebuilds it after a reload (restored in start()).
          await this.net.saveEngineBlock(mint.mintBlock).catch(() => {});
        }
      }

      const reg = this.ledger.registerVerifiedSend(packet, recipientPub);
      if (!reg.ok) return reg.error === 'already claimed'; // claimed ⇒ nothing left to do
      // Persist the proven send — the only evidence the sender gave it up; without
      // it a reload hands an NFT back to them.
      await this.net.saveEngineBlock(packet.sendBlock).catch(() => {});
      this.net.subscribeEngineShard(this.ledger.getShardOf(senderId)); // fraud-evidence watch
      await this.autoReceiveEngine(packet.sendBlock);
      return true;
    } catch { return false; }
  }

  /**
   * SAFETY GATE for every claim path: true iff our head for `pub` is at least
   * the archives' (`headIndex`). Claiming while behind forks OUR OWN chain,
   * which freezes the account as a double-spender (SUPERNODE.md → headIndex).
   * Behind ⇒ resync and refuse. No relay answering ⇒ permissive, or claims deadlock.
   */
  private async ownChainIsCurrent(pub: string): Promise<boolean> {
    try {
      const { headIndex } = await fetchPendingSends(this.relayResolveBases(), pub, this.ledger.network);
      const localHead = this.ledger.getAccountHead(pub)?.index ?? -1;
      if (headIndex > localHead) {
        this.engineResyncAccount(pub);
        return false;
      }
      return true;
    } catch { return true; }
  }

  private async checkRelayLiveness(): Promise<void> {
    if (this.status === 'stopped') return;
    const connected = new Set(
      (this.net.libp2p?.getConnections?.() ?? []).map(c => c.remotePeer.toString())
    );
    for (const r of this.net.getKnownRelays()) {
      if (connected.has(r.peerId)) {
        await this.net.upsertKnownRelay(r.addr, r.announcerPub);
      } else {
        try {
          await this.net.libp2p.dial(multiaddr(r.addr) as unknown as DialTarget);
          await this.net.upsertKnownRelay(r.addr, r.announcerPub);
        } catch {
          await this.net.markRelayFailed(r.addr);
        }
      }
    }
  }

  getStats(): NodeStats {
    const netStats = this.net.getStats();
    return {
      status: this.status, uptime: this.startTime ? Date.now() - this.startTime : 0,
      network: this.ledger.network, peerId: netStats.peerId,
      peerCount: netStats.peerCount, synapses: netStats.synapses,
    };
  }

}
