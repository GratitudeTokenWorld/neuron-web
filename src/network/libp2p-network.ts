/**
 * libp2p P2P network layer: GossipSub topics (ARCHITECTURE.md §6.1), IndexedDB
 * persistence, WebRTC + circuit-relay-v2 between browsers, WebSockets to the
 * bootstrap relays. kadDHT runs client-mode only and is unused for content.
 * Relays forward gossip and archive what they verify (SUPERNODE.md).
 *
 * This class is the façade: it owns the libp2p node, timers and gossip state.
 * The rules live in ./p2p/ — topics, gossip acceptance, the known-relay
 * table, the bounded caches, relay discovery and the IndexedDB store.
 */

import { createLibp2p } from 'libp2p';
import type { StoredStart } from './node/chain-starts';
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
import { multiaddr } from '@multiformats/multiaddr';
import { GossipSub } from '@chainsafe/libp2p-gossipsub';

import { EventEmitter } from '../core/events';
// Engine blocks carry bigints, so they cannot travel as plain JSON: they go as
// hex via the bigint-safe codec.
import { encodeBlock, verifyBlock, type Block as EngineBlock } from '../engine/core/block';
import { encodeBlockMessage, encodeBlockPair } from '../engine/core/block-codec';
import { sign as engineSign } from '../engine/core/keys';
import { signKeyBlob } from '../engine/core/key-blob-sig';
import type { CommitteeVote } from '../engine/consensus/finality';

import {
  classifyTopic, startupTopics, engineShardTopics,
  topicAccounts, topicInbox, topicGeneration,
  topicRelays, topicFileAnnouncements, topicEngineBlocks, topicEngineDeltaReq,
  topicEngineConflict, topicEngineVote,
} from './p2p/topics';
import {
  encode, decode, acceptReset, resetPayload, decodeEngineBlockMessage, parseDeltaRequest,
  parseConflictMessage, isCommitteeVoteMessage, isStorableAccountGossip,
  isInboxSignal, relayAnnouncePayload, acceptRelayAnnouncement,
  type ResetMessage, type RelayAnnouncement,
} from './p2p/gossip';
import {
  KnownRelayTable, DialBudget, relayPeerIdFromAddr, reconnectCandidates,
  lsLoadRelayAddrs, lsAddRelayAddr, lsRemoveRelayAddr, type KnownRelayRecord,
} from './p2p/known-relays';
import { capSet, PeerRateLimiter } from './p2p/bounded';
import {
  fetchRelayInfo, fetchNetworkStatus, buildBootstrapList, bakedBootstrapAddrs, generationAction, denyDial, askRelays, serverRelayView, OWN_ORIGIN,
} from './p2p/relay-info';
import { NeuronStore } from './p2p/store';
import type { NodeRecords, TrackedCidRecord, FileIndexRecord } from './node-records';
import { kv } from './kv';
import { signData } from '../core/crypto';

export { bakedBootstrapAddrs, peerIdFromMultiaddr } from './p2p/relay-info';
export type { FileIndexRecord } from './node-records';

let recordsFor: (network: string) => NodeRecords = (network) => new NeuronStore(network);

/** Where nodes built after this keep their records; IndexedDB by default. A server sets it before building its node. */
export function useNodeRecords(factory: (network: string) => NodeRecords): void { recordsFor = factory; }

let serverTransport = false;

/** The network was reset and a server's records were not: only its operator can answer that. */
export class ServerResetError extends Error {}

/**
 * For nodes started after this: a server (storage-node/). Its relays are the baked list (set from its configuration),
 * each kept connected; WebSockets only, with no circuit reservation and no libp2p WebRTC, which nothing uses to
 * reach a server and whose native code must not stop it. The browser's start is unchanged.
 */
export function useServerTransport(on = true): void { serverTransport = on; }

/**
 * How often this node checks it still holds a circuit-relay reservation — the
 * watchdog that re-dials a relay when it has none, and re-arms
 * `relay:addresses-ready`. Local only: nothing is published (DECISIONS.md D8).
 */
const CIRCUIT_CHECK_MS = 15_000;
/** How often a home relay that is not connected is dialled again. */
const HOME_RELAY_REDIAL_MS = 10_000;
/** How often shards whose time is over are looked for. */
const SHARD_SWEEP_MS = 60_000;

export interface NetworkStats {
  peerId: string;
  peerCount: number;
  isRunning: boolean;
  startedAt: number | null;
}

/**
 * What `libp2p.dial` takes. Our `multiaddr()` is @multiformats/multiaddr v12;
 * libp2p's nested v13 differs only in the type of `bytes`' buffer and shares the
 * runtime brand symbol, so a v12 Multiaddr is cast to this at each dial.
 */
export type DialTarget = Parameters<Awaited<ReturnType<typeof createLibp2p>>['dial']>[0];

export class Libp2pNetwork extends EventEmitter {
  libp2p!: Awaited<ReturnType<typeof createLibp2p>>;
  private store: NodeRecords;
  private network: string;
  running = false;
  private startedAt: number | null = null;
  private peerId = '';
  private trackedPeers: Set<string> = new Set();
  private processedEngineBlocks: Set<string> = new Set();
  private blockFilter: (block: EngineBlock) => boolean = () => true;
  /** Shards heard for good: own accounts and own devices. */
  private subscribedEngineShards: Set<number> = new Set();
  /** Shards of others → heard until then. Never one of the above; an entry leaves by the sweep. */
  private watchedEngineShards: Map<number, number> = new Map();
  private shardSweepTimer: ReturnType<typeof setInterval> | null = null;
  /** accountIds allowed to reset the network (union across relays' /relay-info). */
  private operators: string[] = [];
  private generation = 0;
  /** Started under useServerTransport. */
  private server = false;
  private watchedInboxes: Set<string> = new Set();
  private rateLimiter = new PeerRateLimiter();
  private circuitCheckTimer: ReturnType<typeof setInterval> | null = null;
  private relayPingTimer: ReturnType<typeof setInterval> | null = null;
  private relayInfoTimer: ReturnType<typeof setInterval> | null = null;
  /** The relay a browser started from, or all of a server's: kept connected. */
  private homeRelays: { peerId: string; addr: string }[] = [];
  private homeRelayTimer: ReturnType<typeof setInterval> | null = null;
  private relayReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private relayRegossipTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * Every one-shot timer start() and its listeners schedule (startup retries,
   * the relay dial). stop() clears them all, so a stop()/start()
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
    this.store = recordsFor(network);
  }

  private get genKey(): string { return `neuronchain_generation_${this.network}`; }
  private loadGeneration(): void { try { this.generation = parseInt(kv().get(this.genKey) || '0', 10) || 0; } catch { this.generation = 0; } }
  private saveGeneration(): void { try { kv().set(this.genKey, String(this.generation)); } catch {} }

  getAccountVersionCounter(): number { return this.store.getAccountVersionCounter(); }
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
    const timestamp = Date.now();
    const signature = await signData(relayAnnouncePayload(addr, timestamp), keys);
    this.publish(topicRelays(this.network), { addr, peerId, timestamp, pub: keys.pub, signature });
    await this.upsertKnownRelay(addr, keys.pub);
  }

  async start(): Promise<void> {
    if (this.running) return;

    await this.store.open();
    await this.loadKnownRelaysFromDB();

    this.server = serverTransport;
    const server = serverTransport ? serverRelayView(await askRelays(bakedBootstrapAddrs())) : null;
    const relayInfo = server ? null : await fetchRelayInfo();
    if (!relayInfo && !server) console.warn('[Libp2p] Could not fetch relay info - bootstrap will be skipped');
    // Catch up to the NETWORK's reset epoch (a device that missed a reset while
    // offline). Aggregated across relays.
    const status = server ? server.status : await fetchNetworkStatus(relayInfo ?? undefined);
    this.operators = status.operators;
    const networkGeneration = status.generation;
    const action = server ? 'none' : generationAction(this.network, this.generation, networkGeneration);
    if (server) this.checkServerGeneration(networkGeneration);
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

    // Kept connected below. Never gossip DIRECT PEERS: a relay's messages would then wait for its next beat, and with
    // many clients on a topic be lost (gossip-hub.ts).
    this.homeRelays = server ? server.relays : relayInfo
      ? [{ peerId: relayInfo.peerId, addr: relayInfo.bootstrapAddr.replace(`/p2p/${relayInfo.peerId}`, '') }] : [];

    // Without these shims a client can SEND via a patched relay but never RECEIVE.
    // The ONLY application in the client (gossipsub-compat.ts guards re-entry).
    applyGossipsubCompat();

    this.libp2p = await createLibp2p({
      // libp2p ≥3.3's default browser gater denies /ws and private addrs — i.e.
      // the whole dev topology (0 connections). The browser already blocks
      // forbidden mixed content; what it does not block is this device itself.
      connectionGater: { denyDialMultiaddr: (ma) => typeof location !== 'undefined' && denyDial(ma.toString(), location.protocol) },
      addresses: {
        // '/p2p-circuit' makes the circuit-relay transport reserve a relay;
        // without it the node never gets a reachable address.
        listen: server ? [] : ['/p2p-circuit'],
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
        ...(server ? [] : [
          webRTC({ rtcConfiguration: { iceServers: stunServersFromBootstrap(bakedBootstrapAddrs()) } }),
          circuitRelayTransport(),
        ]),
      ],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      peerDiscovery: [
        bootstrap({ list: bootstrapList, timeout: 3000 }),
      ],
      services: {
        pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false, runOnLimitedConnection: true }) as unknown as () => unknown,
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
    this.dialHomeRelays();
    this.homeRelayTimer = setInterval(() => this.dialHomeRelays(), HOME_RELAY_REDIAL_MS);

    const pubsub = this.libp2p.services.pubsub as unknown as GossipSub;
    for (const topic of startupTopics(this.network)) pubsub.subscribe(topic);
    // Per-shard topics: whatever was asked for before start.
    for (const shard of [...this.subscribedEngineShards, ...this.watchedEngineShards.keys()]) {
      for (const topic of engineShardTopics(this.network, shard)) pubsub.subscribe(topic);
    }
    this.shardSweepTimer = setInterval(() => this.sweepEngineShards(), SHARD_SWEEP_MS);

    pubsub.addEventListener('message', (evt) => {
      const msg = evt.detail as { topic: string; data: Uint8Array; from?: { toString(): string } };
      const fromPeer: string = msg.from?.toString() ?? '';
      this.handleMessage(msg.topic, msg.data, fromPeer).catch(console.error);
    });

    this.running = true;
    this.startedAt = Date.now();
    this.emit('network:started', this.peerId);

    // No peer-addrs broadcast (DECISIONS.md D8): nothing needs every peer's
    // address. A node is reached through its relay — smoke signalling rides
    // the relays' gossip, and a holder's address is its presence beacon.
    if (!server) {
      this.libp2p.addEventListener('self:peer:update', () => this.checkCircuitAddrs());
      this.circuitCheckTimer = setInterval(() => this.checkCircuitAddrs(), CIRCUIT_CHECK_MS);
    }

    // Refresh operators + reset epoch every 2 min, read as an aggregate across
    // relays: the way a client learns a reset it missed. The generation topic
    // carries only the operator-signed reset itself (clearAll), once — nothing
    // republishes the epoch on a timer (DECISIONS.md D8).
    this.relayInfoTimer = setInterval(() => this.refreshNetworkStatus(), 120_000);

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
    if (!relayInfo && !server) {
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
    } else if (relayInfo) {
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
    if (this.shardSweepTimer) { clearInterval(this.shardSweepTimer); this.shardSweepTimer = null; }
    if (this.circuitCheckTimer) { clearInterval(this.circuitCheckTimer); this.circuitCheckTimer = null; }
    if (this.relayPingTimer) { clearInterval(this.relayPingTimer); this.relayPingTimer = null; }
    if (this.homeRelayTimer) { clearInterval(this.homeRelayTimer); this.homeRelayTimer = null; }
    if (this.relayInfoTimer) { clearInterval(this.relayInfoTimer); this.relayInfoTimer = null; }
    if (this.relayReconnectTimer) { clearTimeout(this.relayReconnectTimer); this.relayReconnectTimer = null; }
    if (this.relayRegossipTimer) { clearInterval(this.relayRegossipTimer); this.relayRegossipTimer = null; }
    for (const t of this.pendingTimeouts) clearTimeout(t);
    this.pendingTimeouts.clear();
    await this.libp2p?.stop();
    this.trackedPeers.clear();
    this.emit('network:stopped');
  }

  /** Dials each home relay that is not connected; one that is down is tried again at the next turn. */
  private dialHomeRelays(): void {
    const connected = new Set(this.libp2p.getConnections().map(c => c.remotePeer.toString()));
    for (const { peerId, addr } of this.homeRelays) {
      if (connected.has(peerId)) continue;
      try { this.libp2p.dial(multiaddr(`${addr}/p2p/${peerId}`) as unknown as DialTarget).catch(() => {}); } catch { /* a malformed address */ }
    }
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

  /**
   * Do we hold a circuit-relay reservation (are we reachable)? None: re-dial a
   * relay and re-arm `relay:addresses-ready`. Its first appearance fires that
   * event — StorageManager retries distributions on it.
   */
  private checkCircuitAddrs(): void {
    if (!this.running) return;
    const all = (this.libp2p?.getMultiaddrs?.() ?? []).map(ma => ma.toString());
    if (!all.some(a => a.includes('p2p-circuit'))) {
      console.warn('[Libp2p] No circuit-relay addrs yet - relay reservation may not have completed');
      this.relayAddrsAvailable = false;
      this.tryRelayReconnect();
      return;
    }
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
        await this.adoptReset(generation);
        return;
      }

      case 'engine-blocks': {
        const block = decodeEngineBlockMessage(data, this.generation);
        if (!block || this.processedEngineBlocks.has(block.hash)) return;
        // Before the signature check, which is the cost; and before the dedup set, or a block refused now is lost when it is pulled later.
        if (!this.blockFilter(block) || !verifyBlock(block)) return;
        this.processedEngineBlocks.add(block.hash);
        capSet(this.processedEngineBlocks);
        // NOT persisted here: the node writes a block only once the ledger accepts
        // it. Written first, a refused block was re-seated at the next start by
        // restoreVerifiedBlock (research 2026-12-19 d0-d14 §2.3; SCREENING.md §13).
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
        const pair = parseConflictMessage(data);
        if (pair) this.emit('engineconflict:received', pair);
        return;
      }

      case 'engine-vote': {
        const vote = decode<Partial<CommitteeVote>>(data);
        if (isCommitteeVoteMessage(vote)) this.emit('enginevote:received', vote);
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

  /**
   * Subscribe to a shard's engine-block, delta-req, conflict and vote topics
   * for good (idempotent): the shards of own accounts and own devices.
   */
  subscribeEngineShard(shard: number): void {
    if (this.subscribedEngineShards.has(shard)) return;
    this.subscribedEngineShards.add(shard);
    if (!this.watchedEngineShards.delete(shard)) this.joinEngineShard(shard);
  }

  /** The same for a stranger's shard, for `ms` from now; each call renews it. */
  watchEngineShard(shard: number, ms: number): void {
    if (this.subscribedEngineShards.has(shard)) return;
    const heard = this.watchedEngineShards.has(shard);
    this.watchedEngineShards.set(shard, Date.now() + ms);
    if (!heard) this.joinEngineShard(shard);
  }

  private joinEngineShard(shard: number): void {
    if (!this.running) return; // start() subscribes what was asked for before it
    const pubsub = this.libp2p.services.pubsub as unknown as GossipSub;
    for (const topic of engineShardTopics(this.network, shard)) pubsub.subscribe(topic);
  }

  private sweepEngineShards(now = Date.now()): void {
    const pubsub = this.libp2p.services.pubsub as unknown as GossipSub;
    for (const [shard, until] of this.watchedEngineShards) {
      if (until > now) continue;
      this.watchedEngineShards.delete(shard);
      for (const topic of engineShardTopics(this.network, shard)) pubsub.unsubscribe(topic);
    }
  }

  /** Which gossiped blocks are wanted at all: asked of each new one, still unverified. Unset, every one is. */
  setBlockFilter(wanted: (block: EngineBlock) => boolean): void { this.blockFilter = wanted; }

  /** Gossip an engine block (binary, stamped with our epoch) on its shard topic and persist it: saved first where the records ask for it. */
  publishEngineBlock(block: EngineBlock): void {
    if (!this.running) return;
    this.processedEngineBlocks.add(block.hash);
    capSet(this.processedEngineBlocks);
    const bytes = encodeBlockMessage(this.generation, encodeBlock(block));
    const gossip = () => this.publishBytes(topicEngineBlocks(this.network, block.shard), bytes);
    if (!this.store.saveBeforeGossip) { gossip(); this.saveEngineBlock(block).catch(() => {}); return; }
    this.saveEngineBlock(block).then(gossip,
      (e: unknown) => console.error(`[Libp2p] block ${block.hash.slice(0, 12)} not saved, so not gossiped: ${(e as Error).message}`));
  }

  /** Gossip double-spend evidence (two conflicting blocks) on the equivocator's shard. */
  publishEngineConflict(shard: number, a: EngineBlock, b: EngineBlock): void {
    if (!this.running) return;
    this.publishBytes(topicEngineConflict(this.network, shard), encodeBlockPair(encodeBlock(a), encodeBlock(b)));
  }

  /** Gossip a committee finality vote on its block's shard. */
  publishEngineVote(vote: CommitteeVote): void {
    if (!this.running) return;
    this.publish(topicEngineVote(this.network, vote.shard), vote as unknown as Record<string, unknown>);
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

  saveAccount(account: Record<string, unknown>): void {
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

  /**
   * Relay HTTP bases for the blob path: known relays + baked bootstraps + ''
   * (same-origin). Mirrors node.relayResolveBases, which this layer cannot reach.
   */
  private relayBases(): string[] {
    const addrs = new Set<string>();
    for (const r of this.getKnownRelays()) if (r.addr) addrs.add(r.addr);
    for (const a of bakedBootstrapAddrs()) addrs.add(a);
    const bases = new Set<string>(OWN_ORIGIN);
    for (const a of addrs) bases.add(relayHttpBase(a));
    return [...bases];
  }

  /**
   * Persist a key blob locally and on the relays, SIGNED by the account's
   * engine key: relays refuse an unsigned blob, or anyone could overwrite it
   * (key-blob-sig.ts). The signature is made here, over the exact entry stored,
   * so no caller can ship a blob that differs from what was signed.
   */
  saveKeyBlob(pub: string, blob: Record<string, unknown>, enginePriv: string): Promise<void> {
    const { sig: _stale, ...unsigned } = { ...blob, pub } as Record<string, unknown> & { pub: string };
    const entry = { ...unsigned, sig: signKeyBlob(unsigned, this.network, enginePriv) };
    const stored = this.store.putKeyBlob(entry);
    // Targeted POST to the relays — NEVER gossip (G3). Best-effort; the next
    // update retries any relay that missed this one.
    void storeKeyBlobOnRelays(this.relayBases(), entry, this.network).catch(() => {});
    return stored;
  }

  loadKeyBlob(pub: string): Promise<Record<string, unknown> | null> {
    return this.store.loadKeyBlob(pub);
  }

  /**
   * The key blob for `username`: this device's copy, else the relays' —
   * signature-verified, never trusted as served. `expectedPub` is the account
   * the caller already knows owns the name (its own account, or the /resolve
   * answer): a blob signed by any other key is then not an answer at all, which
   * is what stops a stranger's blob published under the same username.
   */
  async findKeyBlobByUsername(username: string, expectedPub?: string, timeoutMs = 6000): Promise<Record<string, unknown> | null> {
    const local = expectedPub
      ? await this.store.loadKeyBlob(expectedPub)
      : await this.store.newestKeyBlobByUsername(username);
    if (local && (!expectedPub || local.username === username)) return local;

    // Then a targeted GET from the relays (by pub when known: exact, and immune to a name squatter).
    const blob = await fetchKeyBlobFromRelays(
      this.relayBases(), expectedPub ? { pub: expectedPub } : { username }, this.network, timeoutMs, expectedPub,
    );
    if (!blob?.pub || blob.username !== username) return null;
    // Cache so the recovery flow's later loadKeyBlob(pub) stays local.
    await this.store.putKeyBlob(blob);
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

  saveTrackedCid(record: TrackedCidRecord): Promise<void> { return this.store.saveTrackedCid(record); }
  loadTrackedCids(): Promise<TrackedCidRecord[]> { return this.store.loadTrackedCids(); }
  deleteTrackedCid(cid: string): Promise<void> { return this.store.deleteTrackedCid(cid); }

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

  /** The 2-min refresh of operators and reset epoch (aggregate across relays); a server asks only its own relays. */
  async refreshNetworkStatus(): Promise<void> {
    const status = this.server ? serverRelayView(await askRelays(bakedBootstrapAddrs())).status
      : await fetchNetworkStatus((await fetchRelayInfo(1, 0)) ?? undefined);
    this.operators = status.operators;
    const action = generationAction(this.network, this.generation, status.generation);
    if (action === 'reset' || (this.server && action !== 'none')) await this.adoptReset(status.generation);
  }

  /**
   * A server's epoch at start, from a majority of its relays (−1: none states one). Records that never had an epoch
   * take it; afterwards another number is a reset (or a renumbering) of the network, which only the operator acts on.
   */
  private checkServerGeneration(stated: number): void {
    if (this.network !== 'testnet') return;
    if (kv().get(this.genKey) === null) {
      if (stated < 0) throw new Error('no majority of the relays states the network\'s generation, and these records have none yet: not started');
      this.generation = stated;
      this.saveGeneration();
    } else if (stated >= 0 && stated !== this.generation) {
      throw new ServerResetError(`the network states generation ${stated}, these records ${this.generation}: a server is never reset automatically: not started.`
        + ' If the network was reset, move this data directory away, start with init on an empty one, and pair the new key');
    }
  }

  /**
   * A reset learned from the network. A server never wipes on its own: its records hold a chain the relays still
   * serve, and with them gone its key refuses every start (published-mark.ts). It says so; the operator decides.
   */
  private async adoptReset(generation: number): Promise<void> {
    if (this.server) {
      console.error(`[Libp2p] The network states generation ${generation}, these records ${this.generation}: a server is never reset automatically`);
      this.emit('generation:refused', generation);
      return;
    }
    await this.applyReset(generation);
    this.emit('generation:changed', true);
  }

  /**
   * Wipe ALL IndexedDB state (key-blobs too) and adopt `generation` — the one
   * reset path for clearAll, a gossiped operator reset, and the startup/poll catch-up.
   */
  private async applyReset(generation: number): Promise<void> {
    this.generation = generation;
    // Cleared before the new generation is saved: a kill between them repeats the reset instead of keeping dead chains.
    await this.store.clearForReset();
    this.saveGeneration();
    this.processedEngineBlocks.clear();
  }

  private publish(topic: string, obj: unknown): void {
    this.publishBytes(topic, encode(obj));
  }

  /** Publish a payload as is — the engine topics are binary (block-codec.ts). */
  private publishBytes(topic: string, data: Uint8Array): void {
    if (!this.running) return;
    const pubsub = this.libp2p.services.pubsub as unknown as GossipSub;
    pubsub.publish(topic, data).then(() => { /* ok */ }).catch((e: unknown) => {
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

  /** Persist an engine block (binary) to IDB; the store owns the _engVersion watermark. */
  saveEngineBlock(block: EngineBlock, seenAt?: number): Promise<void> { return this.store.saveEngineBlock(block, seenAt); }

  /** S42: what this node recorded about stored receives (first sight, claim evidence). */
  loadEngineBlockMeta(): Promise<Map<string, { seenAt?: number; claimShown?: boolean }>> { return this.store.loadEngineBlockMeta(); }
  markEngineClaimShown(receiveHash: string): Promise<void> { return this.store.markEngineClaimShown(receiveHash); }

  /** All persisted engine blocks, decoded, sorted by (accountId, index) so opens precede dependents. */
  loadAllEngineBlocks(): Promise<EngineBlock[]> { return this.store.loadAllEngineBlocks(); }

  /** Followed chains held from a checkpoint (node/chain-starts.ts). */
  loadChainStarts(): Promise<StoredStart[]> { return this.store.loadChainStarts(); }
  saveChainStart(row: StoredStart): Promise<void> { return this.store.saveChainStart(row); }
  deleteChainStart(pub: string): Promise<void> { return this.store.deleteChainStart(pub); }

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
    const held = await this.store.engineBlockBytesAfter(accountId, haveIndex);
    for (const bytes of held) this.publishBytes(topicEngineBlocks(this.network, shard), encodeBlockMessage(this.generation, bytes));
  }

  /**
   * Publish-only, like `accounts`: the relays archive it, and a client asks
   * them (`/files`) — no client subscribes (DECISIONS.md D8).
   */
  publishFileAnnouncement(ann: Record<string, unknown>): void {
    if (!this.running) return;
    this.publish(topicFileAnnouncements(this.network), ann);
  }

  saveFileIndexRecord(record: FileIndexRecord): Promise<void> { return this.store.saveFileIndexRecord(record); }
  loadFileIndex(): Promise<FileIndexRecord[]> { return this.store.loadFileIndex(); }
  deleteFileIndexRecord(cid: string): Promise<void> { return this.store.deleteFileIndexRecord(cid); }

  getStats(): NetworkStats {
    return { peerId: this.peerId, peerCount: this.trackedPeers.size, isRunning: this.running, startedAt: this.startedAt };
  }

  isRunning(): boolean { return this.running; }
}
