/**
 * libp2p P2P network layer: GossipSub topics (ARCHITECTURE.md §6.1), IndexedDB
 * persistence, WebRTC + circuit-relay-v2 between browsers, WebSockets to the
 * bootstrap relays. kadDHT runs client-mode only and is unused for content.
 * Relays forward gossip and archive what they verify (SUPERNODE.md).
 *
 * This class is the façade: it owns the libp2p node, timers and gossip state.
 * The rules live in ./p2p/ — topics, gossip acceptance, lockouts, the known-relay
 * table, the bounded caches, relay discovery and the IndexedDB store.
 */

import { createLibp2p } from 'libp2p';
import { applyGossipsubCompat } from './gossipsub-compat.js';
import { relayHttpBase } from './account-resolver.js';
import { storeKeyBlobOnRelays, fetchKeyBlobFromRelays } from './recovery-share.js';
import { webRTC } from '@libp2p/webrtc';
import { stunServersFromBootstrap } from './smoke-store';
import { webSockets } from '@libp2p/websockets';
import { WebSockets as WsMatcher, WebSocketsSecure as WssMatcher } from '@multiformats/multiaddr-matcher';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { gossipsub } from '@chainsafe/libp2p-gossipsub';
import { kadDHT } from '@libp2p/kad-dht';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@libp2p/yamux';
import { identify } from '@libp2p/identify';
import { ping } from '@libp2p/ping';
import { bootstrap } from '@libp2p/bootstrap';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { GossipSub } from '@chainsafe/libp2p-gossipsub';

import { EventEmitter } from '../core/events';
import { AccountBlock } from '../core/dag-block';
import { Vote } from '../core/vote';
import { LockoutNotice } from '../core/pin-crypto';
// Engine blocks carry bigints, so they CANNOT use the legacy serializeBlock/JSON
// path: they travel as hex via the bigint-safe codec.
import { encodeBlock, type Block as EngineBlock } from '../engine/core/block';
import { bytesToHex } from '../engine/core/hash';
import { sign as engineSign } from '../engine/core/keys';
import type { CommitteeVote } from '../engine/consensus/finality';

import {
  NUM_SYNAPSES, getSynapseIndex, classifyTopic, startupTopics, engineShardTopics,
  topicBlocks, topicVotes, topicAccounts, topicInbox, topicGeneration, topicStorageReceipts,
  topicStorageCacheRequests, topicStorageDeleteRequests, topicStorageReplaceRequests, topicLockouts,
  topicPeerAddrs, topicRelays, topicFileAnnouncements, topicEngineBlocks, topicEngineDeltaReq,
  topicEngineConflict, topicEngineVote,
} from './p2p/topics';
import {
  encode, decode, acceptReset, resetPayload, parseEngineBlockMessage, parseDeltaRequest,
  parseConflictMessage, isCommitteeVoteMessage, legacyVoteKey, isStorableAccountGossip,
  serializeLegacyBlock, isInboxSignal, isStorageReceipt, isCacheRequest, isDeleteRequest,
  isReplaceRequest, isFileAnnouncement, parsePeerAddrs, relayAnnouncePayload, acceptRelayAnnouncement,
  type ResetMessage, type RelayAnnouncement,
} from './p2p/gossip';
import { LockoutTable, isFreshLockoutNotice, isSignedLockoutNotice } from './p2p/lockouts';
import {
  KnownRelayTable, DialBudget, relayPeerIdFromAddr, reconnectCandidates,
  lsLoadRelayAddrs, lsAddRelayAddr, lsRemoveRelayAddr, type KnownRelayRecord,
} from './p2p/known-relays';
import { capSet, upsertPeerAddrs, PeerRateLimiter, type PeerAddrEntry } from './p2p/bounded';
import {
  fetchRelayInfo, fetchNetworkStatus, buildBootstrapList, bakedBootstrapAddrs, generationAction,
} from './p2p/relay-info';
import { NeuronStore, type TrackedCidRecord, type FileIndexRecord } from './p2p/store';

export { NUM_SYNAPSES, getSynapseIndex, PROTOCOL_VERSION } from './p2p/topics';
export { lockoutToEvict } from './p2p/lockouts';
export { bakedBootstrapAddrs, peerIdFromMultiaddr } from './p2p/relay-info';
export type { KnownRelayRecord } from './p2p/known-relays';
export type { TrackedCidRecord, FileIndexRecord } from './p2p/store';

export interface NetworkStats {
  peerId: string;
  peerCount: number;
  isRunning: boolean;
  synapses: number;
  startedAt: number | null;
}

export const KNOWN_OPERATORS: string[] = [];

/**
 * What `libp2p.dial` takes. Our `multiaddr()` is @multiformats/multiaddr v12;
 * libp2p's nested v13 differs only in the type of `bytes`' buffer and shares the
 * runtime brand symbol, so a v12 Multiaddr is cast to this at each dial.
 */
export type DialTarget = Parameters<Awaited<ReturnType<typeof createLibp2p>>['dial']>[0];

export class Libp2pNetwork extends EventEmitter {
  libp2p!: Awaited<ReturnType<typeof createLibp2p>>;
  private store: NeuronStore;
  private network: string;
  running = false;
  private startedAt: number | null = null;
  private peerId = '';
  private trackedPeers: Set<string> = new Set();
  private processedBlocks: Set<string> = new Set();
  /** Separate from processedBlocks — engine blocks use a different hash space + format. */
  private processedEngineBlocks: Set<string> = new Set();
  /** Shards this node subscribes to (own accounts + followed). */
  private subscribedEngineShards: Set<number> = new Set();
  /** accountIds allowed to reset the network (union across relays' /relay-info). */
  private operators: string[] = [];
  private processedVotes: Set<string> = new Set();
  private generation = 0;
  private watchedInboxes: Set<string> = new Set();
  private lockouts = new LockoutTable();
  /** Peer addrs, TTL-evicted on insert (PEER_ADDR_TTL_MS). */
  knownPeerAddrs: Map<string, PeerAddrEntry> = new Map();
  private rateLimiter = new PeerRateLimiter();
  private peerAddrTimer: ReturnType<typeof setInterval> | null = null;
  private relayPingTimer: ReturnType<typeof setInterval> | null = null;
  private relayInfoTimer: ReturnType<typeof setInterval> | null = null;
  private peerAddrBroadcastDebounce: ReturnType<typeof setTimeout> | null = null;
  private relayReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private relayRegossipTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * Every one-shot timer start() and its listeners schedule (startup retries,
   * staggered peer-addr broadcasts). stop() clears them all, so a stop()/start()
   * cycle cannot leave a previous run's callbacks firing into the next one.
   */
  private pendingTimeouts: Set<ReturnType<typeof setTimeout>> = new Set();
  /** Whether circuit-relay addresses are currently held (re-armed when lost). */
  private relayAddrsAvailable = false;
  /** Last proactive relay reconnect attempt — rate-limited to once per 5 s. */
  private lastRelayReconnectAttempt = 0;
  /** The same-origin relay's peer ID — to detect its disconnects. */
  private relayPeerId: string | null = null;
  /** Relay reconnect backoff; resets on success. */
  private relayReconnectBackoff = 2_000;
  /** Our smoke Hub address, included in peer-addrs broadcasts. */
  private smokeAddr = '';
  /** Relays the cap never evicts: the baked bootstraps, plus the same-origin relay once known. */
  private pinnedRelays: Set<string> = new Set(bakedBootstrapAddrs());
  /** Community relay registry (mirrors the IDB knownRelays store), capped. */
  private knownRelays = new KnownRelayTable(addr => this.pinnedRelays.has(addr));
  /** How many gossip-announced NEW relay addrs we will dial per window. */
  private newRelayDials = new DialBudget();

  constructor(network: string) {
    super();
    this.network = network;
    this.loadGeneration();
    this.store = new NeuronStore(network);
  }

  private get genKey(): string { return `neuronchain_generation_${this.network}`; }
  private loadGeneration(): void { try { this.generation = parseInt(localStorage.getItem(this.genKey) || '0', 10) || 0; } catch { this.generation = 0; } }
  private saveGeneration(): void { try { localStorage.setItem(this.genKey, String(this.generation)); } catch {} }

  getAccountVersionCounter(): number { return this.store.getAccountVersionCounter(); }
  getBlockVersionCounter(): number { return this.store.getBlockVersionCounter(); }
  getEngineBlockVersionCounter(): number { return this.store.getEngineBlockVersionCounter(); }

  /**
   * Whether a relay may go into the localStorage bootstrap cache or be
   * re-gossiped by us: confirmed or pinned only. That cache is a short FIFO
   * (LS_RELAY_CAP) read first by buildBootstrapList and reconnectCandidates, so
   * letting gossip candidates in would let a flood push every real relay out.
   */
  private isVouchable(r: KnownRelayRecord): boolean {
    return r.confirmedAt !== undefined || this.pinnedRelays.has(r.addr);
  }

  private async loadKnownRelaysFromDB(): Promise<void> {
    try {
      const records = await this.store.loadKnownRelays();
      const drop = this.knownRelays.load(records, Date.now());
      for (const addr of drop) await this.store.deleteKnownRelay(addr);
      for (const r of this.knownRelays.values()) if (this.isVouchable(r)) lsAddRelayAddr(r.addr);
    } catch { /* fresh DB */ }
  }

  /** Delete whatever the table's cap evicted from IDB and the localStorage cache. */
  private async persistRelayEvictions(): Promise<void> {
    for (const addr of this.knownRelays.drainEvicted()) {
      lsRemoveRelayAddr(addr);
      try { await this.store.deleteKnownRelay(addr); } catch { /* ignore */ }
    }
  }

  /** A relay we reached or chose ourselves — confirmed (see KnownRelayTable.upsert). */
  async upsertKnownRelay(addr: string, announcerPub: string, signingPub?: string, faceVerifyUrl?: string): Promise<void> {
    const record = this.knownRelays.upsert(addr, announcerPub, Date.now(), signingPub, faceVerifyUrl);
    if (!record) return;
    lsAddRelayAddr(addr);
    try { await this.store.putKnownRelay(record); } catch { /* ignore */ }
    await this.persistRelayEvictions();
    this.emit('relays:updated');
  }

  /** A relay answered — confirm it, clear its failure streak (see KnownRelayTable.markSeen). */
  recordRelaySeen(addr: string): void {
    const record = this.knownRelays.markSeen(addr, Date.now());
    if (!record) return;
    lsAddRelayAddr(addr);
    try { void this.store.putKnownRelay(record).catch(() => {}); } catch { /* ignore */ }
  }

  /**
   * A gossip-announced relay: filed as an unconfirmed candidate if new, and
   * dialled only within the new-address budget. A known address changes
   * nothing and is not re-dialled (the liveness check owns known relays).
   */
  private async offerAnnouncedRelay(addr: string, announcerPub: string): Promise<void> {
    const now = Date.now();
    const record = this.knownRelays.offerAnnounced(addr, announcerPub, now);
    if (!record) return;
    try { await this.store.putKnownRelay(record); } catch { /* ignore */ }
    await this.persistRelayEvictions();
    this.emit('relays:updated');
    this.emit('relay:discovered', addr);
    if (!this.newRelayDials.take(now)) return;
    try {
      await this.libp2p.dial(multiaddr(addr) as unknown as DialTarget);
      this.recordRelaySeen(addr);
    } catch { /* unreachable, skip */ }
  }

  /** Schedule a one-shot that stop() cancels. */
  private later(fn: () => void, ms: number): void {
    const t = setTimeout(() => { this.pendingTimeouts.delete(t); fn(); }, ms);
    this.pendingTimeouts.add(t);
  }

  async markRelayFailed(addr: string): Promise<void> {
    const result = this.knownRelays.markFailed(addr, Date.now());
    if (!result) return;
    if (result.evicted) {
      try { await this.store.deleteKnownRelay(addr); } catch { /* ignore */ }
      lsRemoveRelayAddr(addr);
      this.emit('relays:updated');
    } else {
      try { await this.store.putKnownRelay(result.record); } catch { /* ignore */ }
    }
  }

  getKnownRelays(): KnownRelayRecord[] {
    return this.knownRelays.list();
  }

  async publishRelayAnnouncement(addr: string, keys: { pub: string; priv: string; epub: string; epriv: string }): Promise<void> {
    if (!this.running) return;
    const peerId = relayPeerIdFromAddr(addr);
    if (!peerId) throw new Error('Address must include /p2p/<peerId> suffix');
    const { signData } = await import('../core/crypto');
    const timestamp = Date.now();
    const signature = await signData(relayAnnouncePayload(addr, timestamp), keys);
    this.publish(topicRelays(this.network), { addr, peerId, timestamp, pub: keys.pub, signature });
    await this.upsertKnownRelay(addr, keys.pub);
  }

  async start(): Promise<void> {
    if (this.running) return;

    await this.store.open();
    await this.loadKnownRelaysFromDB();

    const relayInfo = await fetchRelayInfo();
    if (!relayInfo) console.warn('[Libp2p] Could not fetch relay info - bootstrap will be skipped');
    // Catch up to the NETWORK's reset epoch (a device that missed a reset while
    // offline). Aggregated across relays.
    const status = await fetchNetworkStatus(relayInfo ?? undefined);
    this.operators = status.operators;
    const networkGeneration = status.generation;
    const action = generationAction(this.network, this.generation, networkGeneration);
    if (action === 'reset') {
      await this.applyReset(networkGeneration);
      // Emit, as the gossip and poll paths do: `applyReset` clears only IndexedDB;
      // cached content, the library and wallet keys are cleared by the app's handler.
      this.emit('generation:changed', true);
    } else if (action === 'snap-down') {
      console.warn(`[Libp2p] Local generation ${this.generation} > network ${networkGeneration} — snapping down (was dropping all inbound gossip)`);
      this.generation = networkGeneration;
      this.saveGeneration();
    }
    const bootstrapList = buildBootstrapList(relayInfo);

    // directPeers forces a gossipsub stream to the relay regardless of mesh
    // heuristics; without it no messages flow between browser peers.
    const gsDirectPeers = relayInfo ? [{
      id: peerIdFromString(relayInfo.peerId),
      addrs: [multiaddr(relayInfo.bootstrapAddr.replace(`/p2p/${relayInfo.peerId}`, ''))],
    }] : [];

    // Without these shims a client can SEND via a patched relay but never RECEIVE.
    // The ONLY application in the client (gossipsub-compat.ts guards re-entry).
    applyGossipsubCompat();

    this.libp2p = await createLibp2p({
      // libp2p ≥3.3's default browser gater denies /ws and private addrs — i.e.
      // the whole dev topology (0 connections). The browser already blocks
      // forbidden mixed content, so gate nothing here.
      connectionGater: { denyDialMultiaddr: () => false },
      addresses: {
        // '/p2p-circuit' makes the circuit-relay transport reserve a relay;
        // without it the node never gets a reachable address.
        listen: ['/p2p-circuit'],
      },
      transports: [
        // dialFilter uses matches(), not the default exactMatch, which rejects
        // the http-path multiaddrs used to proxy the relay.
        (() => {
          const factory = webSockets({ allowInsecureConnections: true } as Parameters<typeof webSockets>[0]);
          return (components: Parameters<typeof factory>[0]) => {
            const t = factory(components);
            (t as unknown as Record<string, unknown>).dialFilter =
              (mas: Parameters<typeof WsMatcher.matches>[0][]) =>
                mas.filter(ma => WsMatcher.matches(ma) || WssMatcher.matches(ma));
            return t;
          };
        })(),
        // Without this, @libp2p/webrtc defaults to Google/Twilio/Cloudflare/Mozilla STUN.
        webRTC({ rtcConfiguration: { iceServers: stunServersFromBootstrap(bakedBootstrapAddrs()) } }),
        circuitRelayTransport(),
      ],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      peerDiscovery: [
        bootstrap({ list: bootstrapList, timeout: 3000 }),
      ],
      services: {
        pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false, directPeers: gsDirectPeers, runOnLimitedConnection: true, directConnectTicks: 10 }) as unknown as () => unknown,
        dht: kadDHT({ clientMode: true }),
        identify: identify(),
        ping: ping(),
      },
    });

    this.peerId = this.libp2p.peerId.toString();
    this.relayPeerId = relayInfo?.peerId ?? null;

    this.libp2p.addEventListener('peer:connect', (evt) => {
      const id = evt.detail.toString();
      if (!this.trackedPeers.has(id)) {
        this.trackedPeers.add(id);
        this.emit('peer:connected', id);
      }
      if (id === this.relayPeerId) {
        this.relayReconnectBackoff = 2_000;
        if (this.relayReconnectTimer) { clearTimeout(this.relayReconnectTimer); this.relayReconnectTimer = null; }
      }
    });
    this.libp2p.addEventListener('peer:disconnect', (evt) => {
      const id = evt.detail.toString();
      this.trackedPeers.delete(id);
      this.emit('peer:disconnected', id);
      if (id === this.relayPeerId) {
        console.warn('[Libp2p] Relay peer disconnected — reconnecting');
        this.scheduleRelayReconnect();
      }
    });

    await this.libp2p.start();

    const pubsub = this.libp2p.services.pubsub as unknown as GossipSub;
    for (const topic of startupTopics(this.network)) pubsub.subscribe(topic);
    // Per-shard topics: whatever subscribeEngineShard() accumulated before start.
    for (const shard of this.subscribedEngineShards) {
      for (const topic of engineShardTopics(this.network, shard)) pubsub.subscribe(topic);
    }

    pubsub.addEventListener('message', (evt) => {
      const msg = evt.detail as { topic: string; data: Uint8Array; from?: { toString(): string } };
      const fromPeer: string = msg.from?.toString() ?? '';
      this.handleMessage(msg.topic, msg.data, fromPeer).catch(console.error);
    });

    // A new subscriber to peer-addrs is a joining node: re-broadcast now rather
    // than at the next tick. Fires even without a direct connection to it.
    pubsub.addEventListener('subscription-change', (evt: Event) => {
      const detail = (evt as CustomEvent<{ subscriptions: Array<{ topic: string; subscribe: boolean }> }>).detail;
      const interested = detail?.subscriptions?.some(
        s => s.topic === topicPeerAddrs(this.network) && s.subscribe
      );
      if (interested) {
        this.scheduleBroadcastPeerAddrs(500);
      }
    });

    this.running = true;
    this.startedAt = Date.now();
    this.emit('network:started', this.peerId);

    this.libp2p.addEventListener('self:peer:update', () => this.scheduleBroadcastPeerAddrs(500));

    // Staggered re-broadcasts: GossipSub streams take 2-8 s to form.
    this.libp2p.addEventListener('peer:connect', () => {
      this.later(() => this.broadcastPeerAddrs(), 2_000);
      this.later(() => this.broadcastPeerAddrs(), 6_000);
      this.later(() => this.broadcastPeerAddrs(), 16_000);
    });

    this.peerAddrTimer = setInterval(() => this.broadcastPeerAddrs(), 15_000);

    // Refresh operators + reset epoch every 2 min: picks up newly elected
    // operators and converges if we missed a reset gossip.
    this.relayInfoTimer = setInterval(async () => {
      const info = await fetchRelayInfo(1, 0);
      const status = await fetchNetworkStatus(info ?? undefined);
      this.operators = status.operators;
      if (generationAction(this.network, this.generation, status.generation) === 'reset') {
        await this.applyReset(status.generation);
        this.emit('generation:changed', true);
      }
    }, 120_000);

    // Ping WebSocket (relay) peers every 10 s: NATs drop idle connections after
    // 20-30 s. WebRTC peers are excluded by the /ws filter.
    const pingService = (this.libp2p.services as Record<string, unknown>).ping as
      { ping: (peer: unknown) => Promise<number> } | undefined;
    this.relayPingTimer = setInterval(() => {
      if (!this.running || !pingService) return;
      for (const conn of this.libp2p.getConnections()) {
        if (conn.remoteAddr.toString().includes('/ws')) {
          pingService.ping(conn.remotePeer).catch(() => {});
        }
      }
    }, 10_000);

    // fetchRelayInfo exhausted its retries (relay still starting, e.g. right
    // after a reset): one more attempt 3 s in.
    if (!relayInfo) {
      this.later(async () => {
        if (!this.running) return;
        const info = await fetchRelayInfo(3, 2000);
        if (info) {
          try {
            await this.libp2p.dial(multiaddr(info.bootstrapAddr) as unknown as DialTarget);
            lsAddRelayAddr(info.bootstrapAddr);
          } catch { /* ignore - bootstrap will retry automatically */ }
        }
      }, 3000);
    } else {
      this.pinnedRelays.add(relayInfo.bootstrapAddr);
      lsAddRelayAddr(relayInfo.bootstrapAddr);
    }

    // Dial known community relays and gossip them to new peers. The table is
    // capped (MAX_KNOWN_RELAYS, at most MAX_CANDIDATE_RELAYS of them unconfirmed),
    // so this loop is too; a dial that connects confirms a candidate.
    this.later(async () => {
      if (!this.running) return;
      const primaryAddr = relayInfo?.bootstrapAddr;
      for (const r of this.knownRelays.list()) {
        if (r.addr === primaryAddr) continue;
        try {
          await this.libp2p.dial(multiaddr(r.addr) as unknown as DialTarget);
          this.recordRelaySeen(r.addr);
        } catch { /* unreachable at startup */ }
      }
      if (relayInfo) {
        this.publish(topicRelays(this.network), { addr: relayInfo.bootstrapAddr, peerId: relayInfo.peerId, timestamp: Date.now(), pub: '', signature: '', signingPub: relayInfo.signingPub || '', faceVerifyUrl: relayInfo.faceVerifyUrl || '' });
        await this.upsertKnownRelay(relayInfo.bootstrapAddr, '', relayInfo.signingPub, relayInfo.faceVerifyUrl);
      }
      for (const addr of bakedBootstrapAddrs()) {
        if (relayPeerIdFromAddr(addr)) await this.upsertKnownRelay(addr, '');
      }
      // Forward only what we vouch for (confirmed or pinned): re-gossiping
      // unconfirmed candidates would let one announcement echo network-wide.
      for (const r of this.knownRelays.values()) {
        if (!this.isVouchable(r)) continue;
        this.publish(topicRelays(this.network), { addr: r.addr, peerId: r.peerId, timestamp: r.lastSeen, pub: r.announcerPub, signature: '', signingPub: r.signingPub || '', faceVerifyUrl: r.faceVerifyUrl || '' });
      }
    }, 5000);

    // Re-gossip community relays every 20 min for late joiners.
    this.relayRegossipTimer = setInterval(() => {
      if (!this.running) return;
      for (const r of this.knownRelays.values()) {
        if (!this.isVouchable(r)) continue;
        this.publish(topicRelays(this.network), { addr: r.addr, peerId: r.peerId, timestamp: r.lastSeen, pub: r.announcerPub, signature: '' });
      }
    }, 20 * 60 * 1000);
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.relayAddrsAvailable = false;
    this.relayPeerId = null;
    this.relayReconnectBackoff = 2_000;
    if (this.peerAddrTimer) { clearInterval(this.peerAddrTimer); this.peerAddrTimer = null; }
    if (this.relayPingTimer) { clearInterval(this.relayPingTimer); this.relayPingTimer = null; }
    if (this.relayInfoTimer) { clearInterval(this.relayInfoTimer); this.relayInfoTimer = null; }
    if (this.peerAddrBroadcastDebounce) { clearTimeout(this.peerAddrBroadcastDebounce); this.peerAddrBroadcastDebounce = null; }
    if (this.relayReconnectTimer) { clearTimeout(this.relayReconnectTimer); this.relayReconnectTimer = null; }
    if (this.relayRegossipTimer) { clearInterval(this.relayRegossipTimer); this.relayRegossipTimer = null; }
    for (const t of this.pendingTimeouts) clearTimeout(t);
    this.pendingTimeouts.clear();
    await this.libp2p?.stop();
    this.trackedPeers.clear();
    this.emit('network:stopped');
  }

  private scheduleBroadcastPeerAddrs(delayMs: number): void {
    if (!this.running) return;
    if (this.peerAddrBroadcastDebounce) return; // already scheduled
    this.peerAddrBroadcastDebounce = setTimeout(() => {
      this.peerAddrBroadcastDebounce = null;
      this.broadcastPeerAddrs();
    }, delayMs);
  }

  /** Set our smoke Hub address so it is included in peer-addrs broadcasts. */
  setSmokeAddr(addr: string): void {
    this.smokeAddr = addr;
    if (this.running) this.scheduleBroadcastPeerAddrs(200);
  }

  private tryRelayReconnect(): void {
    const now = Date.now();
    if (now - this.lastRelayReconnectAttempt < 5_000) return;
    this.lastRelayReconnectAttempt = now;
    for (const addr of reconnectCandidates(lsLoadRelayAddrs(), this.knownRelays.addrs())) {
      try { this.libp2p.dial(multiaddr(addr) as unknown as DialTarget).catch(() => {}); } catch { /* ignore */ }
    }
  }

  /** Reconnect to a relay with exponential backoff after the relay peer disconnects. */
  private scheduleRelayReconnect(): void {
    if (!this.running) return;
    if (this.relayReconnectTimer) return; // already scheduled
    this.relayReconnectTimer = setTimeout(async () => {
      this.relayReconnectTimer = null;
      if (!this.running) return;
      const addrs = reconnectCandidates(lsLoadRelayAddrs(), this.knownRelays.addrs());
      let connected = false;
      for (const addr of addrs) {
        try { await this.libp2p.dial(multiaddr(addr) as unknown as DialTarget); connected = true; break; } catch { /* try next */ }
      }
      if (!connected) {
        this.relayReconnectBackoff = Math.min(this.relayReconnectBackoff * 2, 30_000);
        this.scheduleRelayReconnect();
      }
    }, this.relayReconnectBackoff);
  }

  private broadcastPeerAddrs(): void {
    if (!this.running) return;
    const all = (this.libp2p?.getMultiaddrs?.() ?? []).map(ma => ma.toString());
    const addrs = all.filter(a => a.includes('p2p-circuit'));
    if (addrs.length === 0) {
      console.warn('[Libp2p] No circuit-relay addrs yet - relay reservation may not have completed');
      // Re-arm relay:addresses-ready for when the relay comes back.
      this.relayAddrsAvailable = false;
      this.tryRelayReconnect();
      return;
    }
    const msg: Record<string, unknown> = { peerId: this.peerId, addrs };
    if (this.smokeAddr) msg.smokeAddr = this.smokeAddr;
    this.publish(topicPeerAddrs(this.network), msg);
    if (!this.relayAddrsAvailable) {
      this.relayAddrsAvailable = true;
      this.emit('relay:addresses-ready');
    }
  }

  private async handleMessage(topic: string, data: Uint8Array, fromPeer = ''): Promise<void> {
    if (fromPeer && !this.rateLimiter.consume(fromPeer, Date.now())) return;
    switch (classifyTopic(this.network, topic)) {
      case 'generation': {
        const generation = acceptReset(decode<ResetMessage>(data), {
          network: this.network, generation: this.generation, operators: this.operators, now: Date.now(),
        });
        if (generation === null) return;
        await this.applyReset(generation);
        this.emit('generation:changed', true);
        return;
      }

      // Legacy block synapses are IGNORED: nothing honest publishes there and the
      // engine rejects every legacy block, while persisting them let any peer grow
      // the `blocks` store without bound (ARCHITECTURE §13 S24).
      case 'legacy-blocks':
        return;

      case 'engine-blocks': {
        const block = parseEngineBlockMessage(decode<{ blockHex?: string; _gen?: number }>(data), this.generation);
        if (!block) return;
        if (this.processedEngineBlocks.has(block.hash)) return;
        this.processedEngineBlocks.add(block.hash);
        capSet(this.processedEngineBlocks);
        await this.saveEngineBlock(block);
        this.emit('engineblock:received', block);
        return;
      }

      // A peer requests an account's chain tail; serve what we hold.
      case 'engine-delta-req': {
        const req = parseDeltaRequest(decode<{ accountId?: string; haveIndex?: number; shard?: number }>(data));
        if (req) await this.serveEngineDelta(req.accountId, req.haveIndex, req.shard);
        return;
      }

      case 'engine-conflict': {
        const pair = parseConflictMessage(decode<{ a?: string; b?: string }>(data));
        if (pair) this.emit('engineconflict:received', pair);
        return;
      }

      case 'engine-vote': {
        const vote = decode<Partial<CommitteeVote>>(data);
        if (isCommitteeVoteMessage(vote)) this.emit('enginevote:received', vote);
        return;
      }

      case 'votes': {
        const raw = decode<Record<string, unknown>>(data);
        const key = legacyVoteKey(raw);
        if (key && !this.processedVotes.has(key)) {
          this.processedVotes.add(key);
          capSet(this.processedVotes);
          this.emit('vote:received', raw as unknown as Vote);
        }
        return;
      }

      case 'accounts': {
        const acc = decode<Record<string, unknown>>(data);
        if (!isStorableAccountGossip(acc, this.generation)) return;
        // Unsigned gossip must not overwrite an existing account's signed record.
        if (!acc._sig) {
          const existing = await this.store.getAccount(String(acc.pub));
          if (existing && existing._sig) return;
        }
        await this.store.putAccount(acc);
        this.emit('account:synced', acc);
        return;
      }

      case 'inbox': {
        const sig = decode<{ sender?: string; blockHash?: string; amount?: number; timestamp?: number; signature?: string }>(data);
        if (isInboxSignal(sig)) this.emit('inbox:signal', sig);
        return;
      }

      case 'storage-receipts': {
        const receipt = decode<Record<string, unknown>>(data);
        if (isStorageReceipt(receipt)) this.emit('storage:receipt', receipt);
        return;
      }

      case 'storage-cache-requests': {
        const req = decode<Record<string, unknown>>(data);
        if (isCacheRequest(req)) this.emit('storage:cache-request', req);
        return;
      }

      case 'storage-delete-requests': {
        const req = decode<Record<string, unknown>>(data);
        if (isDeleteRequest(req)) this.emit('storage:delete-request', req);
        return;
      }

      case 'storage-replace-requests': {
        const req = decode<Record<string, unknown>>(data);
        if (isReplaceRequest(req)) this.emit('storage:replace-request', req);
        return;
      }

      case 'files': {
        const ann = decode<Record<string, unknown>>(data);
        if (isFileAnnouncement(ann)) this.emit('file:announced', ann);
        return;
      }

      case 'lockouts': {
        const notice = decode<LockoutNotice>(data);
        if (!isFreshLockoutNotice(notice, Date.now())) return;
        if (!(await isSignedLockoutNotice(notice))) return;
        if (this.lockouts.offer(notice)) this.emit('lockout:received', notice);
        return;
      }

      case 'peer-addrs': {
        const msg = parsePeerAddrs(decode<{ peerId?: string; addrs?: string[]; smokeAddr?: string }>(data), this.peerId);
        if (!msg) return;
        upsertPeerAddrs(this.knownPeerAddrs, msg.peerId, msg.addrs, Date.now());
        this.emit('peer:addrs', msg);
        return;
      }

      // Community relay announcements — signed ones must be fresh; any accepted
      // address is only a CANDIDATE until we reach it, and new ones are dialled
      // within a budget. Address only: see acceptRelayAnnouncement (SCREENING.md §15).
      case 'relays': {
        const ann = await acceptRelayAnnouncement(decode<RelayAnnouncement>(data));
        if (!ann) return;
        await this.offerAnnouncedRelay(ann.addr, ann.announcerPub);
        return;
      }

      default:
        return;
    }
  }

  publishBlock(block: AccountBlock): void {
    if (!this.running) return;
    this.processedBlocks.add(block.hash);
    capSet(this.processedBlocks);
    const data = serializeLegacyBlock(block);
    data._gen = this.generation;
    const topic = topicBlocks(this.network, getSynapseIndex(block.accountPub));
    this.publish(topic, data);
    this.store.putBlock(block);
  }

  /**
   * Subscribe to a shard's engine-block, delta-req, conflict and vote topics
   * (idempotent). Own accounts' shards, plus on demand for accounts we follow.
   */
  subscribeEngineShard(shard: number): void {
    if (this.subscribedEngineShards.has(shard)) return;
    this.subscribedEngineShards.add(shard);
    if (!this.running) return; // start() subscribes the accumulated set
    const pubsub = this.libp2p.services.pubsub as unknown as GossipSub;
    for (const topic of engineShardTopics(this.network, shard)) pubsub.subscribe(topic);
  }

  /** Gossip an engine block (hex) on its shard topic and persist it. */
  publishEngineBlock(block: EngineBlock): void {
    if (!this.running) return;
    this.processedEngineBlocks.add(block.hash);
    capSet(this.processedEngineBlocks);
    this.publish(topicEngineBlocks(this.network, block.shard), { blockHex: bytesToHex(encodeBlock(block)), _gen: this.generation });
    this.saveEngineBlock(block).catch(() => {});
  }

  /** Gossip double-spend evidence (two conflicting blocks) on the equivocator's shard. */
  publishEngineConflict(shard: number, a: EngineBlock, b: EngineBlock): void {
    if (!this.running) return;
    this.publish(topicEngineConflict(this.network, shard), { a: bytesToHex(encodeBlock(a)), b: bytesToHex(encodeBlock(b)) });
  }

  /** Gossip a committee finality vote on its block's shard. */
  publishEngineVote(vote: CommitteeVote): void {
    if (!this.running) return;
    this.publish(topicEngineVote(this.network, vote.shard), vote as unknown as Record<string, unknown>);
  }

  publishVote(vote: Vote): void {
    if (!this.running) return;
    const key = `${vote.blockHash}:${vote.voterPub}`;
    this.processedVotes.add(key);
    capSet(this.processedVotes);
    this.publish(topicVotes(this.network), {
      blockHash: vote.blockHash, voterPub: vote.voterPub,
      approve: vote.approve, stake: vote.stake,
      timestamp: vote.timestamp, signature: vote.signature,
      chainHeadHash: vote.chainHeadHash || '',
    });
  }

  publishLockout(notice: LockoutNotice): void {
    if (!this.running) return;
    this.lockouts.set(notice);
    this.publish(topicLockouts(this.network), notice);
  }

  /** Is this account under an active decentralised lockout? */
  isLockedOut(accountPub: string): boolean {
    return this.lockouts.isLockedOut(accountPub, Date.now());
  }

  publishInboxSignal(recipientPub: string, senderPub: string, blockHash: string, amount: number, signature?: string): void {
    if (!this.running) return;
    const pubShort = recipientPub.slice(0, 16);
    this.publish(topicInbox(this.network, pubShort), { sender: senderPub, blockHash, amount, timestamp: Date.now(), signature: signature || '' });
  }

  watchInbox(recipientPub: string, callback: (signal: { sender: string; blockHash: string; amount: number; timestamp: number; signature?: string }) => void): void {
    if (this.watchedInboxes.has(recipientPub)) return;
    this.watchedInboxes.add(recipientPub);
    const pubShort = recipientPub.slice(0, 16);
    const topic = topicInbox(this.network, pubShort);
    if (this.running) {
      (this.libp2p.services.pubsub as unknown as GossipSub).subscribe(topic);
    }
    this.on('inbox:signal', (sig: unknown) => {
      const s = sig as { sender?: string; blockHash?: string; amount?: number; timestamp?: number; signature?: string };
      if (s.sender && s.blockHash) callback({ sender: s.sender, blockHash: s.blockHash, amount: s.amount ?? 0, timestamp: s.timestamp ?? 0, signature: s.signature });
    });
  }

  saveAccount(pub: string, account: Record<string, unknown>): void {
    if (!this.running) return;
    // Never persist or gossip the plaintext face descriptor.
    const { faceDescriptor: _fd, ...clean } = account as Record<string, unknown> & { faceDescriptor?: unknown };
    const data = this.store.putOwnAccount(clean, this.generation);
    this.publish(topicAccounts(this.network), data);
  }

  /**
   * Cache a foreign account record obtained by on-demand resolution. Local only:
   * no publish (not ours) and no version stamp (the record keeps its owner's `_version`).
   */
  async cacheAccount(record: Record<string, unknown>): Promise<void> {
    if (!this.running || !record.pub) return;
    const { faceDescriptor: _fd, ...clean } = record as Record<string, unknown> & { faceDescriptor?: unknown };
    await this.store.putAccount({ ...clean, _gen: this.generation }).catch(() => {});
  }

  saveContract(id: string, contract: Record<string, unknown>): void {
    if (!this.running) return;
    this.store.putContract(id, contract);
  }

  /**
   * Relay HTTP bases for the blob path: known relays + baked bootstraps + ''
   * (same-origin). Mirrors node.relayResolveBases, which this layer cannot reach.
   */
  private relayBases(): string[] {
    const addrs = new Set<string>();
    for (const r of this.getKnownRelays()) if (r.addr) addrs.add(r.addr);
    for (const a of bakedBootstrapAddrs()) addrs.add(a);
    const bases = new Set<string>(['']);
    for (const a of addrs) bases.add(relayHttpBase(a));
    return [...bases];
  }

  saveKeyBlob(pub: string, blob: Record<string, unknown>): Promise<void> {
    const entry = { ...blob, pub };
    const stored = this.store.putKeyBlob(entry);
    // Targeted POST to the relays — NEVER gossip (G3). Best-effort; the next
    // update retries any relay that missed this one.
    void storeKeyBlobOnRelays(this.relayBases(), entry, this.network).catch(() => {});
    return stored;
  }

  loadKeyBlob(pub: string): Promise<Record<string, unknown> | null> {
    return this.store.loadKeyBlob(pub);
  }

  async findKeyBlobByUsername(username: string, timeoutMs = 6000): Promise<Record<string, unknown> | null> {
    const local = await this.store.newestKeyBlobByUsername(username);
    if (local) return local;

    // Then a targeted GET from the relays.
    const blob = await fetchKeyBlobFromRelays(this.relayBases(), { username }, this.network, timeoutMs);
    if (blob?.pub) {
      // Cache so the recovery flow's later loadKeyBlob(pub) stays local.
      await this.store.putKeyBlob(blob);
    }
    return blob;
  }

  loadAccount(pub: string): Promise<Record<string, unknown> | null> {
    return this.store.loadAccount(pub, this.generation);
  }

  loadAccounts(): Promise<Map<string, Record<string, unknown>>> {
    return this.store.loadAccounts(this.generation);
  }

  /** Accounts written after `sinceVersion` (exclusive), via the byVersion index — O(changed). */
  loadChangedAccounts(sinceVersion: number): Promise<Map<string, Record<string, unknown>>> {
    return this.store.loadChangedAccounts(sinceVersion, this.generation);
  }

  /** Blocks written after `sinceVersion` (exclusive), via the byBlockVersion index — O(new). */
  loadBlocksSince(sinceVersion: number): Promise<AccountBlock[]> { return this.store.loadBlocksSince(sinceVersion); }
  loadAccountChains(): Promise<Map<string, AccountBlock[]>> { return this.store.loadAccountChains(); }
  loadAccountChain(accountPub: string): Promise<AccountBlock[]> { return this.store.loadAccountChain(accountPub); }
  loadContracts(): Promise<Map<string, Record<string, unknown>>> { return this.store.loadContracts(); }

  saveTrackedCid(record: TrackedCidRecord): Promise<void> { return this.store.saveTrackedCid(record); }
  loadTrackedCids(): Promise<TrackedCidRecord[]> { return this.store.loadTrackedCids(); }
  deleteTrackedCid(cid: string): Promise<void> { return this.store.deleteTrackedCid(cid); }

  publishGeneration(): void {
    if (this.generation > 0) {
      this.publish(topicGeneration(this.network), { generation: this.generation });
    }
  }

  /**
   * Reset: always wipes THIS device; only an operator also publishes a
   * network-wide reset (new generation). Returns true if network-wide.
   *
   * CRITICAL: bump the generation ONLY for an operator. A non-operator above
   * everyone else silently drops every inbound message — a permanent one-way
   * partition. A non-operator reset is a local wipe at the CURRENT generation.
   */
  async clearAll(engineOperator?: { pub: string; priv: string }): Promise<boolean> {
    if (this.network !== 'testnet') { console.warn('[Libp2p] Reset is testnet-only — ignored'); return false; }
    const authorized = !!engineOperator && this.operators.includes(engineOperator.pub);
    if (!authorized) {
      console.warn('[Libp2p] Not an operator — clearing THIS device only (network untouched)');
      await this.applyReset(this.generation);  // local wipe, generation unchanged
      return false;
    }
    this.generation++;
    this.saveGeneration();

    const resetAt = Date.now();
    const payload: Record<string, unknown> = { generation: this.generation, resetAt };
    if (engineOperator) {
      payload.operatorPub = engineOperator.pub;
      payload.signature = engineSign(resetPayload(this.generation, resetAt), engineOperator.priv);
    }
    this.publish(topicGeneration(this.network), payload);
    await this.applyReset(this.generation);
    return true;
  }

  /**
   * Wipe ALL IndexedDB state (key-blobs too) and adopt `generation` — the one
   * reset path for clearAll, a gossiped operator reset, and the startup/poll catch-up.
   */
  private async applyReset(generation: number): Promise<void> {
    this.generation = generation;
    this.saveGeneration();
    await this.store.clearForReset();
    this.processedEngineBlocks.clear();
    this.processedBlocks.clear();
    this.processedVotes.clear();
  }

  private publish(topic: string, obj: unknown): void {
    if (!this.running) return;
    const pubsub = this.libp2p.services.pubsub as unknown as GossipSub;
    pubsub.publish(topic, encode(obj)).then(() => { /* ok */ }).catch((e: unknown) => {
      // "not enough peers" is expected when offline.
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes('not enough peers') && !msg.includes('no peers')) {
        console.warn('[Libp2p] publish error:', msg);
      }
    });
  }

  /** Re-allow an orphaned engine block to be reprocessed. */
  forgetEngineBlock(hash: string): void {
    this.processedEngineBlocks.delete(hash);
  }

  /** Persist an engine block (hex-encoded) to IDB; the store owns the _engVersion watermark. */
  saveEngineBlock(block: EngineBlock): Promise<void> { return this.store.saveEngineBlock(block); }

  /** All persisted engine blocks, decoded, sorted by (accountId, index) so opens precede dependents. */
  loadAllEngineBlocks(): Promise<EngineBlock[]> { return this.store.loadAllEngineBlocks(); }

  /** Engine blocks written after `sinceVersion` (exclusive) — O(new), via byEngVersion index. */
  loadEngineBlocksSince(sinceVersion: number): Promise<EngineBlock[]> { return this.store.loadEngineBlocksSince(sinceVersion); }

  /** Ask the shard's holders for an account's blocks after `haveIndex`. */
  requestEngineDelta(accountId: string, haveIndex: number, shard: number): void {
    if (!this.running) return;
    this.publish(topicEngineDeltaReq(this.network, shard), { accountId, haveIndex, shard });
  }

  /** Serve a delta request: re-broadcast held blocks of `accountId` after `haveIndex`, in order. */
  async serveEngineDelta(accountId: string, haveIndex: number, shard: number): Promise<void> {
    if (!this.running) return;
    const hexes = await this.store.engineBlockHexAfter(accountId, haveIndex);
    for (const blockHex of hexes) this.publish(topicEngineBlocks(this.network, shard), { blockHex, _gen: this.generation });
  }

  publishStorageReceipt(receipt: Record<string, unknown>): void {
    if (!this.running) return;
    this.publish(topicStorageReceipts(this.network), receipt);
  }

  watchStorageReceipts(callback: (receipt: Record<string, unknown>) => void): void {
    this.on('storage:receipt', callback as (data: unknown) => void);
  }

  publishCacheRequest(request: Record<string, unknown>): void {
    if (!this.running) return;
    this.publish(topicStorageCacheRequests(this.network), request);
  }

  watchCacheRequests(callback: (request: Record<string, unknown>) => void): void {
    this.on('storage:cache-request', callback as (data: unknown) => void);
  }

  publishDeleteRequest(request: Record<string, unknown>): void {
    if (!this.running) return;
    this.publish(topicStorageDeleteRequests(this.network), request);
  }

  watchDeleteRequests(callback: (request: Record<string, unknown>) => void): void {
    this.on('storage:delete-request', callback as (data: unknown) => void);
  }

  publishReplaceRequest(request: Record<string, unknown>): void {
    if (!this.running) return;
    this.publish(topicStorageReplaceRequests(this.network), request);
  }

  watchReplaceRequests(callback: (request: Record<string, unknown>) => void): void {
    this.on('storage:replace-request', callback as (data: unknown) => void);
  }

  publishFileAnnouncement(ann: Record<string, unknown>): void {
    if (!this.running) return;
    this.publish(topicFileAnnouncements(this.network), ann);
  }

  watchFileAnnouncements(callback: (ann: Record<string, unknown>) => void): void {
    this.on('file:announced', callback as (data: unknown) => void);
  }

  saveFileIndexRecord(record: FileIndexRecord): Promise<void> { return this.store.saveFileIndexRecord(record); }
  loadFileIndex(): Promise<FileIndexRecord[]> { return this.store.loadFileIndex(); }
  deleteFileIndexRecord(cid: string): Promise<void> { return this.store.deleteFileIndexRecord(cid); }

  getStats(): NetworkStats {
    return { peerId: this.peerId, peerCount: this.trackedPeers.size, isRunning: this.running, synapses: NUM_SYNAPSES, startedAt: this.startedAt };
  }

  isRunning(): boolean { return this.running; }
}
