/**
 * NeuronChain relay / super-node (`npm run relay`, run via tsx). Ports: PORT
 * (9090) libp2p WebSocket, +1 TCP, +2 HTTP API. Roles: circuit relay v2 + DHT
 * server + GossipSub router; personhood ATTESTER (/face-verify); recovery-share
 * custodian; archive (engine blocks, account/file records, key blobs) behind the
 * verified archive queries. docs/SUPERNODE.md.
 *
 * ⚠ Typechecked (tsconfig.relay.json) but covered by no tests: keep logic in pure src/ modules.
 */

import { createLibp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { WebSockets as WsMatcher, WebSocketsSecure as WssMatcher } from '@multiformats/multiaddr-matcher';
import { tcp } from '@libp2p/tcp';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@libp2p/yamux';
import { circuitRelayServer } from '@libp2p/circuit-relay-v2';
import { gossipsub } from '@chainsafe/libp2p-gossipsub';
import { identify } from '@libp2p/identify';
import { kadDHT } from '@libp2p/kad-dht';
import { ping } from '@libp2p/ping';
import { generateKeyPair, privateKeyFromRaw } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { promises as fs } from 'fs';
import { createHmac } from 'crypto';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { applyGossipsubCompat } from '../src/network/gossipsub-compat.js';
import { randomBytes, randomUUID } from 'crypto';
// Engine identity: this server signs engine personhood attestations.
import { createAttestation } from '../src/engine/core/attestation.js';
import { deriveCommitment } from '../src/engine/core/identity.js';
import { publicKeyFromPrivate as enginePublicKeyFromPrivate, verify as engineVerify } from '../src/engine/core/keys.js';
import { bytesToHex, hexToBytes } from '../src/engine/core/hash.js';
// Archival: persist every engine block seen (via topic mirroring) and serve delta
// requests, so chains survive their shard's light clients going offline.
import { decodeBlock, encodeBlock, verifyBlock } from '../src/engine/core/block.js';
import { selectDiscoveryBlocks } from '../src/engine/content/provider-discovery.js';
import {
  selectFileRecords, isWellFormedFileRecord, payloadFor, countLiveFiles, tombstoneExpired,
} from '../src/engine/content/file-index.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { BackfillLimiter } from '../src/engine/net/archive-backfill.js';
import { getShard } from '../src/engine/core/partition.js';
import { peerRelayHttpBase } from '../src/network/account-resolver.js';
import { sweepExpiredWindows, windowExpired } from '../src/engine/net/window-limiter.js';
import { trimOldest } from '../src/engine/net/bounded-store.js';
// Recovery-share release rules: pure and vitest-pinned.
import { drawRecoverySequence, verifyTrajectory } from '../src/core/recovery-challenge.js';
import type { TrajectoryProof } from '../src/core/recovery-challenge.js';
import type { FileRecord } from '../src/engine/content/file-index.js';
import type { WindowEntry } from '../src/engine/net/window-limiter.js';
import type { IncomingMessage } from 'http';

// gossipsub 14.x ↔ libp2p 3.x interop shims, shared with the browser build
// (src/network/gossipsub-compat.ts).
applyGossipsubCompat();

const PORT = parseInt(process.env.PORT || '9090', 10);
// All runtime state (identity keys, face DB, archives, logs) lives under one
// gitignored directory; each *_FILE env var overrides one path.
const DATA_DIR = process.env.RELAY_DATA_DIR || '.relay-data';
const inData = (name: string) => `${DATA_DIR}/${name}`;
const PEER_ID_FILE = process.env.PEER_ID_FILE || inData('.relay-peer-id.json');
// Comma-separated list of peer relay multiaddrs (must include /p2p/<peerId> suffix).
// Example: PEER_RELAYS=/dns4/relay2.example.com/tcp/9090/ws/p2p/<peerId2>
const PEER_RELAYS = (process.env.PEER_RELAYS || '').split(',').filter(Boolean);
const SIGNING_KEY_FILE = process.env.SIGNING_KEY_FILE || inData('.relay-signing-key.json');
const FACE_DB_FILE = process.env.FACE_DB_FILE || inData('.relay-face-db.json');
const ATTESTER_KEY_FILE = process.env.ATTESTER_KEY_FILE || inData('.relay-attester-key.json');
// Engine-block archive; ARCHIVE=0 disables it (pure relay). A JSON file is a
// testnet stopgap — swap for LevelDB/SQLite as chains grow (docs/SUPERNODE.md).
const ENGINE_BLOCKS_FILE = process.env.ENGINE_BLOCKS_FILE || inData('.relay-engine-blocks.json');
// Key-blob archive, so a wiped device can recover with no peer online. Safe to
// serve: a v3 blob needs face+PIN+share, and the share is never in it. HTTP only,
// per-IP limited (G3: the keyblobs gossip topic is gone).
const KEYBLOBS_FILE = process.env.KEYBLOBS_FILE || inData('.relay-keyblobs.json');
// Recovery shares (v3): the third key factor, nid-bound at store time. ⚠ The most
// sensitive file here after the identity keys — 0o600, never logged, served only
// through the face-gated release endpoint.
const RECOVERY_SHARES_FILE = process.env.RECOVERY_SHARES_FILE || inData('.relay-recovery-shares.json');
// Account-record archive (G1 directory tier, `/resolve`). Records are
// self-signed by the account's engine key and clients re-verify them.
const ACCOUNTS_FILE = process.env.ACCOUNTS_FILE || inData('.relay-accounts.json');
// Username registry (attester-enforced): a name belongs to the first HUMAN (nid)
// attested for it; a different human's claim is rejected.
const USERNAMES_FILE = process.env.USERNAMES_FILE || inData('.relay-usernames.json');
// File-record archive: clients keep only their own records and ask `/files`
// for the rest (src/engine/content/file-index.ts).
const FILES_FILE = process.env.FILES_FILE || inData('.relay-files.json');
// TURN shared secret, made on the box by the coturn setup (gitignored). Absent =
// no TURN here; /turn-credentials 404s and clients fall back to STUN.
const TURN_SECRET_FILE = process.env.TURN_SECRET_FILE || inData('.relay-turn-secret');
const TURN_PORT = Number(process.env.TURN_PORT || 3478);
const TURN_TTL_SECONDS = 3600;
// TURN address for clients; defaults to the request's Host header (right for
// raw-IP boxes). Set it behind a proxy with a different name.
const PUBLIC_HOST = process.env.PUBLIC_HOST || '';
// The first OPERATOR_COUNT accounts attested become "operators", the only ones
// whose signed reset wipes this relay. Re-elected after each wipe.
const OPERATORS_FILE = process.env.OPERATORS_FILE || inData('.relay-operators.json');
const RELOAD_LOG_FILE = process.env.RELOAD_LOG_FILE || inData('reload.log');
/** `/log-reload` bounds — see the handler. */
const RELOAD_LOG_MAX_LINE = 1_024;
const RELOAD_LOG_MAX_BYTES = 1_048_576;
const OPERATOR_COUNT = 3;
const ARCHIVE_ENABLED = process.env.ARCHIVE !== '0';
// Per-block/per-request logs only with DEBUG_ARCHIVE=1; startup and reset lines always.
const DEBUG_ARCHIVE = process.env.DEBUG_ARCHIVE === '1';
const dlog = (...args: unknown[]) => { if (DEBUG_ARCHIVE) console.log(...args); };

// Must match PROTOCOL_VERSION in src/network/libp2p-network.ts
const PROTOCOL_VERSION = 'v1';

// ── Face-verify session store ─────────────────────────────────────────────────
// The client performs every expression plus a head turn in random order; this
// draw only picks the turn DIRECTION (and is the per-attestation session nonce).
const CHALLENGE_TYPES = ['look-left', 'look-right'];
// 15 min, not 5: the challenge precedes the whole capture flow (framing, depth
// sweep, five actions, three samples), and a careful run passed 5 min → opaque 400.
const CHALLENGE_TTL_MS = 15 * 60 * 1000;
const IP_WINDOW_MS = 24 * 60 * 60 * 1000;
// Per-IP attestations per 24h — with FACE_MAX, the relay's Sybil defence.
// In-memory: a relay restart resets it; only loopback is exempt (isLoopbackIp).
const IP_MAX_PER_DAY = { testnet: 24, mainnet: 12 };
// Max accounts per face: mainnet 1 (one-human-one-account), testnet 3. Slots are
// provisional until the open block lands (FACE_USE_TTL_MS). FACE_MAX_TESTNET
// overrides (2 makes the limit testable in 3 enrollments).
const FACE_MAX = { testnet: Number(process.env.FACE_MAX_TESTNET) || 3, mainnet: 1 };
/** "Same face" on RAW descriptors — must equal the client's MATCH_THRESHOLD (ARCHITECTURE.md §10.6). */
const FACE_MATCH_THRESHOLD = 0.45;
/** challengeId → { type, createdAt, ip, used } */
const challengeSessions = new Map();
/** ip → { count, windowStart } */
const ipVerifyLog = new Map();
/**
 * Persistent face DB: { descriptor: number[128], count, network, nid }, matched
 * by distance (findMatchingFace). Never by hash: descriptors shift between
 * sessions, so the same face hashes differently.
 */
interface FaceEntry { descriptor: number[]; count: number; network: string; nid?: string }
let faceDescriptorDB: FaceEntry[] = [];

/**
 * Crash-safe write: temp file + fsync, previous copy to `.bak`, atomic rename.
 * Key material passes mode 0o600. Failures are logged loudly, never swallowed.
 */
async function atomicWrite(file: string, data: string, mode = 0o644) {
  const tmp = `${file}.tmp`;
  try {
    const fh = await fs.open(tmp, 'w', mode);
    try {
      await fh.writeFile(data);
      await fh.chmod(mode);   // enforce perms even if tmp pre-existed from a prior crash
      await fh.sync();        // fsync: durably flush before the rename
    } finally {
      await fh.close();
    }
    await fs.copyFile(file, `${file}.bak`).catch(() => {}); // rollback point (best-effort; absent on first write)
    await fs.rename(tmp, file);
  } catch (e) {
    console.error(`[Relay] FAILED to persist ${file}: ${(e as { message?: unknown } | null | undefined)?.message ?? e}`);
  }
}

async function loadFaceDB() {
  try {
    faceDescriptorDB = JSON.parse(await fs.readFile(FACE_DB_FILE, 'utf8'));
    console.log(`[FaceVerify] Loaded face DB: ${faceDescriptorDB.length} enrolled face(s)`);
  } catch { faceDescriptorDB = []; }
}

async function saveFaceDB() {
  await atomicWrite(FACE_DB_FILE, JSON.stringify(faceDescriptorDB));
}

// ── Engine-block archival ─────────────────────────────────────────────────────
// hash → { accountId, index, shard, network, blockHex, type?, recipient?, tokenId? }.
const engineBlockStore = new Map();
let engineStoreDirty = false;
// `${network}:${accountId}:${index}` → hash. Two hashes at one height = a
// double-spend. Since G2 recipients hold no sender chains, so forks are noticed
// HERE and both blocks gossiped on the shard's conflict topic (clients verify, fraud.ts).
const engineHeightIndex = new Map();
// Set in main() once pubsub exists.
let publishConflict: ((network: string, shard: number, aHex: string, bHex: string) => void) | null = null;

// One evidence publish per forked height, not per sibling (the first pair
// freezes the account everywhere). Cleared with the archive on a wipe.
const conflictAnnounced = new Set();

interface EngineRow {
  hash: string; accountId: string; index: number; shard: number; network: string; blockHex: string;
  type?: string; recipient?: string; tokenId?: string;
}

/** Height-index a stored row; publish conflict evidence if a sibling exists. */
function indexEngineRow(row: EngineRow) {
  const hkey = `${row.network}:${row.accountId}:${row.index}`;
  const prior = engineHeightIndex.get(hkey);
  if (prior && prior !== row.hash) {
    if (conflictAnnounced.has(hkey)) return;
    conflictAnnounced.add(hkey);
    const sibling = engineBlockStore.get(prior);
    console.log(`[Archive] CONFLICT acct=${row.accountId.slice(0, 12)}… idx=${row.index} — publishing evidence`);
    if (sibling && publishConflict) publishConflict(row.network, row.shard, sibling.blockHex, row.blockHex);
    return;
  }
  engineHeightIndex.set(hkey, row.hash);
}

async function loadEngineBlocks() {
  try {
    const rows = JSON.parse(await fs.readFile(ENGINE_BLOCKS_FILE, 'utf8'));
    let dropped = 0;
    for (const r of rows) {
      // Re-verify on load: a tampered or corrupt entry is dropped, never served.
      try {
        const block = decodeBlock(hexToBytes(r.blockHex));
        if (block.hash !== r.hash || !verifyBlock(block)) { dropped++; continue; }
      } catch { dropped++; continue; }
      engineBlockStore.set(r.hash, r);
      indexEngineRow(r);
    }
    console.log(`[Archive] Loaded ${engineBlockStore.size} engine block(s)${dropped ? ` (dropped ${dropped} invalid)` : ''}`);
  } catch { /* no archive yet */ }
}

async function saveEngineBlocks() {
  if (!engineStoreDirty) return;
  engineStoreDirty = false;
  await atomicWrite(ENGINE_BLOCKS_FILE, JSON.stringify([...engineBlockStore.values()]));
}
// Flush periodically rather than on every block (archival is append-heavy).
setInterval(() => { saveEngineBlocks().catch(() => {}); }, 5_000);

/** Parse the network segment from a topic: neuronchain/{version}/{network}/... */
function networkFromTopic(topic: string) {
  const parts = topic.split('/');
  return parts.length > 2 ? parts[2] : 'testnet';
}

// ── Face-slot accounting (abandoned attempts must not burn a slot) ───────────
// A verify spends a face slot AND claims the username, but most attempts never
// become an account. Both stay PROVISIONAL until the open block is archived and
// are released after FACE_USE_TTL_MS.
const pendingFaceUses = new Map();   // accountId → { nid, username, at, network }
const FACE_USE_TTL_MS = 5 * 60 * 1000;

function releaseStaleFaceUses() {
  const now = Date.now();
  // Local: saveFaceDB() has no module-level dirty bit.
  let faceDbDirty = false;
  for (const [accountId, use] of pendingFaceUses) {
    if (now - use.at < FACE_USE_TTL_MS) continue;
    pendingFaceUses.delete(accountId);
    const entry = faceDescriptorDB.find(e => e.nid === use.nid && e.network === use.network);
    if (entry && entry.count > 0) {
      entry.count--;
      faceDbDirty = true;
      console.log(`[Attester] released unused face slot for acct=${String(accountId).slice(0, 12)}… → ${entry.count}`);
    }
    // Only release the name if it is still held by THIS abandoned attempt.
    const claim = use.username && usernameRegistry.get(use.username);
    if (claim && claim.accountId === accountId) {
      usernameRegistry.delete(use.username);
      usernameDirty = true;
      console.log(`[Attester] released unused username "${use.username}"`);
    }
  }
  if (faceDbDirty) saveFaceDB().catch(() => {});
  if (usernameDirty) saveUsernames().catch(() => {});
}
setInterval(releaseStaleFaceUses, 60_000);

/**
 * Archive backfill: on a MISS, ask peers — never sync-on-rejoin, which is
 * O(archive) (ARCHITECTURE.md §6.3). Fire-and-forget: the missed request still
 * answers as a miss, and the blocks arrive via gossip, verified by
 * `archiveEngineBlock`, so the NEXT query succeeds. The limiter stops a URL
 * scan becoming federation-wide gossip.
 */
const backfill = new BackfillLimiter();

/**
 * Set once libp2p is up. Module scope because HTTP handlers run outside the
 * libp2p closure (reaching for `pubsub` there threw on the first miss).
 */
let pubsubRef: { subscribe(topic: string): void; publish(topic: string, data: Uint8Array): Promise<unknown> } | null = null;

/**
 * Peers' HTTP APIs. Record stores (directory, file index) backfill over the
 * same GET endpoints a client uses, fed through the same verifying archive
 * functions, so a lying peer can hand us nothing we keep.
 */
const PEER_HTTP_BASES = PEER_RELAYS.map(peerRelayHttpBase).filter(Boolean);

/** A peer's JSON answer, unverified: any JSON value, and property reads are safe on all but null. */
type PeerJson = Record<string, unknown> | null;

async function fetchFromPeers(path: string): Promise<PeerJson> {
  for (const base of PEER_HTTP_BASES) {
    try {
      const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) continue;
      return await res.json() as PeerJson;
    } catch { /* peer down or slow — try the next */ }
  }
  return null;
}

/** Heal a missing account or file record from a peer: same limiter, same fire-and-forget rule. */
function requestRecordBackfill(kind: 'account' | 'file', query: string, network: string) {
  if (!ARCHIVE_ENABLED || PEER_HTTP_BASES.length === 0) return;
  const key = `${network}:${kind}:${query}`;
  const decision = backfill.request(key);
  if (!decision.ask) {
    dlog(`[Backfill] not asking peers for ${kind} ${query.slice(0, 24)}: ${decision.reason}`);
    return;
  }
  void (async () => {
    if (kind === 'account') {
      const rec = await fetchFromPeers(`/resolve?${query}&network=${network}`);
      // Settle only on a record the archive accepted (it re-verifies the
      // owner's signature): a peer answering with garbage must not switch
      // backfill off for this key.
      if (rec && rec.pub && archiveAccountRecord(rec, network)) {
        backfill.settle(key);
        console.log(`[Backfill] healed account ${String(rec.pub).slice(0, 12)}… from a peer`);
      }
    } else if (kind === 'file') {
      const body = await fetchFromPeers(`/files?${query}&network=${network}`);
      const rows = body && Array.isArray(body.records) ? body.records : [];
      let stored = 0;
      for (const r of rows) { if (await archiveFileRecord(r, network)) stored++; }
      if (stored > 0) {
        backfill.settle(key);
        console.log(`[Backfill] healed ${stored} file record(s) from a peer`);
      }
    }
  })();
}

/**
 * Heal inbound-transfer discovery, keyed by RECIPIENT: ask a peer's
 * `/pending-sends`, then chain-backfill each named sender. The peer's list is
 * only a HINT; every block is verified on ingest. Only for recipients whose
 * record we hold — an empty answer is the common case, and a stranger is a scan.
 */
function requestInboundBackfill(pub: string, network: string) {
  if (!ARCHIVE_ENABLED || PEER_HTTP_BASES.length === 0) return;
  if (!accountStore.has(`${network}:${pub}`)) {
    dlog(`[Backfill] not asking for inbound to ${pub.slice(0, 12)}…: account unknown here`);
    return;
  }
  const key = `${network}:inbound:${pub}`;
  const decision = backfill.request(key);
  if (!decision.ask) {
    dlog(`[Backfill] not asking for inbound to ${pub.slice(0, 12)}…: ${decision.reason}`);
    return;
  }
  void (async () => {
    const body = await fetchFromPeers(`/pending-sends?pub=${encodeURIComponent(pub)}&network=${network}`);
    const sends = body && Array.isArray(body.sends) ? body.sends : [];
    const senders = [...new Set(sends.map(x => x && x.sender).filter(Boolean))];
    if (senders.length === 0) {
      // Logged so "asked, nothing there" differs from "never asked".
      dlog(`[Backfill] peer agrees there is no inbound for ${pub.slice(0, 12)}…`);
      return;
    }
    backfill.settle(key);
    console.log(`[Backfill] a peer knows ${senders.length} sender(s) with inbound for `
      + `${pub.slice(0, 12)}… — backfilling their chains`);
    for (const sender of senders) {
      // Through the ordinary limiter, so this cannot fan out without bound.
      let haveIndex = -1;
      for (const r of engineBlockStore.values()) {
        if (r.network === network && r.accountId === sender && r.index > haveIndex) haveIndex = r.index;
      }
      requestArchiveBackfill(sender, network, haveIndex);
    }
  })();
}

function requestArchiveBackfill(accountId: string, network: string, haveIndex: number) {
  if (!ARCHIVE_ENABLED || !accountId) return;
  if (!pubsubRef) { dlog('[Backfill] libp2p not up yet — skipping'); return; }
  const key = `${network}:${accountId}`;
  const decision = backfill.request(key);
  if (!decision.ask) {
    dlog(`[Backfill] not asking for ${accountId.slice(0, 12)}…: ${decision.reason}`);
    return;
  }
  const shard = getShard(accountId);
  const topic = `neuronchain/${PROTOCOL_VERSION}/${network}/engine-delta-req/${shard}`;
  const payload = JSON.stringify({ accountId, shard, haveIndex });

  // SUBSCRIBE FIRST, then publish after the subscription travels: peers join a
  // shard topic only on seeing a subscriber (the mirror below), so publishing to
  // an unjoined topic goes nowhere. 1.5 s ≈ a gossipsub heartbeat plus slack
  // (mesh formation takes 1-3 heartbeats).
  try { pubsubRef.subscribe(topic); } catch { /* already subscribed */ }
  setTimeout(() => {
    pubsubRef?.publish(topic, new TextEncoder().encode(payload)).catch(() => {});
  }, 1_500);

  console.log(`[Backfill] asked peers for ${accountId.slice(0, 12)}… `
    + `shard=${shard} have=${haveIndex} (${decision.reason})`);
}

function archiveEngineBlock(blockHex: string, network: string) {
  if (!ARCHIVE_ENABLED || !blockHex) return;
  let block;
  try { block = decodeBlock(hexToBytes(blockHex)); } catch { return; }
  if (!verifyBlock(block)) return;
  if (engineBlockStore.has(block.hash)) return;
  const row = {
    hash: block.hash, accountId: block.accountId, index: block.index,
    shard: block.shard, network, blockHex,
    // Denormalized so /pending-sends, /token and /providers scan without decoding;
    // older rows lacking them are decoded on demand and backfilled.
    type: block.type, recipient: block.recipient, tokenId: block.tokenId,
  };
  engineBlockStore.set(block.hash, row);
  indexEngineRow(row);
  engineStoreDirty = true;
  // Settle on the DATA arriving, never a peer's acknowledgement.
  backfill.settle(`${network}:${block.accountId}`);
  // The account exists — its face slot is now permanent.
  if (block.type === 'open') pendingFaceUses.delete(block.accountId);
  dlog(`[Archive] Stored ${block.type} acct=${block.accountId.slice(0, 12)}… idx=${block.index} shard=${block.shard}`);
}

// ── Key-blob archival ─────────────────────────────────────────────────────────
// pub → { ...blob, network }; a wiped device fetches its blob from here.
const keyBlobStore = new Map();
let keyBlobDirty = false;
const blobTs = (b: { updatedAt?: unknown; createdAt?: unknown } | null | undefined) => Number(b?.updatedAt ?? b?.createdAt ?? 0);

async function loadKeyBlobs() {
  try {
    for (const b of JSON.parse(await fs.readFile(KEYBLOBS_FILE, 'utf8'))) keyBlobStore.set(b.pub, b);
    console.log(`[Archive] Loaded ${keyBlobStore.size} key-blob(s)`);
  } catch { /* none yet */ }
}

async function saveKeyBlobs() {
  if (!keyBlobDirty) return;
  keyBlobDirty = false;
  await atomicWrite(KEYBLOBS_FILE, JSON.stringify([...keyBlobStore.values()]));
}
setInterval(() => { saveKeyBlobs().catch(() => {}); }, 5_000);

// ── Recovery shares (pinVersion=3 custody split) ──────────────────────────────
// `${network}:${accountId}` → { accountId, nid, network, shareHex, ts,
//                               fails, lockedUntil }
//
// The third key factor (src/core/face-store.ts). Released ONLY to a live face
// whose nid matches the store-time binding, under a backoff no client can reset
// (the browser lockout is cleared with site data). Backoff state persists in the record.
const recoveryShareStore = new Map();
let recoverySharesDirty = false;

async function loadRecoveryShares() {
  try {
    for (const r of JSON.parse(await fs.readFile(RECOVERY_SHARES_FILE, 'utf8'))) {
      recoveryShareStore.set(`${r.network}:${r.accountId}`, r);
    }
    console.log(`[Recovery] Loaded ${recoveryShareStore.size} recovery share(s)`);
  } catch { /* none yet */ }
}

async function saveRecoveryShares() {
  if (!recoverySharesDirty) return;
  recoverySharesDirty = false;
  // 0o600 like the identity keys: this file turns a leaked PIN into an account.
  await atomicWrite(RECOVERY_SHARES_FILE, JSON.stringify([...recoveryShareStore.values()]), 0o600);
}
setInterval(() => { saveRecoveryShares().catch(() => {}); }, 5_000);

/**
 * The client's pin-crypto schedule (3 free, then 30 s·4^(n-4) for failure n,
 * capped at 24 h), enforced HERE where clearing IndexedDB cannot undo it.
 */
function releaseBackoffMs(fails: number) {
  if (fails <= 3) return 0;
  return Math.min(86_400_000, Math.round(30_000 * Math.pow(4, fails - 4)));
}

/** The accountId whose nid this relay bound at attestation time, if any. */
function nidForAccount(accountId: string) {
  const pending = pendingFaceUses.get(accountId);
  if (pending?.nid) return pending.nid;
  // Attestation consumed (open block landed) → the persistent username registry
  // still maps the human: entries are { accountId, nid }.
  for (const claim of usernameRegistry.values()) {
    if (claim && claim.accountId === accountId && claim.nid) return claim.nid;
  }
  return null;
}

/**
 * ECDH-wrap the share to the client's ephemeral P-256 key: the relays speak
 * plain HTTP, and a share sniffed once is lost forever. Fresh relay ephemeral
 * per response; AES key = SHA-256(ECDH x-coordinate).
 */
async function wrapShareForClient(shareHex: string, clientEphPubHex: string) {
  const subtle = globalThis.crypto.subtle;
  const clientPub = await subtle.importKey(
    'raw', hexToBytes(clientEphPubHex), { name: 'ECDH', namedCurve: 'P-256' }, false, [],
  );
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: clientPub }, eph.privateKey, 256);
  const aesRaw = await subtle.digest('SHA-256', bits);
  const aes = await subtle.importKey('raw', aesRaw, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, aes, hexToBytes(shareHex));
  const ephRaw = new Uint8Array(await subtle.exportKey('raw', eph.publicKey));
  return { ephPub: bytesToHex(ephRaw), iv: bytesToHex(iv), ct: bytesToHex(new Uint8Array(ct)) };
}

// Per-IP caps for recovery endpoints, separate from enrollment so neither burns
// the other's quota. In-memory, loopback exempt. Release is the tighter: it is
// the endpoint an attacker must talk to.
const ipReleaseLog = new Map();   // ip → { count, windowStart }
const ipBlobLog = new Map();      // ip → { count, windowStart }
const RELEASE_IP_MAX_PER_DAY = 30;
const BLOB_IP_MAX_PER_DAY = 60;

/**
 * Sweep the IP-keyed limiter maps: their size is a number the abuser picks
 * (an IPv6 /64 is 2^64 keys) — SCREENING.md §1. Dropping an expired window
 * cannot change a decision (window-limiter.test.ts). On a timer, never per
 * request (that would put O(entries) on the hot path).
 */
const IP_LOG_SWEEP_MS = 10 * 60 * 1000;
setInterval(() => {
  const dropped = sweepExpiredWindows(ipVerifyLog, IP_WINDOW_MS)
    + sweepExpiredWindows(ipReleaseLog, IP_WINDOW_MS)
    + sweepExpiredWindows(ipBlobLog, IP_WINDOW_MS);
  if (dropped > 0) {
    dlog(`[Limits] swept ${dropped} expired IP window(s) — `
      + `${ipVerifyLog.size + ipReleaseLog.size + ipBlobLog.size} live`);
  }
}, IP_LOG_SWEEP_MS).unref?.();

function checkAndRecordIp(log: Map<string, WindowEntry>, ip: string, max: number) {
  if (isLoopbackIp(ip)) return true;
  const now = Date.now();
  const entry = log.get(ip);
  if (!entry || windowExpired(entry, IP_WINDOW_MS, now)) {
    log.set(ip, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= max) return false;
  entry.count++;
  return true;
}

// ── Account-record archive (G1 directory tier) ───────────────────────────────
// `${network}:${pub}` → record. Only ENGINE-VERIFIED records (self-signed
// `account:{pub}:{username}:{createdAt}:{faceMapHash}`), so a forgery cannot
// evict a real one.
const accountStore = new Map();
let accountsDirty = false;

async function loadAccounts() {
  try {
    for (const r of JSON.parse(await fs.readFile(ACCOUNTS_FILE, 'utf8'))) {
      if (r && r.pub && r.network) accountStore.set(`${r.network}:${r.pub}`, r);
    }
    console.log(`[Archive] Loaded ${accountStore.size} account record(s)`);
  } catch { /* none yet */ }
}
async function saveAccounts() {
  if (!accountsDirty) return;
  accountsDirty = false;
  await atomicWrite(ACCOUNTS_FILE, JSON.stringify([...accountStore.values()]));
}
setInterval(() => { saveAccounts().catch(() => {}); }, 5_000);

/** Archive an account record (verified, newest wins); true iff it was stored. */
function archiveAccountRecord(acc: Record<string, unknown> | null | undefined, network: string): boolean {
  if (!ARCHIVE_ENABLED || !acc || !acc.pub || !acc.username) return false;
  const payload = `account:${acc.pub}:${acc.username}:${acc.createdAt}:${acc.faceMapHash}`;
  try {
    if (!acc._sig || !engineVerify(String(acc._sig), payload, String(acc.pub))) return false;
  } catch { return false; }
  const key = `${network}:${acc.pub}`;
  const existing = accountStore.get(key);
  // Owner-only publishing + per-publisher monotonic _version ⇒ newest wins.
  if (existing && Number(acc._version ?? 0) < Number(existing._version ?? 0)) return false;
  accountStore.set(key, { ...acc, network });
  accountsDirty = true;
  dlog(`[Archive] Stored account record user=${acc.username} acct=${String(acc.pub).slice(0, 12)}…`);
  return true;
}

// ── File-record archive ───────────────────────────────────────────────────────
// fileKey() → record. Only uploader-SIGNED records (engine key, payload rebuilt
// from the record's own fields, so an inflated size cannot ride a valid
// signature) — else forgeries could evict real ones.
const fileStore = new Map();
let filesDirty = false;
// Big but bounded, and never silent: past this the oldest are dropped AND logged.
const MAX_FILE_RECORDS = 200_000;
// Overflow trims to MAX - headroom, so the full-store sort runs once per 2,000
// writes rather than on every gossiped record (bounded-store.ts).
const FILE_TRIM_HEADROOM = 2_000;
// Tombstone retirement is a full scan, so it runs on a timer, never per write.
const TOMBSTONE_SWEEP_MS = 60_000;

async function loadFiles() {
  try {
    for (const r of JSON.parse(await fs.readFile(FILES_FILE, 'utf8'))) {
      if (r && r.cid && r.network) fileStore.set(fileKey(r.network, r), r);
    }
    console.log(`[Archive] Loaded ${fileStore.size} file record(s)`);
  } catch { /* none yet */ }
}
async function saveFiles() {
  if (!filesDirty) return;
  filesDirty = false;
  await atomicWrite(FILES_FILE, JSON.stringify([...fileStore.values()]));
}
setInterval(() => { saveFiles().catch(() => {}); }, 5_000);

/**
 * Retire expired tombstones, or the archive grows one row per deletion forever.
 * ⚠ The retention assumed a node absent past its lease discards foreign bytes
 * on rejoin; planRejoin KEEPS them since 2026-09-21, so a node away longer than
 * the retention may never learn of a withdrawal. A tombstone outlives its cut
 * by at most one sweep interval, which only ever errs toward telling a holder.
 */
function retireExpiredTombstones(now = Date.now()) {
  let expired = 0;
  for (const [k, v] of fileStore) {
    if (tombstoneExpired(v, now)) { fileStore.delete(k); expired++; }
  }
  if (expired > 0) {
    filesDirty = true;
    console.log(`[Archive] Retired ${expired} expired tombstone(s)`);
  }
}
setInterval(retireExpiredTombstones, TOMBSTONE_SWEEP_MS).unref?.();

/** Verify a file record's signature against the uploader's ENGINE id (compressed hex, not a JWK). */
function verifyFileSignature(signature: unknown, pub: unknown, payload: string) {
  try { return engineVerify(String(signature), payload, String(pub)); } catch { return false; }
}

/**
 * One row per (network, CID, uploader): a timestamp may only order its own
 * signer's records (keyed on CID alone, a future-dated tombstone from anyone
 * replaced the owner's record — SCREENING.md §15).
 */
function fileKey(network: string, rec: Pick<FileRecord, 'cid' | 'uploaderPub'>) { return `${network}:${rec.cid}:${rec.uploaderPub}`; }
/**
 * Admission bound on a record's claimed time (sim/liveness-evidence.ts → T2),
 * checked on first sight only, never on reload. A far-future row would outrank
 * every honest one and never reach its retention cut.
 */
const MAX_FUTURE_SKEW_MS = 5 * 60_000;

/** Archive a file record (verified, newest per uploader wins); true iff it was stored. */
async function archiveFileRecord(rec: unknown, network: string): Promise<boolean> {
  if (!ARCHIVE_ENABLED || !isWellFormedFileRecord(rec)) return false;
  if (Number(rec.timestamp) > Date.now() + MAX_FUTURE_SKEW_MS) return false;
  const key = fileKey(network, rec);
  const existing = fileStore.get(key);
  // Newest wins within ONE uploader, and a stale re-announcement can never
  // revive that uploader's withdrawal.
  if (existing && Number(existing.timestamp) >= Number(rec.timestamp)) return false;
  if (!verifyFileSignature(rec.signature, rec.uploaderPub, payloadFor(rec))) return false;
  // A tombstone is stored, not deleted: an absent row cannot tell a holder it was withdrawn.
  fileStore.set(key, { ...rec, network });
  filesDirty = true;
  // O(1) per write: expired tombstones go on TOMBSTONE_SWEEP_MS, and the cap
  // sorts only when a write pushes the store past it (amortized by headroom).
  const dropped = trimOldest(fileStore, MAX_FILE_RECORDS, FILE_TRIM_HEADROOM, (r) => Number(r.timestamp));
  if (dropped > 0) console.log(`[Archive] File store at cap — dropped ${dropped} oldest record(s)`);
  dlog(`[Archive] Stored file record cid=${String(rec.cid).slice(0, 16)}…${rec.removed ? ' (withdrawn)' : ''}`);
  return true;
}

// ── Username uniqueness (attester-enforced) ───────────────────────────────────
const usernameRegistry = new Map(); // username (lowercased) → { accountId, nid }
let usernameDirty = false;

async function loadUsernames() {
  try {
    for (const [u, v] of JSON.parse(await fs.readFile(USERNAMES_FILE, 'utf8'))) {
      // username → { accountId, nid }. Normalize the old string-only format.
      usernameRegistry.set(u, typeof v === 'string' ? { accountId: v, nid: undefined } : v);
    }
    console.log(`[Attester] Loaded ${usernameRegistry.size} username(s)`);
  } catch { /* none yet */ }
}
async function saveUsernames() {
  if (!usernameDirty) return;
  usernameDirty = false;
  await atomicWrite(USERNAMES_FILE, JSON.stringify([...usernameRegistry.entries()]));
}
setInterval(() => { saveUsernames().catch(() => {}); }, 5_000);

// ── Operators: first OPERATOR_COUNT accounts attested ─────────────────────────
let operators: string[] = []; // ordered accountIds; only these can wipe the relay
// Current reset epoch — bumped only by an operator-signed reset; served in
// /relay-info so clients (incl. late/offline ones) converge + wipe when behind.
const GENERATION_FILE = process.env.GENERATION_FILE || inData('.relay-generation.json');
let currentGeneration = 0;
async function loadGeneration() {
  try { currentGeneration = Number(JSON.parse(await fs.readFile(GENERATION_FILE, 'utf8'))) || 0; } catch { currentGeneration = 0; }
}
async function loadOperators() {
  try { operators = JSON.parse(await fs.readFile(OPERATORS_FILE, 'utf8')); console.log(`[Attester] Loaded ${operators.length} operator(s)`); } catch { operators = []; }
}
function recordOperator(accountId: string) {
  if (operators.length >= OPERATOR_COUNT || operators.includes(accountId)) return;
  operators.push(accountId);
  atomicWrite(OPERATORS_FILE, JSON.stringify(operators));
  console.log(`[Attester] operator #${operators.length}: ${accountId.slice(0, 12)}…`);
}

/**
 * The full network wipe (operator-signed reset, or a peer relay at a higher
 * generation). Clears every account-derived store; zeroes face slot counts but
 * KEEPS descriptor+nid, so the same human keeps the same nullifier; re-elects
 * operators, whose old accounts the wipe made unrecoverable.
 */
function performNetworkWipe(newGeneration: number, source: string) {
  engineBlockStore.clear(); engineStoreDirty = true;
  backfill.clear();   // the generation changed; what we could not find no longer means anything
  engineHeightIndex.clear(); conflictAnnounced.clear(); // conflict index follows the archive
  keyBlobStore.clear(); keyBlobDirty = true;
  // Shares go with the accounts they unlock: an orphaned third factor is pure attack surface.
  recoveryShareStore.clear(); recoverySharesDirty = true;
  usernameRegistry.clear(); usernameDirty = true;       // free the names
  accountStore.clear(); accountsDirty = true;           // wipe the directory too
  fileStore.clear(); filesDirty = true;                 // and the file index
  for (const e of faceDescriptorDB) e.count = 0;
  pendingFaceUses.clear();                              // provisional holds are moot now
  saveFaceDB().catch(() => {});
  operators = []; atomicWrite(OPERATORS_FILE, JSON.stringify(operators));
  currentGeneration = newGeneration;
  atomicWrite(GENERATION_FILE, JSON.stringify(currentGeneration));
  console.log(`[Archive] WIPED by ${source} → generation ${currentGeneration}`);
}

/** Archive a key-blob from POST /keyblob (keep the newest per account). */
function archiveKeyBlob(blob: Record<string, unknown> | null | undefined, network: string) {
  if (!ARCHIVE_ENABLED || !blob || !blob.pub || !blob.username || !blob.encryptedKeys) return;
  const existing = keyBlobStore.get(blob.pub);
  if (existing && blobTs(existing) >= blobTs(blob)) return;
  keyBlobStore.set(blob.pub, { ...blob, network });
  keyBlobDirty = true;
  dlog(`[Archive] Stored key-blob user=${blob.username} acct=${String(blob.pub).slice(0, 12)}…`);
}

function euclideanDistance(a: number[], b: number[]) {
  let sum = 0;
  for (let i = 0; i < 128; i++) sum += (a[i] - b[i]) ** 2;
  return Math.sqrt(sum);
}

/** The closest stored face within FACE_MATCH_THRESHOLD (raw descriptors), or null for a new face. */
function findMatchingFace(descriptor: number[], network: string) {
  let best: FaceEntry | null = null;
  let bestDist = Infinity;
  for (const entry of faceDescriptorDB) {
    if (entry.network !== network) continue;
    const d = euclideanDistance(descriptor, entry.descriptor);
    if (d < FACE_MATCH_THRESHOLD && d < bestDist) {
      bestDist = d;
      best = entry;
    }
  }
  return best;
}

// ── Face-verify helpers ───────────────────────────────────────────────────────

/**
 * The client address every per-IP limit keys on, including the attestation cap
 * (the relay's Sybil defence). `X-Forwarded-For` is honoured ONLY from loopback
 * or TRUSTED_PROXIES: from anyone, a fresh value per request was an unlimited
 * supply of rate-limit buckets.
 */
const TRUSTED_PROXIES = new Set((process.env.TRUSTED_PROXIES || '').split(',').map(s => s.trim()).filter(Boolean));
function isTrustedProxy(addr: string) {
  const a = (addr || '').replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1' || TRUSTED_PROXIES.has(a);
}
function getClientIp(req: IncomingMessage) {
  const peer = req.socket?.remoteAddress || '';
  const fwd = isTrustedProxy(peer) ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  return (fwd || peer).replace(/^::ffff:/, '') || 'unknown';
}

function issueChallenge(ip: string) {
  const challengeId = globalThis.crypto.randomUUID();
  const type = CHALLENGE_TYPES[Math.floor(Math.random() * CHALLENGE_TYPES.length)];
  const now = Date.now();
  challengeSessions.set(challengeId, { type, createdAt: now, ip, used: false });
  if (challengeSessions.size % 200 === 0) {
    for (const [id, s] of challengeSessions) {
      if (now - s.createdAt > CHALLENGE_TTL_MS) challengeSessions.delete(id);
    }
  }
  return { challengeId, type, expiresAt: now + CHALLENGE_TTL_MS };
}

/**
 * Only LOOPBACK is exempt from per-IP limits — the dev stack (browser → Vite
 * proxy → relay on one machine) and E2E, which mint accounts back to back.
 * Narrowed from every RFC1918 range plus 'unknown' (SCREENING.md → S21): that
 * exempted every LAN client of a relay on a home or office network from the
 * attestation cap, which with FACE_MAX is the relay's whole Sybil defence.
 * 'unknown' (no socket address) is deliberately NOT here: it is LIMITED, as
 * one bucket shared by every such request, never a free pass.
 * (Who may set X-Forwarded-For is a different question — isTrustedProxy.)
 */
function isLoopbackIp(ip: string) {
  const a = ip.replace(/^::ffff:/i, '');
  return a === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

function checkIpLimit(ip: string, network: keyof typeof IP_MAX_PER_DAY) {
  if (isLoopbackIp(ip)) return true; // local dev never limited
  const max = IP_MAX_PER_DAY[network] ?? IP_MAX_PER_DAY.testnet;
  const entry = ipVerifyLog.get(ip);
  if (windowExpired(entry, IP_WINDOW_MS, Date.now())) return true;
  return entry.count < max;
}

function recordIpVerification(ip: string) {
  const now = Date.now();
  const entry = ipVerifyLog.get(ip);
  if (!entry || windowExpired(entry, IP_WINDOW_MS, now)) {
    ipVerifyLog.set(ip, { count: 1, windowStart: now });
  } else {
    entry.count++;
  }
}

function validateDescriptor(descriptor: unknown): descriptor is number[] {
  return Array.isArray(descriptor) &&
    descriptor.length === 128 &&
    descriptor.every(v => typeof v === 'number' && Number.isFinite(v) && v > -2.0 && v < 2.0);
}

async function computeFaceMapHash(descriptor: number[]) {
  // Must match face-verify.ts hashDescriptor(quantizeDescriptor()), QUANT_BIN 0.1.
  const quantized = descriptor.map(v => Math.round(v / 0.1) * 0.1);
  const str = quantized.map(v => v.toFixed(4)).join(',');
  const encoded = new TextEncoder().encode(str);
  const buf = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

/** The attester's engine keypair (hex). Used to sign engine personhood attestations. */
async function loadOrCreateAttesterKey() {
  try {
    const saved = JSON.parse(await fs.readFile(ATTESTER_KEY_FILE, 'utf8'));
    if (saved.priv) {
      console.log('[Attester] Loaded existing attester key');
      return { priv: saved.priv, pub: enginePublicKeyFromPrivate(saved.priv) };
    }
  } catch { /* generate below */ }
  const priv = bytesToHex(randomBytes(32));
  const pub = enginePublicKeyFromPrivate(priv);
  await atomicWrite(ATTESTER_KEY_FILE, JSON.stringify({ priv }), 0o600); // private key — owner-only
  console.log('[Attester] Generated new attester key');
  return { priv, pub };
}

async function loadOrCreateSigningKey() {
  try {
    const saved = JSON.parse(await fs.readFile(SIGNING_KEY_FILE, 'utf8'));
    const privKey = await globalThis.crypto.subtle.importKey(
      'jwk', saved.private, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
    );
    const pubKeyStr = Buffer.from(JSON.stringify(saved.public)).toString('base64');
    console.log('[FaceVerify] Loaded existing signing key');
    return { privKey, pubKeyStr };
  } catch {
    const pair = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
    );
    const privateJwk = await globalThis.crypto.subtle.exportKey('jwk', pair.privateKey);
    const publicJwk  = await globalThis.crypto.subtle.exportKey('jwk', pair.publicKey);
    await atomicWrite(SIGNING_KEY_FILE, JSON.stringify({ private: privateJwk, public: publicJwk }), 0o600); // private key — owner-only
    console.log('[FaceVerify] Generated new signing key pair');
    return { privKey: pair.privateKey, pubKeyStr: Buffer.from(JSON.stringify(publicJwk)).toString('base64') };
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      if (body.length > 65536) return;   // already refused — stop buffering
      body += chunk;
      if (body.length > 65536) {
        // The guard above drops the rest unread (rejecting alone kept buffering it).
        reject(new Error('Request too large'));
      }
    });
    req.on('end', () => {
      let parsed: unknown;
      try { parsed = JSON.parse(body); } catch { reject(new Error('Invalid JSON')); return; }
      // Every caller destructures the body: `null` (valid JSON) threw there and
      // surfaced as a 500. A non-object is a client error, so refuse it here, once.
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new Error('JSON body must be an object')); return;
      }
      resolve(parsed);
    });
    req.on('error', reject);
  });
}

// JSON request bodies. Untrusted: every field is validated before use, so most
// are `unknown` and narrowed where the handler checks them.
interface ShareStoreRequest {
  accountId?: unknown; share?: unknown; ts?: unknown; sig?: unknown; descriptor?: unknown;
  x?: number;   // integer-checked before it is compared
}
interface ShareReleaseRequest {
  accountId?: unknown; challengeId?: unknown; ephPub?: unknown;
  proof: TrajectoryProof;   // unchecked until verifyTrajectory passes (it handles absence too)
}
interface KeyBlobPostRequest { blob?: Record<string, unknown> | null }
interface FaceVerifyRequest {
  descriptor?: unknown; faceMapHash?: unknown; accountId?: unknown; challengeId?: unknown;
  username?: unknown; nullifier?: unknown;
}

// ── Persistent peer ID ────────────────────────────────────────────────────────

async function loadOrCreatePrivKey() {
  try {
    const saved = JSON.parse(await fs.readFile(PEER_ID_FILE, 'utf8'));
    return privateKeyFromRaw(Buffer.from(saved.raw, 'base64'));
  } catch {
    const key = await generateKeyPair('Ed25519');
    await atomicWrite(PEER_ID_FILE, JSON.stringify({
      raw: Buffer.from(key.raw).toString('base64'),
    }), 0o600); // private key — owner-only
    console.log(`[Relay] Generated new peer ID: ${peerIdFromPrivateKey(key).toString()}`);
    return key;
  }
}

// gossipsub 14 is typed against @libp2p/interface 2.x, libp2p 3.x against 3.x;
// applyGossipsubCompat bridges the runtime gap, this the type gap.
type ServiceOf<F> = F extends (...args: never[]) => (...args: never[]) => infer S ? S : never;
type GossipsubService = ServiceOf<typeof gossipsub>;
type GossipsubFactory = (components: unknown) => GossipsubService;
type RelayNode = Awaited<ReturnType<typeof createLibp2p<{
  pubsub: GossipsubService; identify: ServiceOf<typeof identify>; ping: ServiceOf<typeof ping>;
  relay: ServiceOf<typeof circuitRelayServer>; dht: ServiceOf<typeof kadDHT>;
}>>>;

// ── Start relay ───────────────────────────────────────────────────────────────

async function main() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const privKey = await loadOrCreatePrivKey();
  const peerId = peerIdFromPrivateKey(privKey);
  const signingKey = await loadOrCreateSigningKey();
  const attester = await loadOrCreateAttesterKey();
  console.log(`[Attester] personhood attester pub: ${attester.pub.slice(0, 16)}…`);
  await loadFaceDB();
  await loadUsernames();
  await loadOperators();
  await loadGeneration();
  // Not gated on ARCHIVE_ENABLED: shares are identity infrastructure, not archival.
  await loadRecoveryShares();
  if (ARCHIVE_ENABLED) { await loadEngineBlocks(); await loadKeyBlobs(); await loadAccounts(); await loadFiles(); }
  // Once at boot (tombstones that expired while we were down), then on its timer —
  // running it here also means a fault in it shows at startup, not 60 s later.
  if (ARCHIVE_ENABLED) retireExpiredTombstones();

  // relayAddrs is populated after node.start(); empty until then (relay-info returns [] multiaddrs)
  let relayAddrs: string[] = [];

  // ── HTTP server (started BEFORE libp2p so face-verify works even if ports conflict) ──

  const httpServer = createServer(async (req, res) => {
    // CORS preflight for the JSON-POST endpoints (face-verify, recovery-share,
    // keyblob). GET endpoints stay preflight-free by using query params only.
    if (req.url?.startsWith('/face-verify') || req.url?.startsWith('/recovery-share') || req.url?.startsWith('/keyblob')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      // Must include x-network, or the cross-origin preflight to a SECOND relay
      // fails and only one attester responds (B4).
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-network');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    }

    try {
      if (req.url === '/relay-info') {
        // Always 200, so face-verify works before or without libp2p. `ready` = the
        // p2p layer is dialable; clients retry while false rather than cache an
        // empty multiaddr list.
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({
          ready: relayAddrs.length > 0,
          peerId: peerId.toString(),
          multiaddrs: relayAddrs,
          wsPort: PORT,
          signingPub: signingKey.pubKeyStr,
          faceVerifyUrl: '',
          operators,                    // first-N accountIds allowed to reset
          generation: currentGeneration, // current reset epoch (clients converge to it)
        }));

      } else if (req.url?.startsWith('/providers')) {
        // Provider discovery: GET /providers?network=<n>&limit=<k> (ARCHITECTURE.md
        // §8.4). Serves the PROVIDERS' own signed blocks, so a relay can choose
        // what to show but not invent or inflate. Hard-capped: unbounded would be
        // the O(N) firehose over HTTP.
        const q = new URL(req.url, 'http://localhost').searchParams;
        const network = q.get('network') === 'mainnet' ? 'mainnet' : 'testnet';
        const limit = Math.min(Math.max(Number(q.get('limit')) || 20, 1), 50);
        const blocks = [];
        for (const row of engineBlockStore.values()) {
          if (row.network !== network) continue;
          // Missing `type` = predates denormalization = not a storage block. Only
          // the two types discovery folds: settle blocks carry receipts (tens of
          // KB), and decoding them per request would be amplification.
          const rowType = String(row.type || '');
          if (rowType !== 'storage-register' && rowType !== 'storage-deregister') continue;
          try { blocks.push(decodeBlock(hexToBytes(row.blockHex))); } catch { /* skip bad row */ }
        }
        const selected = selectDiscoveryBlocks(blocks, limit, Date.now());
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({
          blocks: selected.map(b => bytesToHex(encodeBlock(b))),
        }));

      } else if (req.url?.startsWith('/turn-credentials')) {
        // Time-limited TURN credentials (coturn REST scheme): username =
        // <unix-expiry>:<name>, credential = base64(HMAC-SHA1(secret, username)).
        // Minted per request so the secret never leaves the box. Unauthenticated
        // on purpose: coturn caps allocations (`total-quota`) and it expires in
        // an hour; gate it on an account signature if that stops sufficing.
        let secret = null;
        try { secret = (await fs.readFile(TURN_SECRET_FILE, 'utf8')).trim(); } catch { /* no TURN here */ }
        if (!secret) {
          res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: 'no TURN configured on this relay' }));
          return;
        }
        const expiry = Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS;
        const username = `${expiry}:neuron`;
        const credential = createHmac('sha1', secret).update(username).digest('base64');
        const host = PUBLIC_HOST || req.headers.host?.split(':')[0] || '';
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({
          urls: [`turn:${host}:${TURN_PORT}?transport=udp`, `turn:${host}:${TURN_PORT}?transport=tcp`],
          username, credential, ttl: TURN_TTL_SECONDS,
        }));

      } else if (req.url?.startsWith('/files')) {
        // File index: GET /files?network=<n>[&cid=<c>][&owner=<p>][&withdrawn=1][&limit=<k>]
        // (ARCHITECTURE.md §8.5). Serves UPLOADER-signed records the client
        // re-verifies. `total` is THIS archive's live-file count, never a network
        // total (no node knows one).
        const q = new URL(req.url, 'http://localhost').searchParams;
        const network = q.get('network') === 'mainnet' ? 'mainnet' : 'testnet';
        const scoped = [];
        for (const rec of fileStore.values()) {
          if (rec.network === network) scoped.push(rec);
        }
        const records = selectFileRecords(scoped, {
          cid: q.get('cid') || undefined,
          owner: q.get('owner') || undefined,
          // `withdrawn=1`: ONLY tombstones (how a holder learns of a deletion),
          // bounded by their retention, never a history.
          withdrawn: q.get('withdrawn') === '1' || undefined,
          limit: Number(q.get('limit')) || undefined,
        });
        // Only a specific-cid miss is a gap worth backfilling; an unfiltered
        // browse would turn into sync-on-rejoin.
        const askedCid = q.get('cid');
        if (askedCid && records.length === 0) {
          requestRecordBackfill('file', `cid=${encodeURIComponent(askedCid)}`, network);
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        // LIVE files, not rows: tombstones are not files.
        res.end(JSON.stringify({ records, total: countLiveFiles(scoped) }));

      } else if (req.url?.startsWith('/resolve?')) {
        // G1 directory lookup: GET /resolve?username=<u>|pub=<p>&network=<n>.
        // Query params only (no preflight); self-certifying, the client verifies.
        const q = new URL(req.url, 'http://localhost').searchParams;
        const network = q.get('network') === 'mainnet' ? 'mainnet' : 'testnet';
        const pub = q.get('pub');
        const uname = q.get('username')?.trim().toLowerCase();
        let record = null;
        // What to backfill on a miss: a registry claim names the account, so ask for THAT pub.
        let missQuery = pub ? `pub=${encodeURIComponent(pub)}` : `username=${encodeURIComponent(uname || '')}`;
        if (pub) {
          record = accountStore.get(`${network}:${pub}`) || null;
        } else if (uname) {
          // The attested registry is first-come and AUTHORITATIVE here: when it
          // names an account, never fall through to another record for the name
          // (SCREENING.md → S15 — a gossiped self-signed record for any name
          // costs one keypair, and the scan below would serve it).
          const claim = usernameRegistry.get(uname);
          if (claim && claim.accountId) {
            record = accountStore.get(`${network}:${claim.accountId}`) || null;
            if (!record) missQuery = `pub=${encodeURIComponent(claim.accountId)}`;
          } else {
            // Not attested here: answer only if exactly ONE account claims the
            // name. Two distinct claimants is a contest this relay cannot judge,
            // so it says nothing rather than whichever row it happened to load first.
            const claimants = new Map();
            for (const r of accountStore.values()) {
              if (r.network === network && String(r.username).toLowerCase() === uname) claimants.set(r.pub, r);
            }
            if (claimants.size === 1) record = claimants.values().next().value;
            else if (claimants.size > 1) {
              dlog(`[Archive] /resolve "${uname}": ${claimants.size} unattested claimants — refusing to pick`);
            }
          }
        }
        if (!record) {
          // Heals the NEXT query (the client asked every relay already).
          requestRecordBackfill('account', missQuery, network);
        }
        res.writeHead(record ? 200 : 404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        if (record) {
          const { network: _n, ...clean } = record;
          res.end(JSON.stringify(clean));
        } else {
          res.end(JSON.stringify({ error: 'not found' }));
        }

      } else if (req.url?.startsWith('/block?')) {
        // Explorer lookup by hash, for TXs outside a node's interest-scoped view.
        // Self-certifying; the client re-verifies.
        const q = new URL(req.url, 'http://localhost').searchParams;
        const network = q.get('network') === 'mainnet' ? 'mainnet' : 'testnet';
        const row = engineBlockStore.get(String(q.get('hash') || ''));
        const found = row && row.network === network;
        res.writeHead(found ? 200 : 404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(found ? { blockHex: row.blockHex } : { error: 'not found' }));

      } else if (req.url?.startsWith('/head-proof?')) {
        // G2 proof packet for one transfer: { open, head, send } + RFC-6962 audit
        // paths for open (leaf 0) and the send into the head's accumulator root.
        // O(log n); the client verifies everything, so a bad packet just fails.
        const q = new URL(req.url, 'http://localhost').searchParams;
        const network = q.get('network') === 'mainnet' ? 'mainnet' : 'testnet';
        const pub = String(q.get('pub') || '');
        const send = String(q.get('send') || '');
        const rows = [...engineBlockStore.values()]
          .filter(r => r.accountId === pub && r.network === network)
          .sort((a, b) => a.index - b.index);
        // The accumulator commits every leaf, so a gappy/forked chain refuses.
        const contiguous = rows.length > 0 && rows.every((r, i) => r.index === i);
        const sendRow = rows.find(r => r.hash === send);
        if (!contiguous || !sendRow) {
          // A chain we cannot serve is free evidence we are behind: backfill.
          const haveIndex = contiguous && rows.length > 0 ? rows[rows.length - 1].index : -1;
          requestArchiveBackfill(pub, network, haveIndex);
          res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: 'chain incomplete or send unknown' }));
        } else {
          const acc = new AccountAccumulator();
          for (const r of rows) acc.append(r.hash);
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({
            openHex: rows[0].blockHex,
            headHex: rows[rows.length - 1].blockHex,
            sendHex: sendRow.blockHex,
            openProof: acc.proofHex(0),
            sendProof: acc.proofHex(sendRow.index),
          }));
        }

      } else if (req.url?.startsWith('/token?')) {
        // G2 for NFTs: prove the token's nft-mint against the MINTER's chain, as
        // /head-proof does (the transfer packet proves only the send).
        const q = new URL(req.url, 'http://localhost').searchParams;
        const network = q.get('network') === 'mainnet' ? 'mainnet' : 'testnet';
        const tokenId = String(q.get('id') || '');
        let mintRow = null;
        for (const r of engineBlockStore.values()) {
          if (r.network !== network) continue;
          if (r.type === undefined) {
            // Row predates the denormalized fields — decode once and backfill.
            try {
              const b = decodeBlock(hexToBytes(r.blockHex));
              r.type = b.type; r.recipient = b.recipient; r.tokenId = b.tokenId;
              engineStoreDirty = true;
            } catch { continue; }
          }
          if (r.type === 'nft-mint' && r.tokenId === tokenId) { mintRow = r; break; }
        }
        const rows = mintRow
          ? [...engineBlockStore.values()]
              .filter(r => r.accountId === mintRow.accountId && r.network === network)
              .sort((a, b) => a.index - b.index)
          : [];
        const contiguous = rows.length > 0 && rows.every((r, i) => r.index === i);
        if (!mintRow || !contiguous) {
          res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: 'token unknown or minter chain incomplete' }));
        } else {
          const acc = new AccountAccumulator();
          for (const r of rows) acc.append(r.hash);
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({
            openHex: rows[0].blockHex,
            headHex: rows[rows.length - 1].blockHex,
            mintHex: mintRow.blockHex,
            openProof: acc.proofHex(0),
            mintProof: acc.proofHex(mintRow.index),
          }));
        }

      } else if (req.url?.startsWith('/pending-sends?')) {
        // Offline-transfer discovery: which send / nft-send blocks address `pub`.
        // O(that account's inbound), and only a HINT — the client verifies what
        // it then claims. Claimed sends are filtered client-side.
        const q = new URL(req.url, 'http://localhost').searchParams;
        const network = q.get('network') === 'mainnet' ? 'mainnet' : 'testnet';
        const pub = q.get('pub');
        const sends = [];
        // The asker's archived head: claiming on a local head behind it forks the
        // claimant's own chain into self-signed equivocation evidence.
        let headIndex = -1;
        if (pub) {
          for (const r of engineBlockStore.values()) {
            if (r.network !== network) continue;
            if (r.accountId === pub && r.index > headIndex) headIndex = r.index;
            let type = r.type;
            let recipient = r.recipient;
            if (type === undefined) {
              // Row predates the denormalized fields — decode once and backfill.
              try {
                const b = decodeBlock(hexToBytes(r.blockHex));
                type = r.type = b.type;
                recipient = r.recipient = b.recipient;
                r.tokenId = b.tokenId;
                engineStoreDirty = true;
              } catch { continue; }
            }
            if ((type === 'send' || type === 'nft-send') && recipient === pub) {
              sends.push({ sender: r.accountId, blockHash: r.hash, shard: r.shard, type });
            }
          }
        }
        // Nothing addressed to an account we DO know about may mean nothing was
        // sent, or may mean we slept through it. Ask a peer which it is.
        if (pub && sends.length === 0) requestInboundBackfill(pub, network);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ headIndex, sends }));

      } else if (req.method === 'POST' && req.url === '/log-reload') {
        // Unauthenticated (a reloading page has nothing to sign with), so body and
        // file are both bounded; excess is dropped, not buffered.
        let body = '';
        req.on('data', chunk => { if (body.length < RELOAD_LOG_MAX_LINE) body += chunk; });
        req.on('end', async () => {
          const text = body.slice(0, RELOAD_LOG_MAX_LINE).replace(/[\r\n]+/g, ' ').trim();
          const line = `[${new Date().toISOString()}] ${text}\n`;
          try {
            // Rotate: bounded at ~2 × RELOAD_LOG_MAX_BYTES.
            const st = await fs.stat(RELOAD_LOG_FILE).catch(() => null);
            if (st && st.size > RELOAD_LOG_MAX_BYTES) await fs.rename(RELOAD_LOG_FILE, `${RELOAD_LOG_FILE}.1`);
            await fs.appendFile(RELOAD_LOG_FILE, line);
          } catch { /* a diagnostic log must never fail the request */ }
          res.writeHead(204);
          res.end();
        });

      } else if (req.method === 'POST' && req.url === '/recovery-share') {
        // Store a recovery share. Signed by the accountId's engine key (an
        // unsigned overwrite would be account-loss DoS); newest ts wins, so a
        // replay cannot undo a rotation. `x` (1..255): this relay's Shamir
        // x-coordinate; absent = legacy full-secret record.
        let body: ShareStoreRequest;
        try { body = await readJsonBody(req) as ShareStoreRequest; } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: (e as Error).message })); return;
        }
        const { accountId, share, ts, sig, x } = body;
        const network = req.headers['x-network'] === 'mainnet' ? 'mainnet' : 'testnet';
        if (typeof accountId !== 'string' || !/^0[23][0-9a-f]{64}$/i.test(accountId)
          || typeof share !== 'string' || !/^[0-9a-f]{64}$/i.test(share)
          || typeof ts !== 'number' || typeof sig !== 'string'
          || (x !== undefined && (!Number.isInteger(x) || x < 1 || x > 255))) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'accountId, share (32-byte hex), ts, sig (and optional x 1..255) required' })); return;
        }
        // x is signed: renumbering it would corrupt reconstruction silently.
        const payload = x !== undefined
          ? `recovery-share:${accountId}:${network}:${x}:${share}:${ts}`
          : `recovery-share:${accountId}:${network}:${share}:${ts}`;
        let sigOk = false;
        try { sigOk = engineVerify(sig, payload, accountId); } catch { /* bad sig */ }
        if (!sigOk) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid signature' })); return;
        }
        const key = `${network}:${accountId}`;
        const existing = recoveryShareStore.get(key);
        if (existing && existing.ts >= ts) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'stale ts (replay?)' })); return;
        }
        // Bind the human (nid) the release gate will match against; no nid, no
        // store. Sources in order: (1) an existing binding, never overwritten;
        // (2) this relay's own attestation (pendingFaceUses / usernameRegistry);
        // (3) a live descriptor matched against this face DB — lets an account
        // heal onto a relay that was down at creation. Safe: the store is
        // account-signed, so a caller can only bind their OWN account.
        let nid = existing?.nid ?? nidForAccount(accountId);
        if (!nid && validateDescriptor(body.descriptor)) {
          const matched = findMatchingFace(body.descriptor, network);
          if (matched?.nid) {
            nid = matched.nid;
            console.log(`[Recovery] bound acct=${accountId.slice(0, 12)}… to known nid=${String(nid).slice(0, 8)}… via live descriptor`);
          }
        }
        if (!nid) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'no attested identity for this accountId on this relay' })); return;
        }
        recoveryShareStore.set(key, {
          // Lowercased: @noble hexToBytes throws on uppercase; an unreleasable share is account loss.
          accountId, nid, network, shareHex: share.toLowerCase(), ts,
          ...(x !== undefined ? { x } : {}),
          fails: existing?.fails ?? 0, lockedUntil: existing?.lockedUntil ?? 0,
        });
        recoverySharesDirty = true;
        console.log(`[Recovery] share stored acct=${accountId.slice(0, 12)}… nid=${String(nid).slice(0, 8)}…`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));

      } else if (req.method === 'GET' && req.url?.startsWith('/recovery-share/status?')) {
        // Which split's share do we hold? No secret: only x and the split's ts, so
        // a client can detect degraded redundancy. Not rate-limited: it leaks
        // less than /keyblob's 404/200 already does.
        const q = new URL(req.url, 'http://localhost').searchParams;
        const network = q.get('network') === 'mainnet' ? 'mainnet' : 'testnet';
        const rec = recoveryShareStore.get(`${network}:${String(q.get('accountId') || '')}`);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(rec ? { has: true, x: rec.x ?? null, ts: rec.ts } : { has: false }));

      } else if (req.method === 'POST' && req.url === '/recovery-share/challenge') {
        // Draw THIS relay's single-use ordered action sequence (3 of 5 ≈ 1-in-60):
        // a still photo or a replayed packet fails on the order.
        const challengeId = globalThis.crypto.randomUUID();
        const sequence = drawRecoverySequence();
        const now = Date.now();
        challengeSessions.set(challengeId, { type: 'recovery', sequence, createdAt: now, ip: getClientIp(req), used: false });
        // Logged, so "did the client reach the gate?" is answerable here.
        console.log(`[Recovery] challenge drawn ${sequence.join('→')} ip=${getClientIp(req)}`);
        if (challengeSessions.size % 200 === 0) {
          for (const [id, s] of challengeSessions) {
            if (now - s.createdAt > CHALLENGE_TTL_MS) challengeSessions.delete(id);
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ challengeId, sequence, expiresAt: now + CHALLENGE_TTL_MS }));

      } else if (req.method === 'POST' && req.url === '/recovery-share/release') {
        // THE gate: release only to a live face matching the bound nid, under a
        // backoff that lives here, not in the attacker's browser storage.
        const ip = getClientIp(req);
        let body: ShareReleaseRequest;
        try { body = await readJsonBody(req) as ShareReleaseRequest; } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: (e as Error).message })); return;
        }
        const { accountId, challengeId, proof, ephPub } = body;
        const network = req.headers['x-network'] === 'mainnet' ? 'mainnet' : 'testnet';
        if (typeof accountId !== 'string' || typeof ephPub !== 'string' || !/^04[0-9a-f]{128}$/i.test(ephPub)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'accountId and ephPub (uncompressed P-256 hex) required' })); return;
        }
        // A single-use RECOVERY challenge this relay drew. Not IP-bound; the per-IP
        // cap and per-account backoff are the enforced limits.
        const session = challengeSessions.get(String(challengeId || ''));
        if (!session || session.used || session.type !== 'recovery' || !Array.isArray(session.sequence)
          || Date.now() - session.createdAt > CHALLENGE_TTL_MS) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid, used or expired recovery challengeId' })); return;
        }
        session.used = true;
        if (!checkAndRecordIp(ipReleaseLog, ip, RELEASE_IP_MAX_PER_DAY)) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Rate limit: max ${RELEASE_IP_MAX_PER_DAY} release attempts per IP per 24h` })); return;
        }
        const record = recoveryShareStore.get(`${network}:${accountId}`);
        if (!record) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'no share for this account on this relay' })); return;
        }
        if (record.lockedUntil > Date.now()) {
          const retryAfterS = Math.ceil((record.lockedUntil - Date.now()) / 1000);
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(retryAfterS) });
          res.end(JSON.stringify({ error: `locked - try again in ${retryAfterS}s`, retryAfterS })); return;
        }
        const fail = async (msg: string) => {
          record.fails = (record.fails || 0) + 1;
          record.lockedUntil = Date.now() + releaseBackoffMs(record.fails);
          recoverySharesDirty = true;
          console.log(`[Recovery] release DENIED acct=${accountId.slice(0, 12)}… ip=${ip} fails=${record.fails} (${msg})`);
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: msg }));
        };
        // 1. Trajectory vs THIS challenge's draw (recovery-challenge.ts); every
        //    rejection reason is logged for the refused owner.
        const verdict = verifyTrajectory(session.sequence, proof);
        if (!verdict.ok) { await fail(`trajectory rejected: ${verdict.reason}`); return; }
        // 2. EVERY descriptor must match the bound nid (read-only — not an
        //    enrollment), closing the splice of a victim photo as neutral plus
        //    the attacker's own face performing the actions.
        for (const d of [proof.neutralDescriptor, ...proof.actions.map((a) => a.descriptor)]) {
          const matched = findMatchingFace(d, network);
          if (!matched || !matched.nid || matched.nid !== record.nid) {
            await fail('face does not match this account'); return;
          }
        }
        record.fails = 0;
        record.lockedUntil = 0;
        recoverySharesDirty = true;
        // toLowerCase: @noble hexToBytes rejects uppercase hex.
        const wrapped = await wrapShareForClient(record.shareHex, ephPub.toLowerCase());
        console.log(`[Recovery] share released acct=${accountId.slice(0, 12)}… ip=${ip}${record.x ? ` x=${record.x}` : ' (legacy full share)'}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // x + ts: the client combines only same-split shares (mixing yields garbage).
        res.end(JSON.stringify({ ...wrapped, ...(record.x ? { x: record.x } : {}), ts: record.ts }));

      } else if (req.method === 'POST' && req.url === '/keyblob') {
        // The owner POSTs its blob to the relays it knows; nobody else receives it (G3).
        const ip = getClientIp(req);
        if (!checkAndRecordIp(ipBlobLog, ip, BLOB_IP_MAX_PER_DAY)) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Rate limit: max ${BLOB_IP_MAX_PER_DAY} blob writes per IP per 24h` })); return;
        }
        let body: KeyBlobPostRequest;
        try { body = await readJsonBody(req) as KeyBlobPostRequest; } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: (e as Error).message })); return;
        }
        const network = req.headers['x-network'] === 'mainnet' ? 'mainnet' : 'testnet';
        const blob = body?.blob;
        if (!blob || typeof blob.pub !== 'string' || typeof blob.encryptedKeys !== 'string' || typeof blob.username !== 'string') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'blob{pub, encryptedKeys, username} required' })); return;
        }
        archiveKeyBlob(blob, network);   // newest-ts-wins lives in there
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));

      } else if (req.method === 'GET' && req.url?.startsWith('/keyblob?')) {
        // Recovery blob fetch (query params, no preflight). The per-IP limit is
        // friction against crawlers, not the boundary: a v3 blob alone opens nothing.
        const ip = getClientIp(req);
        if (!checkAndRecordIp(ipBlobLog, ip, BLOB_IP_MAX_PER_DAY)) {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: `Rate limit: max ${BLOB_IP_MAX_PER_DAY} blob fetches per IP per 24h` })); return;
        }
        const url = new URL(req.url, 'http://localhost');
        const network = url.searchParams.get('network') === 'mainnet' ? 'mainnet' : 'testnet';
        const username = (url.searchParams.get('username') || '').trim().toLowerCase();
        const pub = url.searchParams.get('pub') || '';
        let best = null;
        for (const b of keyBlobStore.values()) {
          if (b.network !== network) continue;
          if (pub ? b.pub !== pub : b.username !== username) continue;
          if (!best || blobTs(b) > blobTs(best)) best = b;
        }
        if (!best) {
          res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: 'no blob' })); return;
        }
        const { network: _n, ...blobOut } = best;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(blobOut));

      } else if (req.method === 'POST' && req.url === '/face-verify/challenge') {
        const ip = getClientIp(req);
        const network = req.headers['x-network'] === 'mainnet' ? 'mainnet' : 'testnet';
        if (!checkIpLimit(ip, network)) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Rate limit: max ${IP_MAX_PER_DAY[network]} verifications per IP per 24h` }));
          return;
        }
        const challenge = issueChallenge(ip);
        console.log(`[FaceVerify] Challenge issued: type=${challenge.type} ip=${ip}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(challenge));

      } else if (req.method === 'POST' && req.url === '/face-verify/verify') {
        const ip = getClientIp(req);
        let body: FaceVerifyRequest;
        try { body = await readJsonBody(req) as FaceVerifyRequest; } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: (e as Error).message })); return;
        }
        const { descriptor, faceMapHash, accountId, challengeId } = body;
        if (!accountId || typeof accountId !== 'string') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'accountId (engine pubkey) required' })); return;
        }
        // Uniqueness is checked BY HUMAN below, once the face match yields the nid.
        const username = String(body.username || '').trim().toLowerCase();

        // One key for get/delete, so a used or expired session cannot survive.
        const sessionKey = String(challengeId || '');
        const session = challengeSessions.get(sessionKey);
        if (!session) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid or expired challengeId' })); return;
        }
        // Recovery sessions skip the attestation IP cap; here they would be an unmetered side door.
        if (session.type === 'recovery') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'recovery challenge cannot be used for attestation' })); return;
        }
        if (session.used) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'challengeId already used' })); return;
        }
        if (Date.now() - session.createdAt > CHALLENGE_TTL_MS) {
          challengeSessions.delete(sessionKey);
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Challenge expired' })); return;
        }
        if (!validateDescriptor(descriptor)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'descriptor must be 128 finite numbers in (-2, 2)' })); return;
        }
        const expectedHash = await computeFaceMapHash(descriptor);
        if (expectedHash !== String(faceMapHash || '')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'faceMapHash does not match descriptor' })); return;
        }
        const network = req.headers['x-network'] === 'mainnet' ? 'mainnet' : 'testnet';
        if (!checkIpLimit(ip, network)) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Rate limit: max ${IP_MAX_PER_DAY[network]} verifications per IP per 24h` })); return;
        }
        const faceMax = FACE_MAX[network];

        // Distance match, never hash (bins flip between sessions).
        const matchedFace = findMatchingFace(descriptor, network);
        const faceCount = matchedFace ? matchedFace.count : 0;
        if (faceCount >= faceMax) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Face limit reached (${faceCount}/${faceMax} on ${network})` })); return;
        }

        // STABLE per-human id, assigned before any state is consumed.
        let nid;
        if (matchedFace) {
          if (!matchedFace.nid) matchedFace.nid = randomUUID();
          nid = matchedFace.nid;
        } else {
          nid = randomUUID();
        }

        // BY HUMAN: the same nid may (re)claim the name (retry, new account); a
        // different human may not, so an abandoned attempt cannot orphan it.
        if (username) {
          const existing = usernameRegistry.get(username);
          if (existing && existing.nid && existing.nid !== nid) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'username taken' })); return;
          }
        }

        // All checks passed — now consume the session + commit the face.
        session.used = true;
        recordIpVerification(ip);
        if (matchedFace) {
          matchedFace.count++;
          // Drift the centroid toward the current face.
          for (let i = 0; i < 128; i++) {
            matchedFace.descriptor[i] = (matchedFace.descriptor[i] + descriptor[i]) / 2;
          }
        } else {
          faceDescriptorDB.push({ descriptor: Array.from(descriptor), count: 1, network, nid });
        }
        await saveFaceDB();

        // Engine personhood attestation over commitment(nullifier, accountId);
        // nullifier = `<nid>#<index>`, one per allowed account (ARCHITECTURE.md §10.1).
        // k-of-N: each attester has its own nid, but the engine checks ONE
        // commitment, so later attesters countersign attester #1's ANCHOR
        // nullifier (our own face/limit/username checks still ran). ⚠ The anchor is
        // client-supplied, so dedup is only as strong as each attester's face
        // limit until the global commitment registry (§10.4) exists.
        const anchor = typeof body.nullifier === 'string' && /^[0-9a-f-]{1,64}#\d{1,4}$/i.test(body.nullifier)
          ? body.nullifier : undefined;
        const nullifier = anchor ?? `${nid}#${faceCount}`;
        const commitment = deriveCommitment(nullifier, accountId);
        const attestation = createAttestation('personhood', commitment, { pub: attester.pub, priv: attester.priv });
        console.log(`[Attester] personhood attestation acct=${accountId.slice(0, 12)}… face=${faceCount + 1}/${faceMax} (${matchedFace ? 'matched' : 'new'})${anchor ? ' [countersigned anchor nullifier]' : ''}`);
        pendingFaceUses.set(accountId, { nid, username, at: Date.now(), network });   // released if no open block follows
        if (username) { usernameRegistry.set(username, { accountId, nid }); usernameDirty = true; } // claim for this human
        recordOperator(accountId); // first OPERATOR_COUNT attested accounts become operators
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ nullifier, attestation, attesterPub: attester.pub }));

      } else {
        res.writeHead(404);
        res.end();
      }
    } catch (e) {
      console.error('[FaceVerify] HTTP error:', e);
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    }
  });

  // ── Smoke Hub ──────────────────────────────────────────────────────────────
  const smokeHubWss = new WebSocketServer({ noServer: true });
  const smokeHubPeers = new Map();

  smokeHubWss.on('connection', (ws) => {
    let address: string | null = null;
    const keepAlive = setInterval(() => { if (ws.readyState === 1) ws.ping(); }, 15_000);
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type?: unknown; address?: unknown; to?: unknown };
        if (!address && msg.type === 'register' && typeof msg.address === 'string') {
          address = msg.address;
          smokeHubPeers.set(address, ws);
          console.log(`[SmokeHub] Peer registered: ${address.slice(0, 8)}...`);
          return;
        }
        if (address && typeof msg.to === 'string' && smokeHubPeers.has(msg.to)) {
          const target = smokeHubPeers.get(msg.to);
          if (target.readyState === 1) target.send(JSON.stringify({ ...msg, from: address }));
        }
      } catch { /* ignore malformed */ }
    });
    ws.on('close', () => {
      clearInterval(keepAlive);
      if (address) { smokeHubPeers.delete(address); console.log(`[SmokeHub] Peer disconnected: ${address.slice(0, 8)}...`); address = null; }
    });
  });

  httpServer.on('upgrade', (req, socket, head) => {
    if (req.url === '/smoke-hub') {
      smokeHubWss.handleUpgrade(req, socket, head, (ws) => { smokeHubWss.emit('connection', ws, req); });
    } else {
      socket.destroy();
    }
  });

  httpServer.listen(PORT + 2, () => console.log(`[Relay] HTTP/face-verify server listening on port ${PORT + 2}`));

  // ── Start libp2p node ────────────────────────────────────────────────────────
  // If libp2p fails (e.g. EADDRINUSE) the HTTP server stays up.

  let node: RelayNode;
  try {
    node = await createLibp2p({
      privateKey: privKey,
      addresses: {
        listen: [
          `/ip4/0.0.0.0/tcp/${PORT}/ws`,
          `/ip4/0.0.0.0/tcp/${PORT + 1}`,
        ],
      },
      transports: [
        // dialFilter patch so a relay can dial an nginx-fronted peer
        // (`/dns4/host/tcp/443/wss/http-path/...`): the default exactMatch rejects
        // `http-path`. Mirrors the browser transport patch.
        (() => {
          const factory = webSockets();
          return (components: Parameters<typeof factory>[0]) => {
            const t = factory(components);
            (t as unknown as Record<string, unknown>).dialFilter =
              (mas: Parameters<typeof WsMatcher.matches>[0][]) =>
                mas.filter(ma => WsMatcher.matches(ma) || WssMatcher.matches(ma));
            return t;
          };
        })(),
        tcp(),
      ],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      services: {
        pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false, runOnLimitedConnection: true }) as GossipsubFactory,
        identify: identify(),
        ping: ping(),
        relay: circuitRelayServer({
          reservations: {
            maxReservations: 1024,
            reservationTtl: 2 * 60 * 60 * 1000, // 2h
            // Default 128 KB per circuit is too small for content transfers.
            defaultDataLimit: BigInt(1 << 30), // 1 GB per circuit
            // Default 2 min would cut smoke WebRTC sessions mid-transfer.
            defaultDurationLimit: 60 * 60 * 1000, // 1 hour in ms
          },
        }),
        dht: kadDHT({
          clientMode: false,
          kBucketSize: 20,
        }),
      },
    });

    await node.start();
  } catch (e) {
    console.error('[Relay] libp2p failed to start — HTTP/face-verify server remains available:', (e as Error).message);
    return; // main() resolves normally; httpServer keeps the process alive
  }

  // ── Server-side keepalive pings ───────────────────────────────────────────
  // Ping every peer each 10 s: an idle tab's NAT mapping needs bytes from this side too.
  const pingService = node.services.ping;
  if (pingService) {
    setInterval(() => {
      for (const conn of node.getConnections()) {
        try { pingService.ping(conn.remotePeer).catch(() => {}); } catch { /* conn closed mid-loop */ }
      }
    }, 10_000);
  }

  // ── Relay-to-relay mesh ───────────────────────────────────────────────────
  // Dial PEER_RELAYS so GossipSub meshes merge instead of forming per-relay islands.
  if (PEER_RELAYS.length > 0) {
    const { multiaddr } = await import('@multiformats/multiaddr');

    async function dialPeerRelays() {
      const connected = new Set(node.getConnections().map(c => c.remotePeer.toString()));
      for (const addr of PEER_RELAYS) {
        const peerIdMatch = addr.match(/\/p2p\/([^/]+)$/);
        const peerId = peerIdMatch?.[1];
        if (peerId && connected.has(peerId)) continue;
        try {
          // Top-level multiaddr 12 vs libp2p's nested 13: same brand symbol and
          // getComponents(), so libp2p accepts it; only the `bytes` buffer type differs.
          await node.dial(multiaddr(addr) as unknown as Parameters<typeof node.dial>[0]);
          console.log(`[Relay] Connected to peer relay: ${addr}`);
        } catch (e) {
          console.warn(`[Relay] Could not reach peer relay ${addr}: ${(e as Error).message}`);
        }
      }
    }

    await dialPeerRelays();
    setInterval(dialPeerRelays, 60_000);
  }

  // ── GossipSub routing ─────────────────────────────────────────────────────
  // The relay routes GossipSub between browsers connected only to it.

  const pubsub = node.services.pubsub;
  pubsubRef = pubsub;   // see requestArchiveBackfill — HTTP handlers run outside this closure
  const NUM_SYNAPSES = 4;

  // Arm the conflict publisher (see indexEngineRow).
  publishConflict = (network, shard, aHex, bHex) => {
    const topic = `neuronchain/${PROTOCOL_VERSION}/${network}/engine-conflict/${shard}`;
    pubsub.publish(topic, new TextEncoder().encode(JSON.stringify({ a: aHex, b: bHex }))).catch(() => {});
  };

  // ── Generation follower: converge on peer relays' reset epoch ──────────────
  // A relay that missed the signed reset would serve pre-reset records that
  // misroute payments. A PEER_RELAYS peer at a higher generation proves a reset
  // we missed: adopt it with the full wipe (trusting it with cache lifetime,
  // never content). SUPERNODE.md → Resets. Uses the shared peerRelayHttpBase:
  // a local copy here hard-coded :9092 and drifted from it.
  if (PEER_RELAYS.length > 0) {
    setInterval(async () => {
      for (const addr of PEER_RELAYS) {
        const base = peerRelayHttpBase(addr);
        if (!base) continue;
        try {
          const res = await fetch(`${base}/relay-info`, { signal: AbortSignal.timeout(4000) });
          if (!res.ok) continue;
          const info = await res.json() as { generation?: unknown };
          if (typeof info.generation === 'number' && info.generation > currentGeneration) {
            performNetworkWipe(info.generation, `peer relay ${base} (generation follower)`);
            break; // one wipe is enough — the rest agree or will follow
          }
        } catch { /* peer unreachable — try again next tick */ }
      }
    }, 60_000);
  }

  for (const network of ['testnet', 'mainnet']) {
    const pfx = `neuronchain/${PROTOCOL_VERSION}/${network}`;
    for (let i = 0; i < NUM_SYNAPSES; i++) pubsub.subscribe(`${pfx}/blocks/${i}`);
    pubsub.subscribe(`${pfx}/votes`);
    pubsub.subscribe(`${pfx}/accounts`);
    pubsub.subscribe(`${pfx}/generation`);
    pubsub.subscribe(`${pfx}/storage/cache-requests`);
    pubsub.subscribe(`${pfx}/storage/receipts`);
    pubsub.subscribe(`${pfx}/storage/delete-requests`);
    pubsub.subscribe(`${pfx}/files`);
    pubsub.subscribe(`${pfx}/lockouts`);
    pubsub.subscribe(`${pfx}/peer-addrs`);
    pubsub.subscribe(`${pfx}/relays`);
    pubsub.subscribe(`${pfx}/snapshots`);
  }
  // NOTE: dynamic topics (engine-blocks/{shard}, engine-delta-req/{shard},
  // inbox/{pubShort}) are forwarded by the subscription-change mirror further
  // below — the relay subscribes to whatever its peers subscribe to.

  // ── Peer-addr cache and replay ────────────────────────────────────────────
  // Mesh formation takes 1–3 heartbeats, so a late joiner would miss peer-addrs:
  // cache the latest per sender, replay to new subscribers, and re-publish shortly
  // after receipt.

  // peerId → { topic, data, timestamp }; keyed by peer to filter on connection status.
  const peerAddrCache = new Map();
  // topic → setTimeout handle (debounce)
  const rebroadcastTimers = new Map();

  /** Return Set of peer ID strings currently connected to this relay. */
  function connectedPeerIds() {
    return new Set(node.getConnections().map(c => c.remotePeer.toString()));
  }

  /** Re-broadcast cached peer-addrs for `topic`, only for CONNECTED peers (stale ones cause NO_RESERVATION). */
  function scheduleRebroadcast(topic: string, delayMs: number) {
    if (rebroadcastTimers.has(topic)) return;
    rebroadcastTimers.set(topic, setTimeout(() => {
      rebroadcastTimers.delete(topic);
      const connected = connectedPeerIds();
      const now = Date.now();
      let sent = 0;
      for (const [peerId, cached] of peerAddrCache) {
        if (cached.topic === topic &&
            now - cached.timestamp < 3 * 60 * 1000 && // 3-min TTL
            connected.has(peerId)) {
          pubsub.publish(topic, cached.data).catch(() => {});
          sent++;
        }
      }
    }, delayMs));
  }

  // Serve an archived account's chain tail on a delta request.
  function serveEngineDeltaFromArchive(accountId: string, haveIndex: number, shard: number, network: string) {
    if (!ARCHIVE_ENABLED) return;
    const topic = `neuronchain/${PROTOCOL_VERSION}/${network}/engine-blocks/${shard}`;
    const matches = [...engineBlockStore.values()]
      .filter(r => r.accountId === accountId && r.network === network && r.index > haveIndex)
      .sort((a, b) => a.index - b.index);
    for (const r of matches) {
      pubsub.publish(topic, new TextEncoder().encode(JSON.stringify({ blockHex: r.blockHex }))).catch(() => {});
    }
    // A served heal is always logged (the evidence the backfill loop closes);
    // the constant "nothing for that account" case only under DEBUG_ARCHIVE.
    const line = `[Archive] Delta req acct=${accountId.slice(0, 12)}… shard=${shard} `
      + `have=${haveIndex} → served ${matches.length}/${engineBlockStore.size}`;
    if (matches.length > 0) console.log(line); else dlog(line);
  }

  pubsub.addEventListener('message', (evt) => {
    const msg = evt.detail;
    const topic = msg.topic;

    // Archive every engine block we see.
    if (topic.includes('/engine-blocks/')) {
      try { archiveEngineBlock(JSON.parse(new TextDecoder().decode(msg.data)).blockHex, networkFromTopic(topic)); } catch { /* malformed */ }
      return;
    }
    // G1 directory tier (/resolve).
    if (topic.endsWith('/accounts')) {
      try { archiveAccountRecord(JSON.parse(new TextDecoder().decode(msg.data)), networkFromTopic(topic)); } catch { /* malformed */ }
      return;
    }
    // File index: archiveFileRecord is async and not awaited; a failed verify just drops the record.
    if (topic.endsWith('/files')) {
      try {
        void archiveFileRecord(JSON.parse(new TextDecoder().decode(msg.data)), networkFromTopic(topic));
      } catch { /* malformed */ }
      return;
    }
    // Serve delta requests from the archive.
    if (topic.includes('/engine-delta-req/')) {
      try {
        const d = JSON.parse(new TextDecoder().decode(msg.data));
        if (d.accountId && typeof d.shard === 'number') {
          serveEngineDeltaFromArchive(d.accountId, typeof d.haveIndex === 'number' ? d.haveIndex : -1, d.shard, networkFromTopic(topic));
        }
      } catch { /* malformed */ }
      return;
    }
    // Wipe ONLY on an operator-signed reset; anyone else's is ignored.
    if (topic.endsWith('/generation')) {
      try {
        if (networkFromTopic(topic) !== 'testnet') return; // reset is testnet-only
        const m = JSON.parse(new TextDecoder().decode(msg.data));
        if (typeof m.resetAt !== 'number') return;
        const ok = m.operatorPub && operators.includes(m.operatorPub) &&
          engineVerify(String(m.signature || ''), `reset:${m.generation}:${m.resetAt}`, m.operatorPub);
        if (!ok) { console.log('[Archive] Ignored reset — not an authorized operator'); return; }
        performNetworkWipe(Number(m.generation) || currentGeneration + 1,
          `operator ${String(m.operatorPub).slice(0, 12)}…`);
      } catch { /* malformed */ }
      return;
    }

    if (!topic.endsWith('/peer-addrs')) return;
    try {
      const decoded = JSON.parse(new TextDecoder().decode(msg.data));
      if (decoded.peerId && Array.isArray(decoded.addrs) && decoded.addrs.length > 0) {
        peerAddrCache.set(decoded.peerId, {
          topic: msg.topic,
          data: msg.data,
          timestamp: Date.now(),
        });
        scheduleRebroadcast(msg.topic, 1500);
      }
    } catch { /* malformed - ignore */ }
  });

  // Mirror any neuronchain topic a peer subscribes to (dynamic shard and inbox
  // topics), and replay cached peer-addrs to new peer-addrs subscribers.
  pubsub.addEventListener('subscription-change', (evt) => {
    for (const { topic, subscribe } of evt.detail.subscriptions) {
      if (subscribe && topic.startsWith(`neuronchain/${PROTOCOL_VERSION}/`)) {
        try { pubsub.subscribe(topic); } catch { /* already subscribed */ }
      }
      if (subscribe && topic.endsWith('/peer-addrs')) {
        // Delayed so the stream and mesh can form; connected peers only.
        setTimeout(() => {
          const connected = connectedPeerIds();
          const now = Date.now();
          let replayed = 0;
          for (const [peerId, cached] of peerAddrCache) {
            if (cached.topic === topic &&
                now - cached.timestamp < 3 * 60 * 1000 &&
                connected.has(peerId)) {
              pubsub.publish(topic, cached.data).catch(() => {});
              replayed++;
            }
          }
        }, 2000);
      }
    }
  });

  relayAddrs = node.getMultiaddrs().map(a => a.toString());

  // ── Graceful shutdown ─────────────────────────────────────────────────────

  const shutdown = async () => {
    httpServer.close();
    await node.stop();
    process.exit(0);
  };

  process.on('SIGINT',  shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(err => {
  console.error('[Relay] Unhandled error in main():', err);
  // Do NOT process.exit — the HTTP server may still be serving.
});
