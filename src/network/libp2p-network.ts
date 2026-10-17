/**
 * libp2p P2P network layer: GossipSub topics (ARCHITECTURE.md §6.1), IndexedDB
 * persistence, WebRTC + circuit-relay-v2 between browsers, WebSockets to the
 * bootstrap relays. kadDHT runs client-mode only and is unused for content.
 * Relays forward gossip and archive what they verify (SUPERNODE.md).
 */

import { createLibp2p } from 'libp2p';
import { applyGossipsubCompat } from './gossipsub-compat.js';
import { relayHttpBase } from './account-resolver.js';
import { storeKeyBlobOnRelays, fetchKeyBlobFromRelays } from './recovery-share.js';
import { webRTC } from '@libp2p/webrtc';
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
import { openDB, IDBPDatabase } from 'idb';
import { AbstractMessageStream } from '@libp2p/utils';
import { GossipSub } from '@chainsafe/libp2p-gossipsub';

// Module-load copies of the gossipsub ↔ libp2p 3.x shims A/B/C — see
// gossipsub-compat.ts for what each fixes (start() also calls applyGossipsubCompat).
// Fix A: give AbstractMessageStream the .sink/.source duplex it-pipe expects.
if (!('source' in AbstractMessageStream.prototype)) {
  Object.defineProperty(AbstractMessageStream.prototype, 'source', {
    get() { return this; },
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(AbstractMessageStream.prototype, 'sink', {
    get() {
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      const self = this as unknown as { send: (d: Uint8Array) => void } & AsyncIterable<Uint8Array>;
      return async (source: AsyncIterable<Uint8Array>) => {
        for await (const chunk of source) {
          self.send(chunk);
        }
      };
    },
    configurable: true,
    enumerable: false,
  });
}

// Fix B: addPeer throws on libp2p 3.x multiaddrs (no .tuples()); add the peer manually.
const _gsOrigAddPeer = (GossipSub.prototype as unknown as Record<string, unknown>)['addPeer'] as (p: unknown, d: unknown, a: unknown) => void;
(GossipSub.prototype as unknown as Record<string, unknown>)['addPeer'] = function(
  this: Record<string, unknown>,
  peerId: unknown,
  direction: unknown,
  addr: unknown,
) {
  try {
    return _gsOrigAddPeer.call(this, peerId, direction, addr);
  } catch {
    const id = (peerId as { toString(): string }).toString();
    const peers = this['peers'] as Map<string, unknown>;
    if (!peers.has(id)) {
      peers.set(id, peerId);
      (this['score'] as { addPeer?: (id: string) => void } | undefined)?.addPeer?.(id);
      const outbound = this['outbound'] as Map<string, boolean>;
      if (!outbound.has(id)) {
        outbound.set(id, direction === 'outbound');
      }
    }
  }
};

// Fix C: adapt handler(stream, connection) to gossipsub's handler({ stream, connection }).
const _gsOrigOIS = (GossipSub.prototype as unknown as Record<string, unknown>)['onIncomingStream'] as (arg: unknown) => void;
(GossipSub.prototype as unknown as Record<string, unknown>)['onIncomingStream'] = function(
  this: unknown,
  streamOrObj: unknown,
  connection: unknown,
) {
  if (connection !== undefined && (streamOrObj as Record<string, unknown>)?.['connection'] === undefined) {
    return _gsOrigOIS.call(this, { stream: streamOrObj, connection });
  }
  return _gsOrigOIS.call(this, streamOrObj);
};

import { EventEmitter } from '../core/events';
import { AccountBlock } from '../core/dag-block';
import { Vote } from '../core/vote';
import { writeReloadLog } from '../core/reload-monitor';
import { verifySignature } from '../core/crypto';
import { LockoutNotice, lockoutPayload } from '../core/pin-crypto';
// Engine blocks carry bigints, so they CANNOT use the legacy serializeBlock/JSON
// path: they travel as hex via the bigint-safe codec.
import { encodeBlock, decodeBlock, verifyBlock, type Block as EngineBlock } from '../engine/core/block';
import { bytesToHex, hexToBytes } from '../engine/core/hash';
import { sign as engineSign, verify as engineVerify } from '../engine/core/keys';
import type { CommitteeVote } from '../engine/consensus/finality';

export const NUM_SYNAPSES = 4;

export interface NetworkStats {
  peerId: string;
  peerCount: number;
  isRunning: boolean;
  synapses: number;
  startedAt: number | null;
}

export function getSynapseIndex(accountPub: string): number {
  let hash = 0;
  for (let i = 0; i < accountPub.length; i++) {
    hash = ((hash << 5) - hash + accountPub.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % NUM_SYNAPSES;
}

interface RelayInfo {
  peerId: string;
  bootstrapAddr: string;
  signingPub?: string;
  faceVerifyUrl?: string;
  operators?: string[];   // accountIds allowed to reset the network
  generation?: number;    // relay's current reset epoch
}

/**
 * Fetch the same-origin relay's peer ID and bootstrap address from /relay-info.
 * The peer ID is required (@libp2p/bootstrap silently skips addrs without
 * /p2p/<id>), and the addr becomes a gossipsub directPeer.
 *
 * Retries matter: after a testnet reset the page can reload before the relay
 * has started, and without them the node starts fully isolated. start() also
 * makes one background dial 3 s later if these are exhausted.
 */
async function fetchRelayInfo(retries = 5, delayMs = 1500): Promise<RelayInfo | null> {
  if (typeof window === 'undefined') return null;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch('/relay-info', { signal: AbortSignal.timeout(4000) });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const json = await res.json() as { peerId?: string; signingPub?: string; faceVerifyUrl?: string; ready?: boolean; operators?: string[]; generation?: number };
      if (!json.peerId) throw new Error('no peerId');
      // Not dialable until the relay reports ready=true; an absent `ready`
      // (older relays) counts as ready.
      if (json.ready === false && i < retries - 1) throw new Error('relay p2p not ready');

      const host = window.location.hostname;
      const isLocal = host === 'localhost' || host === '127.0.0.1';
      const port = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
      const wsProto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const bootstrapAddr = isLocal
        ? `/dns4/localhost/tcp/9090/ws/p2p/${json.peerId}`
        : `/dns4/${host}/tcp/${port}/${wsProto}/http-path/relay-ws/p2p/${json.peerId}`;

      return { peerId: json.peerId, bootstrapAddr, signingPub: json.signingPub, faceVerifyUrl: json.faceVerifyUrl, operators: json.operators, generation: json.generation };
    } catch {
      if (i < retries - 1) await new Promise(r => setTimeout(r, delayMs));
    }
  }
  return null;
}

// Injected at build time via vite.config.ts define; empty array when not set.
declare const __BOOTSTRAP_ADDRS__: string[] | undefined;

/**
 * The relays baked into this build (vite.config.ts `__BOOTSTRAP_ADDRS__`). These
 * ARE the attesters, so identity flows reach them without waiting for gossip —
 * a fresh browser knows no relays yet.
 */
export function bakedBootstrapAddrs(): string[] {
  return (typeof __BOOTSTRAP_ADDRS__ !== 'undefined' && Array.isArray(__BOOTSTRAP_ADDRS__))
    ? [...__BOOTSTRAP_ADDRS__] : [];
}

/** Extract `/p2p/<peerId>` from a multiaddr, or '' when absent. */
export function peerIdFromMultiaddr(addr: string): string {
  return addr.match(/\/p2p\/([A-Za-z0-9]+)/)?.[1] ?? '';
}

/**
 * The NETWORK's reset view, aggregated across the same-origin relay and the
 * baked relays — reading one relay split the brain twice (SUPERNODE.md → Resets).
 *  - `generation` is the MAX epoch; −1 when NO relay answered, so callers skip
 *    snap-down decisions on silence.
 *  - `operators` is the UNION — only a UX gate; every relay still verifies a
 *    reset signature against ITS OWN list.
 */
async function fetchNetworkStatus(primary?: { generation?: number; operators?: string[] }): Promise<{ generation: number; operators: string[] }> {
  let generation = typeof primary?.generation === 'number' ? primary.generation : -1;
  const operators = new Set<string>(primary?.operators ?? []);
  const results = await Promise.allSettled(
    bakedBootstrapAddrs().map(async (addr) => {
      const base = relayHttpBase(addr);
      if (!base) throw new Error('same-origin (already covered by primary)');
      const res = await fetch(`${base}/relay-info`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) throw new Error(`status ${res.status}`);
      return await res.json() as { generation?: number; operators?: string[] };
    }),
  );
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    if (typeof r.value.generation === 'number') generation = Math.max(generation, r.value.generation);
    for (const op of r.value.operators ?? []) operators.add(op);
  }
  return { generation, operators: [...operators] };
}

/** Bootstrap relay multiaddresses - always includes /p2p/<peerId> suffix. */
function buildBootstrapList(relayInfo: RelayInfo | null): string[] {
  if (typeof window !== 'undefined') {
    try {
      const custom = localStorage.getItem('neuronchain_bootstrap');
      if (custom) {
        const parsed = JSON.parse(custom) as string[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch { /* ignore */ }
  }
  if (typeof __BOOTSTRAP_ADDRS__ !== 'undefined' && Array.isArray(__BOOTSTRAP_ADDRS__) && __BOOTSTRAP_ADDRS__.length > 0) {
    return relayInfo ? [relayInfo.bootstrapAddr, ...__BOOTSTRAP_ADDRS__] : __BOOTSTRAP_ADDRS__;
  }
  // Community relays cached from previous sessions
  const communityRelays = lsLoadRelayAddrs().filter(a => !relayInfo || a !== relayInfo.bootstrapAddr);
  if (relayInfo) return [relayInfo.bootstrapAddr, ...communityRelays];
  if (communityRelays.length > 0) return communityRelays;
  if (typeof window === 'undefined') return [`/dns4/localhost/tcp/9090/ws`];
  return [];
}

// Nodes on a different PROTOCOL_VERSION share no topics, so they cannot corrupt
// each other's state even on the same relay and network name.
export const PROTOCOL_VERSION = 'v1';

function topicBlocks(network: string, synapse: number): string {
  return `neuronchain/${PROTOCOL_VERSION}/${network}/blocks/${synapse}`;
}
function topicVotes(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/votes`; }
function topicAccounts(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/accounts`; }
function topicInbox(network: string, pubShort: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/inbox/${pubShort}`; }
function topicGeneration(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/generation`; }
function topicStorageReceipts(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/storage/receipts`; }
function topicStorageCacheRequests(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/storage/cache-requests`; }
function topicStorageDeleteRequests(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/storage/delete-requests`; }
function topicStorageReplaceRequests(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/storage/replace-requests`; }
function topicLockouts(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/lockouts`; }
// No keyblobs topic (G3): broadcasting every encrypted-key blob was O(N) and a
// harvesting surface. Blobs move over targeted HTTP only (recovery-share.ts).
// Do not resurrect it for convenience.
function topicPeerAddrs(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/peer-addrs`; }
function topicRelays(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/relays`; }
function topicSnapshots(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/snapshots`; }
// Per-shard engine-block topics: a node subscribes only to own + followed shards,
// so bandwidth is O(own + followed), never O(network).
function engineBlocksPrefix(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/engine-blocks/`; }
function topicEngineBlocks(network: string, shard: number): string { return `${engineBlocksPrefix(network)}${shard}`; }
// Delta pull: a requester asks a shard's holders for an account's chain tail;
// a holder re-broadcasts the missing blocks on that shard's engine-blocks topic.
function engineDeltaReqPrefix(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/engine-delta-req/`; }
function topicEngineDeltaReq(network: string, shard: number): string { return `${engineDeltaReqPrefix(network)}${shard}`; }
// Per-shard equivocation evidence — gossiped only when an account actually
// equivocates, so zero common-path cost.
function engineConflictPrefix(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/engine-conflict/`; }
function topicEngineConflict(network: string, shard: number): string { return `${engineConflictPrefix(network)}${shard}`; }
// Committee finality votes, per-shard so traffic is O(committee). Each carries
// its VRF sortition proof, so membership is verifiable without a coordinator.
function engineVotePrefix(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/engine-vote/`; }
function topicEngineVote(network: string, shard: number): string { return `${engineVotePrefix(network)}${shard}`; }
function topicFileAnnouncements(network: string): string { return `neuronchain/${PROTOCOL_VERSION}/${network}/files`; }

// localStorage bootstrap cache — addresses only, for buildBootstrapList (pre-DB).
const KNOWN_RELAYS_KEY = 'neuronchain_known_relays';
function lsLoadRelayAddrs(): string[] {
  try { return JSON.parse(localStorage.getItem(KNOWN_RELAYS_KEY) || '[]') as string[]; } catch { return []; }
}
function lsSaveRelayAddrs(addrs: string[]): void {
  try { localStorage.setItem(KNOWN_RELAYS_KEY, JSON.stringify(addrs.slice(-30))); } catch {}
}
function lsAddRelayAddr(addr: string): void {
  const existing = lsLoadRelayAddrs();
  if (!existing.includes(addr)) { existing.push(addr); lsSaveRelayAddrs(existing); }
}

const RELAY_FAIL_EVICT = 3; // consecutive failures before eviction
const RELAY_STALE_MS = 48 * 60 * 60 * 1000; // 48 h without contact → evict

const enc = new TextEncoder();
const dec = new TextDecoder();
function encode(obj: unknown): Uint8Array { return enc.encode(JSON.stringify(obj)); }
function decode<T>(data: Uint8Array): T { return JSON.parse(dec.decode(data)) as T; }

export interface TrackedCidRecord {
  cid: string;
  ownerPub: string;
  additionalCids: string[];
  confirmedProviders: string[];
  lastDistributed: number;
}

export interface KnownRelayRecord {
  addr: string;          // full multiaddr — keyPath
  peerId: string;        // extracted from /p2p/<id> suffix
  lastSeen: number;      // Unix ms — last successful connection or fresh announcement
  failCount: number;     // consecutive dial failures; evicted at RELAY_FAIL_EVICT
  announcerPub: string;  // account pub that signed the announcement
  signingPub?: string;   // base64(JSON(JWK)) of relay's ECDSA signing key for face verification
  faceVerifyUrl?: string; // HTTP base URL for /face-verify endpoints on this relay
}

export interface FileIndexRecord {
  cid: string;
  sizeBytes: number;
  mimeType?: string;
  timestamp: number;
  uploaderPub: string;
}

interface NeuronDB {
  blocks: AccountBlock & { id?: string; _blockVersion?: number };
  accounts: Record<string, unknown> & { pub: string };
  keyblobs: Record<string, unknown> & { pub: string };
  contracts: Record<string, unknown> & { id: string };
  votes: Vote & { id?: string };
  trackedCids: TrackedCidRecord;
  knownRelays: KnownRelayRecord;
  fileIndex: FileIndexRecord;
  // Engine blocks (hex-encoded, bigint-safe) keyed by content hash.
  engineblocks: { hash: string; accountId: string; index: number; blockHex: string; _engVersion?: number };
}

async function openNeuronDB(network: string): Promise<IDBPDatabase<NeuronDB>> {
  return openDB<NeuronDB>(`neuronchain-${network}`, 9, {
    // Another tab wants a newer DB version — reload so its upgrade can proceed.
    blocking() { writeReloadLog('idb blocking (another tab has newer DB version)'); location.reload(); },
    // Another tab holds an old version and blocks our upgrade — reload.
    blocked()  { writeReloadLog('idb blocked (this tab has old DB version)');        location.reload(); },
    upgrade(db, oldVersion, _newVersion, transaction) {
      if (oldVersion < 2) {
        const bs = db.createObjectStore('blocks', { keyPath: 'hash' });
        bs.createIndex('byAccount', 'accountPub');       // P9: O(1) account chain lookup
        bs.createIndex('byBlockVersion', '_blockVersion'); // A5: incremental block resync
        const as = db.createObjectStore('accounts',  { keyPath: 'pub' });
        as.createIndex('byVersion', '_version');      // P4: O(changed) incremental resync
        if (!db.objectStoreNames.contains('keyblobs'))  db.createObjectStore('keyblobs',  { keyPath: 'pub' });
        if (!db.objectStoreNames.contains('contracts')) db.createObjectStore('contracts', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('votes')) {
          const vs = db.createObjectStore('votes', { autoIncrement: true });
          vs.createIndex('byBlock', 'blockHash');
        }
      }
      // v3: trackedCids
      if (oldVersion < 3) {
        if (!db.objectStoreNames.contains('trackedCids')) {
          db.createObjectStore('trackedCids', { keyPath: 'cid' });
        }
      }
      // v4: byAccount index on blocks
      if (oldVersion >= 2 && oldVersion < 4) {
        try {
          const store = transaction.objectStore('blocks');
          if (!store.indexNames.contains('byAccount')) {
            store.createIndex('byAccount', 'accountPub');
          }
        } catch { /* store may not exist on very fresh databases */ }
      }
      // v5: byVersion index on accounts
      if (oldVersion >= 2 && oldVersion < 5) {
        try {
          const store = transaction.objectStore('accounts');
          if (!store.indexNames.contains('byVersion')) {
            store.createIndex('byVersion', '_version');
          }
        } catch { /* store may not exist on very fresh databases */ }
      }
      // v6: byBlockVersion index on blocks
      if (oldVersion >= 2 && oldVersion < 6) {
        try {
          const store = transaction.objectStore('blocks');
          if (!store.indexNames.contains('byBlockVersion')) {
            store.createIndex('byBlockVersion', '_blockVersion');
          }
        } catch { /* store may not exist on very fresh databases */ }
      }
      // v7: knownRelays
      if (oldVersion < 7) {
        if (!db.objectStoreNames.contains('knownRelays')) {
          db.createObjectStore('knownRelays', { keyPath: 'addr' });
        }
      }
      // v8: fileIndex (own files only since the file index left gossip)
      if (oldVersion < 8) {
        if (!db.objectStoreNames.contains('fileIndex')) {
          db.createObjectStore('fileIndex', { keyPath: 'cid' });
        }
      }
      // v9: engineblocks
      if (oldVersion < 9) {
        if (!db.objectStoreNames.contains('engineblocks')) {
          const es = db.createObjectStore('engineblocks', { keyPath: 'hash' });
          es.createIndex('byAccount', 'accountId');      // per-account chain lookup
          es.createIndex('byEngVersion', '_engVersion'); // incremental engine-block resync
        }
      }
    },
  });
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
  private db!: IDBPDatabase<NeuronDB>;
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
  private static readonly MAX_PROCESSED = 50_000;
  /** Decentralised lockout notices: accountPub → latest LockoutNotice. */
  private lockoutNotices: Map<string, LockoutNotice> = new Map();
  private static readonly MAX_LOCKOUTS = 10_000;
  /** Peer addrs, TTL-evicted on insert (PEER_ADDR_TTL_MS). */
  knownPeerAddrs: Map<string, { addrs: string[]; updatedAt: number }> = new Map();
  private static readonly PEER_ADDR_TTL_MS = 10 * 60 * 1000; // 10 minutes
  /** Per-peer gossip rate limit: peerId → token bucket. */
  private peerBuckets: Map<string, { tokens: number; lastRefill: number }> = new Map();
  private static readonly BUCKET_CAPACITY = 50;
  private static readonly BUCKET_REFILL_PER_SEC = 10;
  private peerAddrTimer: ReturnType<typeof setInterval> | null = null;
  private relayPingTimer: ReturnType<typeof setInterval> | null = null;
  private relayInfoTimer: ReturnType<typeof setInterval> | null = null;
  private peerAddrBroadcastDebounce: ReturnType<typeof setTimeout> | null = null;
  private relayReconnectTimer: ReturnType<typeof setTimeout> | null = null;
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
  /** Monotonic counters stamped on each IDB write, so resync is a range query over changes. */
  private accountVersionCounter = 0;
  private blockVersionCounter = 0;
  private engineBlockVersionCounter = 0;
  /** Community relay registry — addr → record (mirrors the IDB knownRelays store). */
  private knownRelayMap: Map<string, KnownRelayRecord> = new Map();

  constructor(network: string) {
    super();
    this.network = network;
    this.loadGeneration();
    this.loadAccountVersion();
    this.loadBlockVersion();
    this.loadEngineBlockVersion();
  }

  private get genKey(): string { return `neuronchain_generation_${this.network}`; }
  private loadGeneration(): void { try { this.generation = parseInt(localStorage.getItem(this.genKey) || '0', 10) || 0; } catch { this.generation = 0; } }
  private saveGeneration(): void { try { localStorage.setItem(this.genKey, String(this.generation)); } catch {} }

  private get accVerKey(): string { return `neuronchain_acc_ver_${this.network}`; }
  private loadAccountVersion(): void { try { this.accountVersionCounter = parseInt(localStorage.getItem(this.accVerKey) || '0', 10) || 0; } catch { this.accountVersionCounter = 0; } }
  private saveAccountVersion(): void { try { localStorage.setItem(this.accVerKey, String(this.accountVersionCounter)); } catch {} }
  getAccountVersionCounter(): number { return this.accountVersionCounter; }

  private get blkVerKey(): string { return `neuronchain_blk_ver_${this.network}`; }
  private loadBlockVersion(): void { try { this.blockVersionCounter = parseInt(localStorage.getItem(this.blkVerKey) || '0', 10) || 0; } catch { this.blockVersionCounter = 0; } }
  private saveBlockVersion(): void { try { localStorage.setItem(this.blkVerKey, String(this.blockVersionCounter)); } catch {} }
  getBlockVersionCounter(): number { return this.blockVersionCounter; }

  private get engBlkVerKey(): string { return `neuronchain_eng_blk_ver_${this.network}`; }
  private loadEngineBlockVersion(): void { try { this.engineBlockVersionCounter = parseInt(localStorage.getItem(this.engBlkVerKey) || '0', 10) || 0; } catch { this.engineBlockVersionCounter = 0; } }
  private saveEngineBlockVersion(): void { try { localStorage.setItem(this.engBlkVerKey, String(this.engineBlockVersionCounter)); } catch {} }
  getEngineBlockVersionCounter(): number { return this.engineBlockVersionCounter; }

  private static peerIdFromAddr(addr: string): string {
    const m = addr.match(/\/p2p\/([^/]+)$/);
    return m ? m[1] : '';
  }

  private async loadKnownRelaysFromDB(): Promise<void> {
    try {
      const records = await (this.db as IDBPDatabase<any>).getAll('knownRelays') as KnownRelayRecord[];
      const now = Date.now();
      for (const r of records) {
        if (r.failCount >= RELAY_FAIL_EVICT || now - r.lastSeen > RELAY_STALE_MS) {
          await (this.db as IDBPDatabase<any>).delete('knownRelays', r.addr);
        } else {
          this.knownRelayMap.set(r.addr, r);
          lsAddRelayAddr(r.addr);
        }
      }
    } catch { /* fresh DB */ }
  }

  async upsertKnownRelay(addr: string, announcerPub: string, signingPub?: string, faceVerifyUrl?: string): Promise<void> {
    const peerId = Libp2pNetwork.peerIdFromAddr(addr);
    if (!peerId) return;
    const existing = this.knownRelayMap.get(addr);
    const record: KnownRelayRecord = {
      addr, peerId,
      lastSeen: Date.now(),
      failCount: 0,
      announcerPub: existing?.announcerPub || announcerPub,
      signingPub: signingPub || existing?.signingPub,
      faceVerifyUrl: faceVerifyUrl || existing?.faceVerifyUrl,
    };
    this.knownRelayMap.set(addr, record);
    lsAddRelayAddr(addr);
    try { await (this.db as IDBPDatabase<any>).put('knownRelays', record); } catch { /* ignore */ }
    this.emit('relays:updated');
  }

  /**
   * A relay answered — clear its failure streak. `markRelayFailed` counts
   * CONSECUTIVE failures, so without a reset an intermittently-failing but
   * working relay would eventually be evicted.
   */
  recordRelaySeen(addr: string): void {
    const record = this.knownRelayMap.get(addr);
    if (!record || record.failCount === 0) return;
    record.failCount = 0;
    record.lastSeen = Date.now();
    try { void (this.db as IDBPDatabase<any>).put('knownRelays', record); } catch { /* ignore */ }
  }

  async markRelayFailed(addr: string): Promise<void> {
    const record = this.knownRelayMap.get(addr);
    if (!record) return;
    record.failCount++;
    if (record.failCount >= RELAY_FAIL_EVICT || Date.now() - record.lastSeen > RELAY_STALE_MS) {
      this.knownRelayMap.delete(addr);
      try { await (this.db as IDBPDatabase<any>).delete('knownRelays', addr); } catch { /* ignore */ }
      const addrs = lsLoadRelayAddrs().filter(a => a !== addr);
      lsSaveRelayAddrs(addrs);
      this.emit('relays:updated');
    } else {
      try { await (this.db as IDBPDatabase<any>).put('knownRelays', record); } catch { /* ignore */ }
    }
  }

  getKnownRelays(): KnownRelayRecord[] {
    return [...this.knownRelayMap.values()];
  }

  async publishRelayAnnouncement(addr: string, keys: { pub: string; priv: string; epub: string; epriv: string }): Promise<void> {
    if (!this.running) return;
    const peerId = Libp2pNetwork.peerIdFromAddr(addr);
    if (!peerId) throw new Error('Address must include /p2p/<peerId> suffix');
    const { signData } = await import('../core/crypto');
    const timestamp = Date.now();
    const payload = `relay-announce:${addr}:${timestamp}`;
    const signature = await signData(payload, keys);
    this.publish(topicRelays(this.network), { addr, peerId, timestamp, pub: keys.pub, signature });
    await this.upsertKnownRelay(addr, keys.pub);
  }

  async start(): Promise<void> {
    if (this.running) return;

    this.db = await openNeuronDB(this.network);
    await this.loadKnownRelaysFromDB();

    const relayInfo = await fetchRelayInfo();
    if (!relayInfo) console.warn('[Libp2p] Could not fetch relay info - bootstrap will be skipped');
    // Catch up to the NETWORK's reset epoch (a device that missed a reset while
    // offline): adopt + wipe if behind. Testnet-only. Aggregated across relays.
    const status = await fetchNetworkStatus(relayInfo ?? undefined);
    this.operators = status.operators;
    const networkGeneration = status.generation;
    if (this.network === 'testnet' && networkGeneration > this.generation) {
      await this.applyReset(networkGeneration);
      // Emit, as the gossip and poll paths do: `applyReset` clears only IndexedDB;
      // cached content, the library and wallet keys are cleared by the app's handler.
      this.emit('generation:changed', true);
    }
    // Self-heal a device stranded ABOVE the network's generation: it drops all
    // inbound gossip. Snap down without a wipe — it is mis-numbered, not behind.
    if (this.network === 'testnet' && networkGeneration >= 0 && networkGeneration < this.generation) {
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
        webRTC(),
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
    for (let i = 0; i < NUM_SYNAPSES; i++) pubsub.subscribe(topicBlocks(this.network, i));
    pubsub.subscribe(topicVotes(this.network));
    // G1: clients do NOT subscribe to the global accounts topic — only PUBLISH
    // their own record for the relays to archive. Foreign accounts are resolved
    // on demand (account-resolver.ts) and cached with cacheAccount().
    pubsub.subscribe(topicGeneration(this.network));
    pubsub.subscribe(topicStorageReceipts(this.network));
    pubsub.subscribe(topicStorageCacheRequests(this.network));
    pubsub.subscribe(topicStorageDeleteRequests(this.network));
    pubsub.subscribe(topicStorageReplaceRequests(this.network));
    pubsub.subscribe(topicLockouts(this.network));
    pubsub.subscribe(topicPeerAddrs(this.network));
    pubsub.subscribe(topicRelays(this.network));
    pubsub.subscribe(topicSnapshots(this.network));
    pubsub.subscribe(topicFileAnnouncements(this.network));
    // Per-shard topics: whatever subscribeEngineShard() accumulated before start.
    for (const shard of this.subscribedEngineShards) {
      pubsub.subscribe(topicEngineBlocks(this.network, shard));
      pubsub.subscribe(topicEngineDeltaReq(this.network, shard));
      pubsub.subscribe(topicEngineConflict(this.network, shard));
      pubsub.subscribe(topicEngineVote(this.network, shard));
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
      setTimeout(() => this.broadcastPeerAddrs(), 2_000);
      setTimeout(() => this.broadcastPeerAddrs(), 6_000);
      setTimeout(() => this.broadcastPeerAddrs(), 16_000);
    });

    this.peerAddrTimer = setInterval(() => this.broadcastPeerAddrs(), 15_000);

    // Refresh operators + reset epoch every 2 min: picks up newly elected
    // operators and converges if we missed a reset gossip.
    this.relayInfoTimer = setInterval(async () => {
      const info = await fetchRelayInfo(1, 0);
      const status = await fetchNetworkStatus(info ?? undefined);
      this.operators = status.operators;
      if (this.network === 'testnet' && status.generation > this.generation) {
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
      setTimeout(async () => {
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
      lsAddRelayAddr(relayInfo.bootstrapAddr);
    }

    // Dial known community relays and gossip them to new peers.
    setTimeout(async () => {
      if (!this.running) return;
      const primaryAddr = relayInfo?.bootstrapAddr;
      for (const r of this.knownRelayMap.values()) {
        if (r.addr === primaryAddr) continue;
        try { await this.libp2p.dial(multiaddr(r.addr) as unknown as DialTarget); } catch { /* unreachable at startup */ }
      }
      if (relayInfo) {
        this.publish(topicRelays(this.network), { addr: relayInfo.bootstrapAddr, peerId: relayInfo.peerId, timestamp: Date.now(), pub: '', signature: '', signingPub: relayInfo.signingPub || '', faceVerifyUrl: relayInfo.faceVerifyUrl || '' });
        await this.upsertKnownRelay(relayInfo.bootstrapAddr, '', relayInfo.signingPub, relayInfo.faceVerifyUrl);
      }
      if (typeof __BOOTSTRAP_ADDRS__ !== 'undefined' && Array.isArray(__BOOTSTRAP_ADDRS__)) {
        for (const addr of __BOOTSTRAP_ADDRS__) {
          const peerId = Libp2pNetwork.peerIdFromAddr(addr);
          if (peerId) await this.upsertKnownRelay(addr, '');
        }
      }
      for (const r of this.knownRelayMap.values()) {
        this.publish(topicRelays(this.network), { addr: r.addr, peerId: r.peerId, timestamp: r.lastSeen, pub: r.announcerPub, signature: '', signingPub: r.signingPub || '', faceVerifyUrl: r.faceVerifyUrl || '' });
      }
    }, 5000);

    // Re-gossip community relays every 20 min for late joiners.
    setInterval(() => {
      if (!this.running) return;
      for (const r of this.knownRelayMap.values()) {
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
    const relayAddrs = [...new Set([...lsLoadRelayAddrs(), ...this.knownRelayMap.keys()])].slice(0, 5);
    for (const addr of relayAddrs) {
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
      const addrs = [...new Set([...lsLoadRelayAddrs(), ...this.knownRelayMap.keys()])].slice(0, 5);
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
    if (fromPeer && !this.consumePeerToken(fromPeer)) return;
    if (topic === topicGeneration(this.network)) {
      const msg = decode<{ generation?: number; signature?: string; operatorPub?: string; resetAt?: number }>(data);
      if (typeof msg.generation !== 'number' || msg.generation <= this.generation) return;
      // Honoured ONLY if fresh and signed by an operator — never a stray browser.
      const fresh = typeof msg.resetAt === 'number' && (Date.now() - msg.resetAt < 10 * 60 * 1000);
      const validReset = this.network === 'testnet' && fresh && !!msg.operatorPub && this.operators.includes(msg.operatorPub)
        && !!msg.signature && engineVerify(msg.signature, `reset:${msg.generation}:${msg.resetAt}`, msg.operatorPub);
      if (!validReset) return;
      await this.applyReset(msg.generation);
      this.emit('generation:changed', true);
      return;
    }

    for (let i = 0; i < NUM_SYNAPSES; i++) {
      if (topic === topicBlocks(this.network, i)) {
        const raw = decode<Record<string, unknown>>(data);
        if (raw.hash === null || raw.accountPub === null || raw.signature === null) return;
        if (typeof raw._gen === 'number' && raw._gen < this.generation) return;
        const block = this.deserializeBlock(raw);
        // Dedup stops gossip loops, so block:received fires once per hash; a
        // recipient that missed it relies on node.ts sweepUnclaimedReceives().
        if (block && !this.processedBlocks.has(block.hash)) {
          // Drop blocks from accounts under an active lockout.
          const lockout = this.lockoutNotices.get(block.accountPub);
          if (lockout && lockout.lockedUntil > Date.now()) {
            return;
          }
          this.processedBlocks.add(block.hash);
          this.capSet(this.processedBlocks);
          this.blockVersionCounter++;
          this.saveBlockVersion();
          await this.db.put('blocks', { ...block, _blockVersion: this.blockVersionCounter } as NeuronDB['blocks']);
          this.emit('block:received', block);
        }
        return;
      }
    }

    // Engine blocks: { blockHex, _gen } on a per-shard topic. Verify (hash +
    // signature) BEFORE persisting.
    if (topic.startsWith(engineBlocksPrefix(this.network))) {
      const raw = decode<{ blockHex?: string; _gen?: number }>(data);
      if (typeof raw._gen === 'number' && raw._gen < this.generation) return;
      if (!raw.blockHex) return;
      let block: EngineBlock;
      try { block = decodeBlock(hexToBytes(raw.blockHex)); } catch { return; }
      if (!verifyBlock(block)) return;
      if (this.processedEngineBlocks.has(block.hash)) return;
      this.processedEngineBlocks.add(block.hash);
      this.capSet(this.processedEngineBlocks);
      await this.saveEngineBlock(block);
      this.emit('engineblock:received', block);
      return;
    }

    // A peer requests an account's chain tail; serve what we hold.
    if (topic.startsWith(engineDeltaReqPrefix(this.network))) {
      const req = decode<{ accountId?: string; haveIndex?: number; shard?: number }>(data);
      if (req.accountId && typeof req.shard === 'number') {
        await this.serveEngineDelta(req.accountId, typeof req.haveIndex === 'number' ? req.haveIndex : -1, req.shard);
      }
      return;
    }

    // Double-spend evidence: the ledger re-verifies before freezing anything.
    if (topic.startsWith(engineConflictPrefix(this.network))) {
      const raw = decode<{ a?: string; b?: string }>(data);
      if (!raw.a || !raw.b) return;
      try {
        const a = decodeBlock(hexToBytes(raw.a));
        const b = decodeBlock(hexToBytes(raw.b));
        this.emit('engineconflict:received', { a, b });
      } catch { /* malformed */ }
      return;
    }

    // Committee finality vote: the ledger re-verifies VRF proof + signature.
    if (topic.startsWith(engineVotePrefix(this.network))) {
      const vote = decode<Partial<CommitteeVote>>(data);
      if (vote && vote.blockHash && vote.accountId && vote.pi && vote.sig && typeof vote.seats === 'number') {
        this.emit('enginevote:received', vote as CommitteeVote);
      }
      return;
    }

    if (topic === topicVotes(this.network)) {
      const raw = decode<Record<string, unknown>>(data);
      if (raw.blockHash === null || raw.voterPub === null || raw.signature === null) return;
      const vote = raw as unknown as Vote;
      const key = `${vote.blockHash}:${vote.voterPub}`;
      if (vote.blockHash && vote.voterPub && !this.processedVotes.has(key)) {
        this.processedVotes.add(key);
        this.capSet(this.processedVotes);
        this.emit('vote:received', vote);
      }
      return;
    }

    if (topic === topicAccounts(this.network)) {
      const acc = decode<Record<string, unknown>>(data);
      if (acc.pub === null || acc.username === null) return;
      if (typeof acc._gen === 'number' && acc._gen < this.generation) return;
      if (acc.pub && acc.username) {
        // Unsigned gossip must not overwrite an existing account's signed record.
        if (!acc._sig) {
          const existing = await this.db.get('accounts', String(acc.pub));
          if (existing && (existing as Record<string, unknown>)._sig) return;
        }
        await this.db.put('accounts', acc as NeuronDB['accounts']);
        this.emit('account:synced', acc);
      }
      return;
    }

    // Dynamic inbox topics — the prefix must include the version segment to
    // match topicInbox() (omitting it once silently dropped every signal).
    if (topic.startsWith(`neuronchain/${PROTOCOL_VERSION}/${this.network}/inbox/`)) {
      const sig = decode<{ sender?: string; blockHash?: string; amount?: number; timestamp?: number; signature?: string }>(data);
      if (sig.sender && sig.blockHash) {
        this.emit('inbox:signal', sig);
      }
      return;
    }

    if (topic === topicStorageReceipts(this.network)) {
      const receipt = decode<Record<string, unknown>>(data);
      if (receipt.providerPub && receipt.requesterPub && receipt.cid) {
        this.emit('storage:receipt', receipt);
      }
      return;
    }

    if (topic === topicStorageCacheRequests(this.network)) {
      const req = decode<Record<string, unknown>>(data);
      if (req.cid && req.uploaderPub && Array.isArray(req.targetProviders)) {
        this.emit('storage:cache-request', req);
      }
      return;
    }

    if (topic === topicStorageDeleteRequests(this.network)) {
      const req = decode<Record<string, unknown>>(data);
      if (Array.isArray(req.cids) && req.ownerPub && req.signature) {
        this.emit('storage:delete-request', req);
      }
      return;
    }

    if (topic === topicStorageReplaceRequests(this.network)) {
      const req = decode<Record<string, unknown>>(data);
      if (req.oldCid && req.newCid && req.ownerPub && req.signature) {
        this.emit('storage:replace-request', req);
      }
      return;
    }

    if (topic === topicFileAnnouncements(this.network)) {
      const ann = decode<Record<string, unknown>>(data);
      if (ann.cid && typeof ann.sizeBytes === 'number' && ann.uploaderPub && typeof ann.timestamp === 'number') {
        this.emit('file:announced', ann);
      }
      return;
    }

    if (topic === topicLockouts(this.network)) {
      const notice = decode<LockoutNotice>(data);
      if (
        notice.accountPub &&
        typeof notice.failedAttempts === 'number' &&
        typeof notice.lockedUntil === 'number' &&
        typeof notice.timestamp === 'number' &&
        Date.now() - notice.timestamp < 5 * 60 * 1000 // reject notices >5 min old
      ) {
        // Must be signed by the account holder, or any peer could fake lockouts.
        if (!notice.signature) return;
        const verified = await verifySignature(notice.signature, notice.accountPub);
        if (verified !== lockoutPayload(notice)) return;

        const existing = this.lockoutNotices.get(notice.accountPub);
        // Keep the notice with the higher-or-equal attempt count.
        if (!existing || notice.failedAttempts >= existing.failedAttempts) {
          if (this.lockoutNotices.size >= Libp2pNetwork.MAX_LOCKOUTS) {
            // Evict the oldest-inserted entry.
            const oldestKey = this.lockoutNotices.keys().next().value;
            if (oldestKey) this.lockoutNotices.delete(oldestKey);
          }
          this.lockoutNotices.set(notice.accountPub, notice);
          this.emit('lockout:received', notice);
        }
      }
      return;
    }

    if (topic === topicPeerAddrs(this.network)) {
      const msg = decode<{ peerId?: string; addrs?: string[]; smokeAddr?: string }>(data);
      if (msg.peerId && msg.peerId !== this.peerId && Array.isArray(msg.addrs) && msg.addrs.length > 0) {
        // Evict stale entries before inserting.
        const now = Date.now();
        for (const [pid, entry] of this.knownPeerAddrs) {
          if (now - entry.updatedAt > Libp2pNetwork.PEER_ADDR_TTL_MS) this.knownPeerAddrs.delete(pid);
        }
        this.knownPeerAddrs.set(msg.peerId, { addrs: msg.addrs, updatedAt: now });
        this.emit('peer:addrs', { peerId: msg.peerId, addrs: msg.addrs, smokeAddr: msg.smokeAddr });
      }
      return;
    }

    // Community relay announcements — verify signature when present, upsert, dial.
    if (topic === topicRelays(this.network)) {
      const msg = decode<{ addr?: string; peerId?: string; timestamp?: number; pub?: string; signature?: string; signingPub?: string; faceVerifyUrl?: string }>(data);
      if (!msg.addr || typeof msg.addr !== 'string') return;
      if (!Libp2pNetwork.peerIdFromAddr(msg.addr)) return;
      if (msg.signature && msg.pub && msg.timestamp) {
        const payload = `relay-announce:${msg.addr}:${msg.timestamp}`;
        const result = await verifySignature(msg.signature, msg.pub);
        if (result !== payload) return;
      }
      // ⚠ Address only. A relay's signing key and face-verify URL decide where a
      // RAW FACE DESCRIPTOR goes and whose attestation counts, so they come only
      // from the relay's own `/relay-info` — never from gossip (SCREENING.md §15).
      await this.upsertKnownRelay(msg.addr, msg.pub || '');
      this.emit('relay:discovered', msg.addr);
      try { await this.libp2p.dial(multiaddr(msg.addr) as unknown as DialTarget); } catch { /* unreachable, skip */ }
      return;
    }

    // Snapshot announcements — node.ts decides whether to fetch and apply.
    if (topic === topicSnapshots(this.network)) {
      const msg = decode<{ cid?: string; sizeBytes?: number; epochBlock?: string; timestamp?: number }>(data);
      if (msg.cid && typeof msg.cid === 'string' && msg.epochBlock) {
        this.emit('snapshot:announced', { cid: msg.cid, sizeBytes: msg.sizeBytes ?? 0, epochBlock: msg.epochBlock });
      }
      return;
    }
  }

  publishBlock(block: AccountBlock): void {
    if (!this.running) return;
    this.processedBlocks.add(block.hash);
    const data = this.serializeBlock(block);
    data._gen = this.generation;
    const topic = topicBlocks(this.network, getSynapseIndex(block.accountPub));
    this.publish(topic, data);
    this.blockVersionCounter++;
    this.saveBlockVersion();
    this.db.put('blocks', { ...block, _blockVersion: this.blockVersionCounter } as NeuronDB['blocks']).catch(() => {});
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
    pubsub.subscribe(topicEngineBlocks(this.network, shard));
    pubsub.subscribe(topicEngineDeltaReq(this.network, shard));
    pubsub.subscribe(topicEngineConflict(this.network, shard));
    pubsub.subscribe(topicEngineVote(this.network, shard));
  }

  /** Gossip an engine block (hex) on its shard topic and persist it. */
  publishEngineBlock(block: EngineBlock): void {
    if (!this.running) return;
    this.processedEngineBlocks.add(block.hash);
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
    this.publish(topicVotes(this.network), {
      blockHash: vote.blockHash, voterPub: vote.voterPub,
      approve: vote.approve, stake: vote.stake,
      timestamp: vote.timestamp, signature: vote.signature,
      chainHeadHash: vote.chainHeadHash || '',
    });
  }

  publishLockout(notice: LockoutNotice): void {
    if (!this.running) return;
    this.lockoutNotices.set(notice.accountPub, notice);
    this.publish(topicLockouts(this.network), notice);
  }

  /** Is this account under an active decentralised lockout? */
  isLockedOut(accountPub: string): boolean {
    const notice = this.lockoutNotices.get(accountPub);
    return !!notice && notice.lockedUntil > Date.now();
  }

  /** Announce a snapshot; peers fetch the CID from SmokeStore. */
  publishSnapshot(cid: string, sizeBytes: number, epochBlock: string): void {
    if (!this.running) return;
    this.publish(topicSnapshots(this.network), { cid, sizeBytes, epochBlock, timestamp: Date.now() });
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
    this.accountVersionCounter++;
    this.saveAccountVersion();
    const data = { ...clean, _gen: this.generation, _version: this.accountVersionCounter };
    this.db.put('accounts', data as unknown as NeuronDB['accounts']).catch(() => {});
    this.publish(topicAccounts(this.network), data);
  }

  /**
   * Cache a foreign account record obtained by on-demand resolution. Local only:
   * no publish (not ours) and no version stamp (the record keeps its owner's `_version`).
   */
  async cacheAccount(record: Record<string, unknown>): Promise<void> {
    if (!this.running || !record.pub) return;
    const { faceDescriptor: _fd, ...clean } = record as Record<string, unknown> & { faceDescriptor?: unknown };
    await this.db.put('accounts', { ...clean, _gen: this.generation } as unknown as NeuronDB['accounts']).catch(() => {});
  }

  saveContract(id: string, contract: Record<string, unknown>): void {
    if (!this.running) return;
    this.db.put('contracts', { ...contract, id } as NeuronDB['contracts']).catch(() => {});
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
    const stored = this.db.put('keyblobs', entry as NeuronDB['keyblobs']).then(() => {}).catch(() => {});
    // Targeted POST to the relays — NEVER gossip (G3). Best-effort; the next
    // update retries any relay that missed this one.
    void storeKeyBlobOnRelays(this.relayBases(), entry, this.network).catch(() => {});
    return stored;
  }

  async loadKeyBlob(pub: string): Promise<Record<string, unknown> | null> {
    try {
      const result = await this.db.get('keyblobs', pub);
      return result ? (result as Record<string, unknown>) : null;
    } catch { return null; }
  }

  async findKeyBlobByUsername(username: string, timeoutMs = 6000): Promise<Record<string, unknown> | null> {
    // Local IDB first. A recreated account leaves several blobs per username:
    // return the NEWEST so a deleted account's blob never shadows the current one.
    try {
      const all = await this.db.getAll('keyblobs');
      const matches = all.filter(b => (b as Record<string, unknown>).username === username);
      if (matches.length) {
        const ts = (b: Record<string, unknown>) => Number(b.updatedAt ?? b.createdAt ?? 0);
        matches.sort((a, b) => ts(b as Record<string, unknown>) - ts(a as Record<string, unknown>));
        return matches[0] as Record<string, unknown>;
      }
    } catch { /* fall through */ }

    // Then a targeted GET from the relays.
    const blob = await fetchKeyBlobFromRelays(this.relayBases(), { username }, this.network, timeoutMs);
    if (blob?.pub) {
      // Cache so the recovery flow's later loadKeyBlob(pub) stays local.
      await this.db.put('keyblobs', blob as NeuronDB['keyblobs']).catch(() => {});
    }
    return blob;
  }

  /**
   * A record from an EARLIER generation describes an account a reset destroyed;
   * serving it once routed a transfer to a dead pub. Unstamped records count as current.
   */
  private isCurrentGeneration(acc: Record<string, unknown>): boolean {
    return !(typeof acc._gen === 'number' && acc._gen < this.generation);
  }

  async loadAccount(pub: string): Promise<Record<string, unknown> | null> {
    try {
      const result = await this.db.get('accounts', pub);
      if (!result) return null;
      const acc = result as Record<string, unknown>;
      return this.isCurrentGeneration(acc) ? acc : null;
    } catch { return null; }
  }

  async loadAccounts(): Promise<Map<string, Record<string, unknown>>> {
    const map = new Map<string, Record<string, unknown>>();
    try {
      const all = await this.db.getAll('accounts');
      for (const acc of all) {
        // Strip any plaintext face descriptor so old IDB records never re-gossip it.
        const { faceDescriptor: _fd, ...a } = acc as Record<string, unknown> & { faceDescriptor?: unknown };
        if (a.pub && a.username && this.isCurrentGeneration(a)) map.set(String(a.pub), a);
      }
    } catch { /* empty db is fine */ }
    return map;
  }

  /** Accounts written after `sinceVersion` (exclusive), via the byVersion index — O(changed). */
  async loadChangedAccounts(sinceVersion: number): Promise<Map<string, Record<string, unknown>>> {
    const map = new Map<string, Record<string, unknown>>();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const all = await (this.db as IDBPDatabase<any>).getAllFromIndex(
        'accounts', 'byVersion', IDBKeyRange.lowerBound(sinceVersion, true),
      );
      for (const acc of all as Record<string, unknown>[]) {
        const { faceDescriptor: _fd, ...a } = acc as Record<string, unknown> & { faceDescriptor?: unknown };
        if (a.pub && a.username && this.isCurrentGeneration(a)) map.set(String(a.pub), a);
      }
    } catch { /* index may not exist on old databases - caller falls back to loadAccounts */ }
    return map;
  }

  /** Blocks written after `sinceVersion` (exclusive), via the byBlockVersion index — O(new). */
  async loadBlocksSince(sinceVersion: number): Promise<AccountBlock[]> {
    try {
      const all = await (this.db as IDBPDatabase<any>).getAllFromIndex( // eslint-disable-line @typescript-eslint/no-explicit-any
        'blocks', 'byBlockVersion', IDBKeyRange.lowerBound(sinceVersion, true),
      );
      return (all as AccountBlock[]);
    } catch { return []; }
  }

  async loadAccountChains(): Promise<Map<string, AccountBlock[]>> {
    const chains = new Map<string, AccountBlock[]>();
    try {
      const all = await this.db.getAll('blocks');
      for (const b of all) {
        const block = b as AccountBlock;
        const chain = chains.get(block.accountPub) ?? [];
        chain.push(block);
        chains.set(block.accountPub, chain);
      }
      for (const [pub, chain] of chains) {
        chains.set(pub, chain.sort((a, b) => a.index - b.index));
      }
    } catch { /* empty */ }
    return chains;
  }

  async loadAccountChain(accountPub: string): Promise<AccountBlock[]> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const all = await (this.db as IDBPDatabase<any>).getAllFromIndex('blocks', 'byAccount', accountPub);
      return (all as AccountBlock[]).sort((a, b) => a.index - b.index);
    } catch {
      // Full scan for databases without the v4 index.
      try {
        const all = await this.db.getAll('blocks');
        return (all as AccountBlock[]).filter(b => b.accountPub === accountPub).sort((a, b) => a.index - b.index);
      } catch { return []; }
    }
  }

  async loadContracts(): Promise<Map<string, Record<string, unknown>>> {
    const map = new Map<string, Record<string, unknown>>();
    try {
      const all = await this.db.getAll('contracts');
      for (const c of all) {
        const contract = c as Record<string, unknown>;
        if (contract.id) map.set(String(contract.id), contract);
      }
    } catch { /* empty */ }
    return map;
  }

  async saveTrackedCid(record: TrackedCidRecord): Promise<void> {
    try { await this.db.put('trackedCids', record); } catch { /* ignore */ }
  }

  async loadTrackedCids(): Promise<TrackedCidRecord[]> {
    try { return await this.db.getAll('trackedCids'); } catch { return []; }
  }

  async deleteTrackedCid(cid: string): Promise<void> {
    try { await this.db.delete('trackedCids', cid); } catch { /* ignore */ }
  }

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
      payload.signature = engineSign(`reset:${this.generation}:${resetAt}`, engineOperator.priv);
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
    try {
      for (const store of ['blocks', 'accounts', 'votes', 'contracts', 'trackedCids', 'fileIndex', 'engineblocks', 'keyblobs']) {
        await (this.db as IDBPDatabase<any>).clear(store as keyof NeuronDB).catch(() => {}); // eslint-disable-line @typescript-eslint/no-explicit-any
      }
    } catch { /* ignore */ }
    this.engineBlockVersionCounter = 0;
    this.saveEngineBlockVersion();
    this.processedEngineBlocks.clear();
    this.processedBlocks.clear();
    this.processedVotes.clear();
  }

  /** Consume one token from the peer's bucket; false when rate-limited. */
  private consumePeerToken(peerId: string): boolean {
    const now = Date.now();
    let bucket = this.peerBuckets.get(peerId);
    if (!bucket) {
      bucket = { tokens: Libp2pNetwork.BUCKET_CAPACITY, lastRefill: now };
      this.peerBuckets.set(peerId, bucket);
    }
    const elapsed = (now - bucket.lastRefill) / 1000;
    bucket.tokens = Math.min(Libp2pNetwork.BUCKET_CAPACITY, bucket.tokens + elapsed * Libp2pNetwork.BUCKET_REFILL_PER_SEC);
    bucket.lastRefill = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens--;
    return true;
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

  private capSet(set: Set<string>): void {
    if (set.size > Libp2pNetwork.MAX_PROCESSED) {
      const excess = set.size - Libp2pNetwork.MAX_PROCESSED;
      let count = 0;
      for (const v of set) { if (count++ < excess) set.delete(v); else break; }
    }
  }

  /** Let a block hash be processed again — node.ts calls this when addBlock fails, so a re-broadcast can retry. */
  forgetBlock(hash: string): void {
    this.processedBlocks.delete(hash);
  }

  /** Engine-block equivalent of forgetBlock — re-allow an orphaned block to be reprocessed. */
  forgetEngineBlock(hash: string): void {
    this.processedEngineBlocks.delete(hash);
  }

  /**
   * Persist an engine block (hex-encoded) to IDB. SOLE writer of the
   * _engVersion watermark — bump+save here only so loadEngineBlocksSince never
   * skips a block (a second writer would create version gaps).
   */
  async saveEngineBlock(block: EngineBlock): Promise<void> {
    try {
      this.engineBlockVersionCounter++;
      this.saveEngineBlockVersion();
      await this.db.put('engineblocks', {
        hash: block.hash, accountId: block.accountId, index: block.index,
        blockHex: bytesToHex(encodeBlock(block)), _engVersion: this.engineBlockVersionCounter,
      });
    } catch { /* best-effort local persistence */ }
  }

  /** All persisted engine blocks, decoded, sorted by (accountId, index) so opens precede dependents. */
  async loadAllEngineBlocks(): Promise<EngineBlock[]> {
    try {
      const rows = await this.db.getAll('engineblocks');
      return this.sortEngineBlocks(rows.map(r => decodeBlock(hexToBytes(r.blockHex))));
    } catch { return []; }
  }

  /** Engine blocks written after `sinceVersion` (exclusive) — O(new), via byEngVersion index. */
  async loadEngineBlocksSince(sinceVersion: number): Promise<EngineBlock[]> {
    try {
      const rows = await (this.db as IDBPDatabase<any>).getAllFromIndex( // eslint-disable-line @typescript-eslint/no-explicit-any
        'engineblocks', 'byEngVersion', IDBKeyRange.lowerBound(sinceVersion, true),
      );
      return this.sortEngineBlocks((rows as NeuronDB['engineblocks'][]).map(r => decodeBlock(hexToBytes(r.blockHex))));
    } catch { return []; }
  }

  private sortEngineBlocks(blocks: EngineBlock[]): EngineBlock[] {
    return blocks.sort((a, b) => a.accountId === b.accountId ? a.index - b.index : (a.accountId < b.accountId ? -1 : 1));
  }

  /** Ask the shard's holders for an account's blocks after `haveIndex`. */
  requestEngineDelta(accountId: string, haveIndex: number, shard: number): void {
    if (!this.running) return;
    this.publish(topicEngineDeltaReq(this.network, shard), { accountId, haveIndex, shard });
  }

  /** Serve a delta request: re-broadcast held blocks of `accountId` after `haveIndex`, in order. */
  async serveEngineDelta(accountId: string, haveIndex: number, shard: number): Promise<void> {
    if (!this.running) return;
    try {
      const rows = await (this.db as IDBPDatabase<any>).getAllFromIndex( // eslint-disable-line @typescript-eslint/no-explicit-any
        'engineblocks', 'byAccount', accountId,
      ) as NeuronDB['engineblocks'][];
      rows
        .filter(r => r.index > haveIndex)
        .sort((a, b) => a.index - b.index)
        .forEach(r => this.publish(topicEngineBlocks(this.network, shard), { blockHex: r.blockHex, _gen: this.generation }));
    } catch { /* nothing to serve */ }
  }

  private serializeBlock(block: AccountBlock): Record<string, unknown> {
    return {
      hash: block.hash, accountPub: block.accountPub, index: block.index,
      type: block.type, previousHash: block.previousHash, balance: block.balance,
      timestamp: block.timestamp, signature: block.signature,
      recipient: block.recipient || '', amount: block.amount ?? 0,
      sendBlockHash: block.sendBlockHash || '', sendFrom: block.sendFrom || '',
      receiveAmount: block.receiveAmount ?? 0, faceMapHash: block.faceMapHash || '',
      contractData: block.contractData || '', contentCid: block.contentCid || '',
      updateData: block.updateData || '',
      relayCredentials: block.relayCredentials ? JSON.stringify(block.relayCredentials) : '',
    };
  }

  private static readonly VALID_BLOCK_TYPES = new Set([
    'open', 'send', 'receive', 'deploy', 'call',
    'storage-register', 'storage-deregister', 'storage-settle',
    'update',
  ]);

  private deserializeBlock(data: Record<string, unknown>): AccountBlock | null {
    try {
      if (!data.hash || !data.accountPub) return null;
      const type = String(data.type);
      if (!Libp2pNetwork.VALID_BLOCK_TYPES.has(type)) return null;
      return {
        hash: String(data.hash), accountPub: String(data.accountPub),
        index: Number(data.index), type: type as AccountBlock['type'],
        previousHash: String(data.previousHash), balance: Number(data.balance),
        timestamp: Number(data.timestamp), signature: String(data.signature),
        recipient: data.recipient ? String(data.recipient) : undefined,
        amount: data.amount ? Number(data.amount) : undefined,
        sendBlockHash: data.sendBlockHash ? String(data.sendBlockHash) : undefined,
        sendFrom: data.sendFrom ? String(data.sendFrom) : undefined,
        receiveAmount: data.receiveAmount ? Number(data.receiveAmount) : undefined,
        faceMapHash: data.faceMapHash ? String(data.faceMapHash) : undefined,
        contractData: data.contractData ? String(data.contractData) : undefined,
        contentCid: data.contentCid ? String(data.contentCid) : undefined,
        updateData: data.updateData ? String(data.updateData) : undefined,
        relayCredentials: data.relayCredentials ? (() => { try { return JSON.parse(String(data.relayCredentials)); } catch { return undefined; } })() : undefined,
      };
    } catch { return null; }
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

  async saveFileIndexRecord(record: FileIndexRecord): Promise<void> {
    try { await (this.db as IDBPDatabase<any>).put('fileIndex', record); } catch { /* ignore */ }
  }

  async loadFileIndex(): Promise<FileIndexRecord[]> {
    try { return await (this.db as IDBPDatabase<any>).getAll('fileIndex'); } catch { return []; }
  }

  async deleteFileIndexRecord(cid: string): Promise<void> {
    try { await (this.db as IDBPDatabase<any>).delete('fileIndex', cid); } catch { /* ignore */ }
  }

  getStats(): NetworkStats {
    return { peerId: this.peerId, peerCount: this.trackedPeers.size, isRunning: this.running, synapses: NUM_SYNAPSES, startedAt: this.startedAt };
  }

  isRunning(): boolean { return this.running; }
}
