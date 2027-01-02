import { generateKeyPair, sign } from '../core/keys.js';
import { canonicalJson, utf8ToBytes, bytesToHex } from '../core/hash.js';
import { encodeBlock } from '../core/block.js';
import { DEFAULT_NUM_SHARDS } from '../core/partition.js';
import { cidOf } from '../content/cid.js';
import { presencePayload, PresenceStore, type PresenceBeacon, type SignedPresence } from '../content/presence.js';
import { REDUNDANCY_TARGET, pollIntervalMs } from '../content/custody.js';
import { STORAGE_TICK_MS, STORAGE_EPOCH_MS, MAX_OFFLINE_MS } from '../content/provider-ledger.js';
import { ChordDht } from '../content/dht.js';
import { buildSenderChain } from './counterparty.js';

/**
 * Presence scoping, and every other gossip topic a node subscribes to (stream D,
 * research of 2026-09-26 — Lucian's Q6).
 *
 * ## The question
 *
 * The heartbeat was deleted on 2026-09-22 and its routing job moved to a signed,
 * off-chain presence beacon (`content/presence.ts`). The beacon is published on
 * the GLOBAL `storage/receipts` topic, so every node receives every provider's
 * beacon — `O(providers)` per node, where the heartbeat it replaced travelled on
 * the provider's shard. Is that the problem, how big is it next to the other
 * global topics, and what topology fixes it without adding a required party?
 *
 * ## Hypotheses (each with the result that would disprove it)
 *
 * - **H-D1** — today's per-client receive cost grows at least linearly in N.
 *   Disproved if total cost at 10⁶ users is < 10× the cost at 10⁵.
 * - **H-D2** — at least one path is QUADRATIC in N: a delete request makes every
 *   online provider re-broadcast a beacon (`handleDeleteRequest` →
 *   `broadcastStorageStatsForLocalProviders`), so beacons/day ∝ deletes × providers.
 *   Disproved if the presence cost ratio 10⁶/10⁵ is ≤ 10× (i.e. merely linear).
 * - **H-D3** — presence is NOT the dominant global cost; peer-addrs, the 5-minute
 *   file re-announce, spot-check receipts and the 20-second shard re-publish are
 *   each larger. Disproved if presence is the largest topic at 10⁶.
 * - **H-D4** — under the recommended topology every non-shard topic is flat in N
 *   between 10⁵ and 10¹⁰ (the residual is the shard topic, `O(N/shards)`).
 *   Disproved if any non-shard topic's cost rises with N.
 * - **H-D5** — the shipping `PresenceStore` has a remover (`sweep`) that no
 *   caller invokes, so under churn it grows with elapsed time, not with live
 *   providers. Disproved if its size after a simulated month stays within 2× of
 *   the live provider count without calling `sweep`.
 *
 * ## Inputs
 *
 * MEASURED — message sizes are the canonical bytes of REAL signed objects built
 * here with the engine's own keys and CIDs (not typed-in numbers). Cadences are
 * code-read from the network layer, which the engine cannot import; each one
 * cites its source and must be re-read when that code changes:
 *   - peer-addrs broadcast every 15 s          (libp2p-network.ts `peerAddrTimer`)
 *   - publishLocalData every 20 s               (node.ts `publishInterval`) —
 *     republished EVERY engine block held when this was measured; incremental
 *     since 2026-10-17, so the "incremental" scenario here is now the shipping one
 *   - generation publish every 20 s             (node.ts → `publishGeneration`)
 *   - own-file re-announce every 5 min          (storage-manager.ts `reannounceInterval` → OwnFiles.reannounce)
 *   - relay re-gossip every 20 min, echoed by every client (libp2p-network.ts start)
 *   - spot-check round = `pollIntervalMs(STORAGE_EPOCH_MS / 24, population)`, run
 *     over EVERY tracked CID × confirmed holder, each receipt gossiped globally
 *   - presence: NO timer — event-driven (start, register, upload, delete, cache,
 *     rejoin, and every received delete request)
 *   - smoke address = libp2p peerId, regenerated per page load (no persisted key
 *     is passed to `createLibp2p`), so every session is a new address.
 * ASSUMED — behaviour rates (online fraction, uploads, files, sessions): swept.
 * DERIVED — everything the functions below return.
 *
 * **Projection, not measurement.** Nothing here ran 10¹⁰ nodes. The byte sizes
 * and cadences are measured; the per-node totals are what they imply.
 */

// ── Cadences read from the network layer (MEASURED by code reading) ──────────
export const CADENCE = {
  peerAddrsMs: 15_000,
  publishLocalDataMs: 20_000,
  generationMs: 20_000,
  fileReannounceMs: 5 * 60_000,
  relayRegossipMs: 20 * 60_000,
  relayRebroadcastDebounceMs: 1_500,   // relay/server.ts scheduleRebroadcast
  cacheRetryMs: 30_000,
  /** Discovery answers are capped at 20 by default — the only providers a client knows off-shard. */
  discoveryLimit: 20,
} as const;

export const DAY_MS = 86_400_000;

// ── Message sizes, measured on real signed objects ───────────────────────────

export interface MessageSizes {
  beacon: number;
  storageReceipt: number;
  cacheRequest: number;
  fileAnnouncement: number;
  peerAddrs: number;
  relayAnnouncement: number;
  generation: number;
  deleteRequest: number;
  engineBlockGossip: number;
}

const wire = (v: unknown): number => utf8ToBytes(canonicalJson(v)).length;

/** A libp2p Ed25519 peer id has this shape: "12D3KooW" + 44 base58 chars. */
function fakePeerId(seed: string): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const h = bytesToHex(utf8ToBytes(seed.padEnd(44, 'x')));
  let s = '12D3KooW';
  for (let i = 0; s.length < 52; i++) s += alphabet[parseInt(h.slice(i * 2, i * 2 + 2), 16) % alphabet.length];
  return s;
}

export function measureMessageSizes(targets = REDUNDANCY_TARGET): MessageSizes {
  const provider = generateKeyPair();
  const owner = generateKeyPair();
  const cid = cidOf(utf8ToBytes('presence-scope sample content'));
  const now = 1_790_000_000_000;
  const peerId = fakePeerId('provider');
  const relayPeer = fakePeerId('relay');

  const beacon: PresenceBeacon = {
    pub: provider.pub, smokeAddr: peerId, countryCode: 'RO',
    capacityGB: 50, storedBytes: 12_345_678_901, ts: now,
  };
  const signedBeacon: SignedPresence = { beacon, signature: sign(presencePayload(beacon), provider.priv) };

  const receiptFields = { providerPub: provider.pub, requesterPub: owner.pub, cid, latencyMs: 412, success: true, timestamp: now };
  const receipt = {
    ...receiptFields,
    signature: sign(canonicalJson(receiptFields), owner.priv),
    providerSmokeAddr: peerId, responseRank: 2, totalProviders: targets,
  };

  const targetPubs = Array.from({ length: targets }, () => generateKeyPair().pub);
  const cacheRequest = {
    cid, targetProviders: targetPubs, uploaderPub: owner.pub, uploaderSmokeAddr: fakePeerId('owner'),
    timestamp: now, signature: sign(`cache:${cid}:${owner.pub}:${now}`, owner.priv),
    confirmedProviderCount: 0, redundancyTarget: targets,
    // buildFallbackAddrs: every known provider with an address — at least the targets.
    confirmedProviderSmokeAddrs: targetPubs.map((p) => fakePeerId(p)),
  };

  const fileAnn = {
    cid, sizeBytes: 4_194_304, mimeType: 'image/jpeg', timestamp: now, uploaderPub: owner.pub,
    signature: sign(`file:${cid}:4194304:${owner.pub}:${now}`, owner.priv),
  };

  const circuit = (r: string, p: string) => `/ip4/185.104.183.48/tcp/9090/ws/p2p/${r}/p2p-circuit/p2p/${p}`;
  const peerAddrs = { peerId, addrs: [circuit(relayPeer, peerId), circuit(fakePeerId('relay2'), peerId)], smokeAddr: peerId };
  const relayAnn = {
    addr: `/ip4/185.104.183.48/tcp/9090/ws/p2p/${relayPeer}`, peerId: relayPeer, timestamp: now,
    pub: '', signature: '', signingPub: provider.pub, faceVerifyUrl: '',
  };
  const del = { cids: [cid, cid], ownerPub: owner.pub, timestamp: now, signature: sign(`delete:${cid},${cid}:${owner.pub}:${now}`, owner.priv) };

  // Engine blocks travel as { blockHex, _gen } — hex doubles the binary encoding.
  const chain = buildSenderChain(16, 8);
  const avgHex = chain.blocks.slice(1)
    .reduce((s, b) => s + wire({ blockHex: bytesToHex(encodeBlock(b)), _gen: 1 }), 0) / (chain.blocks.length - 1);

  return {
    beacon: wire(signedBeacon),
    storageReceipt: wire(receipt),
    cacheRequest: wire(cacheRequest),
    fileAnnouncement: wire(fileAnn),
    peerAddrs: wire(peerAddrs),
    relayAnnouncement: wire(relayAnn),
    generation: wire({ generation: 3 }),
    deleteRequest: wire(del),
    engineBlockGossip: Math.ceil(avgHex),
  };
}

// ── Behaviour assumptions ────────────────────────────────────────────────────

export interface TopologyAssumptions {
  users: number;
  /** ASSUMED 0.05 (projection.test.ts uses the same); swept 0.01–0.2. */
  onlineFraction: number;
  /** ASSUMED 0.1 of accounts serve storage; swept 0.01–0.5. */
  providerFraction: number;
  /** ASSUMED page loads per user per day; each is a new peerId, so a new beacon. */
  sessionsPerDay: number;
  uploadsPerUserPerDay: number;
  /** Own files tracked (spot-checked and re-announced) per user. */
  ownFilesPerUser: number;
  deletesPerUserPerDay: number;
  replacesPerUserPerDay: number;
  peerConnectsPerSession: number;
  /** Relays a client knows and re-gossips (3 cloud relays in dev). */
  knownRelays: number;
  /** Copies of each gossip message a subscriber receives: 1 = star via a relay, ~5 = gossipsub D=6 mesh. */
  amplification: number;
  numShards: number;
  /** Shards a client subscribes to: own + counterparties it pulled. */
  subscribedShards: number;
  chainLength: number;
  postsPerDay: number;
  cacheRetriesPerUpload: number;
  /** Repair re-replications per own file per day (churn-driven). */
  repairsPerFilePerDay: number;
  /** Distinct CIDs a client reads per day (drives on-demand holder lookups). */
  readsPerDay: number;
  /** Holders whose address a reader actually needs per read (it races ≤ 8). */
  holdersNeededPerRead: number;
}

export const DEFAULT_TOPOLOGY: Omit<TopologyAssumptions, 'users'> = {
  onlineFraction: 0.05,
  providerFraction: 0.1,
  sessionsPerDay: 3,
  uploadsPerUserPerDay: 0.5,
  ownFilesPerUser: 50,
  deletesPerUserPerDay: 0.05,
  replacesPerUserPerDay: 0.02,
  peerConnectsPerSession: 5,
  knownRelays: 3,
  amplification: 1,
  numShards: DEFAULT_NUM_SHARDS,
  subscribedShards: 3,
  chainLength: 200,
  postsPerDay: 2,
  cacheRetriesPerUpload: 2,
  repairsPerFilePerDay: 0.02,
  readsPerDay: 200,
  holdersNeededPerRead: 3,
};

export type Scope = 'global' | 'shard' | 'point-to-point' | 'on-demand' | 'dead';

export interface TopicCost {
  topic: string;
  scope: Scope;
  /** Messages one ONLINE client receives per day. */
  msgsPerDay: number;
  bytesPerDay: number;
}

/** Spot-check cadence exactly as the shipping scheduler computes it (jitter pinned to 0). */
export function spotCheckIntervalMs(knownProviders: number): number {
  return pollIntervalMs(Math.max(10_000, STORAGE_EPOCH_MS / 24), knownProviders, { rand: () => 0.5 });
}

/** Providers a client knows: its own shards' providers plus one capped discovery page. */
export function knownProviders(a: TopologyAssumptions): number {
  const shardProviders = a.subscribedShards * Math.max(0, (a.users / a.numShards) * a.providerFraction);
  return Math.min(a.users * a.providerFraction, CADENCE.discoveryLimit + shardProviders);
}

/**
 * TODAY: what one online client receives per day, per topic, from the code as
 * it stands in the working tree of 2026-09-26.
 */
export function todayTopicCosts(a: TopologyAssumptions, s: MessageSizes): TopicCost[] {
  const N = a.users;
  const online = N * a.onlineFraction;
  const onlineProviders = online * a.providerFraction;
  const amp = a.amplification;
  const perDay = (ms: number) => DAY_MS / ms;
  // A CID cannot have more holders than there are providers (matters only on a
  // tiny network such as dev).
  const holders = Math.min(REDUNDANCY_TARGET, N * a.providerFraction);

  // presence — event-driven, but the delete-triggered storm is O(N²).
  const deletesNet = N * a.deletesPerUserPerDay;
  const beaconsFromEvents =
    N * a.providerFraction * a.sessionsPerDay           // start + every reload
    + N * (a.uploadsPerUserPerDay + a.deletesPerUserPerDay)  // announceFile / removeFileAnnouncement beacon for the uploader
    + N * a.uploadsPerUserPerDay * holders;              // a provider re-beacons after each cache
  const beaconsFromDeleteStorm = deletesNet * onlineProviders; // every online provider, per delete received
  const presence = beaconsFromEvents + beaconsFromDeleteStorm;

  // storage/receipts, the non-presence half.
  const cacheReceipts = N * (a.uploadsPerUserPerDay + a.replacesPerUserPerDay) * holders;
  const spotRounds = perDay(spotCheckIntervalMs(knownProviders(a)));
  const spotReceipts = online * a.ownFilesPerUser * holders * spotRounds;

  const cacheRequests = N * (a.uploadsPerUserPerDay * (1 + a.cacheRetriesPerUpload) + a.ownFilesPerUser * a.repairsPerFilePerDay);

  // Every own record every 5 min, plus ≥ 1 full burst per session (peer:connected,
  // debounced 3 s), plus publish + ~1 confirm re-publish per upload/withdrawal.
  const files = online * a.ownFilesPerUser * perDay(CADENCE.fileReannounceMs)
    + N * a.sessionsPerDay * a.ownFilesPerUser
    + N * (a.uploadsPerUserPerDay + a.deletesPerUserPerDay) * 2;

  // peer-addrs: every client every 15 s, 3 per peer connect, plus relay re-broadcast.
  const peerAddrsDirect = online * perDay(CADENCE.peerAddrsMs)
    + N * a.sessionsPerDay * a.peerConnectsPerSession * 3;
  // Each relay re-publishes every cached connected peer on a 1.5 s debounce whenever
  // any peer-addrs arrives; with ≥ 10 peers per relay arrivals saturate the debounce.
  const relayCap = 1024;               // maxReservations, relay/server.ts
  const perRelay = Math.min(online, relayCap);
  const relayFleet = Math.max(1, Math.ceil(online / relayCap));
  const rebroadcastRounds = Math.min(perDay(CADENCE.relayRebroadcastDebounceMs), perRelay * perDay(CADENCE.peerAddrsMs));
  const peerAddrsRelay = relayFleet * rebroadcastRounds * perRelay;
  const peerAddrs = peerAddrsDirect + peerAddrsRelay;

  const relays = online * a.knownRelays * perDay(CADENCE.relayRegossipMs) + N * a.sessionsPerDay * (1 + a.knownRelays);
  const generation = online * perDay(CADENCE.generationMs);

  // engine-blocks/{shard}: writes + every online holder re-publishing the whole shard every 20 s.
  // A node never receives its own publishes (emitSelf: false), so the re-publish
  // term counts the OTHER online accounts in the shard, each holding the whole
  // shard's blocks (it ingested every valid block on a subscribed topic until 2027-01-02) and at
  // least its own chain.
  const shardAccounts = N / a.numShards;
  const othersOnlineInShard = shardAccounts * a.onlineFraction;
  const blocksHeldByEach = Math.max(1, shardAccounts) * a.chainLength;
  const shardWrites = shardAccounts * a.postsPerDay;
  const shardRepublish = othersOnlineInShard * blocksHeldByEach * perDay(CADENCE.publishLocalDataMs);
  const shard = a.subscribedShards * (shardWrites + shardRepublish);

  const rows: Array<[string, Scope, number, number]> = [
    ['storage/receipts: presence', 'global', presence, s.beacon],
    ['storage/receipts: cache+spot receipts', 'global', cacheReceipts + spotReceipts, s.storageReceipt],
    ['storage/cache-requests', 'global', cacheRequests, s.cacheRequest],
    ['storage/delete-requests', 'global', deletesNet, s.deleteRequest],
    ['storage/replace-requests', 'global', N * a.replacesPerUserPerDay, s.deleteRequest],
    ['files', 'global', files, s.fileAnnouncement],
    ['peer-addrs', 'global', peerAddrs, s.peerAddrs],
    ['relays', 'global', relays, s.relayAnnouncement],
    ['generation', 'global', generation, s.generation],
    ['blocks/0..3 + votes (legacy)', 'dead', 0, 0],
    ['lockouts', 'dead', N * 0.001, 300],
    ['snapshots', 'dead', 0, 0],
    ['engine-blocks/{shard}', 'shard', shard, s.engineBlockGossip],
  ];
  return rows.map(([topic, scope, m, b]) => ({ topic, scope, msgsPerDay: m * amp, bytesPerDay: m * amp * b }));
}

// ── The recommendation ───────────────────────────────────────────────────────

/** Proposed: a provider re-posts its beacon each tick; relays expire it after the lease horizon. */
export const PRESENCE_REFRESH_MS = STORAGE_TICK_MS;
export const PRESENCE_TTL_MS = MAX_OFFLINE_MS;
/** Proposed cap on providers per `GET /presence` or `/holders` answer (same as /providers). */
export const PRESENCE_BATCH = 50;

/**
 * RECOMMENDED: presence and holder records served on demand by relays (verified,
 * multi-relay) and carried point-to-point in exchanges that already happen;
 * storage requests and receipts sent to the parties they concern; dead topics
 * deleted; the shard re-publish made incremental. What one online client
 * receives per day.
 */
export function recommendedTopicCosts(a: TopologyAssumptions, s: MessageSizes): TopicCost[] {
  const N = a.users;
  const providers = N * a.providerFraction;
  const isProviderShare = a.providerFraction;   // expected cost for a random client
  const cidsHeldPerProvider = (N * a.ownFilesPerUser * REDUNDANCY_TARGET) / Math.max(1, providers);

  // Presence it NEEDS: holders of own files (refreshed per session), the k it
  // selects per upload, and a few holders per read. Capped by providers that exist.
  const holderPubs = Math.min(providers, a.ownFilesPerUser * REDUNDANCY_TARGET);
  const presencePulled = holderPubs * a.sessionsPerDay
    + a.uploadsPerUserPerDay * REDUNDANCY_TARGET
    + Math.min(providers, a.readsPerDay * a.holdersNeededPerRead);

  // Point-to-point: a provider receives only requests naming it.
  const cacheRequestsToMe = isProviderShare * (N * a.uploadsPerUserPerDay * REDUNDANCY_TARGET * (1 + a.cacheRetriesPerUpload)) / Math.max(1, providers);
  const receiptsToMe = (a.uploadsPerUserPerDay + a.replacesPerUserPerDay) * REDUNDANCY_TARGET;
  const deletesToMe = isProviderShare * cidsHeldPerProvider * (a.deletesPerUserPerDay + a.replacesPerUserPerDay) / Math.max(1, a.ownFilesPerUser);

  // Incremental publish: own new blocks only; the shard's writes still arrive.
  const shard = a.subscribedShards * (N / a.numShards) * a.postsPerDay;

  const rows: Array<[string, Scope, number, number]> = [
    ['presence (GET /presence, in /providers, in receipts)', 'on-demand', presencePulled, s.beacon],
    ['cache/spot receipts (p2p to the uploader; spot receipts not published)', 'point-to-point', receiptsToMe, s.storageReceipt],
    ['cache requests (p2p to each target)', 'point-to-point', cacheRequestsToMe, s.cacheRequest],
    ['delete/replace (p2p to holders + /files tombstone)', 'point-to-point', deletesToMe, s.deleteRequest],
    ['files (POST /files, no subscription)', 'on-demand', 0, 0],
    ['peer-addrs (deleted)', 'dead', 0, 0],
    ['relays (GET /relays per session, relay-signed)', 'on-demand', a.sessionsPerDay * a.knownRelays, s.relayAnnouncement],
    ['generation (signed resets only)', 'global', 0, 0],
    ['engine-blocks/{shard} (incremental)', 'shard', shard, s.engineBlockGossip],
  ];
  return rows.map(([topic, scope, m, b]) => ({ topic, scope, msgsPerDay: m, bytesPerDay: m * b }));
}

export function total(rows: readonly TopicCost[], filter: (r: TopicCost) => boolean = () => true): number {
  return rows.filter(filter).reduce((s, r) => s + r.bytesPerDay, 0);
}

// ── Presence-only option comparison ──────────────────────────────────────────

export interface PresenceOptionCost {
  option: 'today-global' | 'a-shard' | 'b-on-demand' | 'c-p2p-only' | 'd-dht' | 'e-interest-topics';
  /** Bytes/day one online client receives for presence. */
  clientBytesPerDay: number;
  /** Does it let a READER find a holder's address for an arbitrary CID? */
  servesReaders: boolean;
  /** Does it let an uploader reach a provider on another shard? */
  crossShard: boolean;
}

/** Average Chord lookup hops, MEASURED on the engine's ChordDht at a small ring. */
export function measureDhtHops(nodes: number, lookups = 200): number {
  const dht = new ChordDht(8);
  const ids: string[] = [];
  for (let i = 0; i < nodes; i++) { const id = bytesToHex(utf8ToBytes(`node-${i}`)); ids.push(id); dht.addNode(id); }
  dht.build();
  let hops = 0;
  for (let i = 0; i < lookups; i++) {
    hops += dht.findProviders(`cid-${i}`, ids[(i * 7919) % nodes]!).hops;
  }
  return hops / lookups;
}

export function presenceOptions(a: TopologyAssumptions, s: MessageSizes, dhtHopsPerLog2 = 0.5): PresenceOptionCost[] {
  const today = todayTopicCosts(a, s).find((r) => r.topic === 'storage/receipts: presence')!.bytesPerDay;
  const rec = recommendedTopicCosts(a, s);
  const onDemand = rec.find((r) => r.topic.startsWith('presence'))!.bytesPerDay;
  const beaconsPerProvider = a.sessionsPerDay + DAY_MS / PRESENCE_REFRESH_MS;
  const shardProviders = a.subscribedShards * (a.users / a.numShards) * a.providerFraction;
  const shardOnly = shardProviders * beaconsPerProvider * s.beacon;
  const interestHolders = Math.min(a.users * a.providerFraction,
    a.ownFilesPerUser * REDUNDANCY_TARGET + a.readsPerDay * a.holdersNeededPerRead);
  const hops = Math.max(1, dhtHopsPerLog2 * Math.log2(Math.max(2, a.users * a.onlineFraction * a.providerFraction)));
  const lookups = onDemand / s.beacon;
  const dht = lookups * hops * (s.beacon + 120);
  return [
    { option: 'today-global', clientBytesPerDay: today, servesReaders: false, crossShard: false },
    // (a) alone cannot reach another shard, so an uploader still needs (b) for selection.
    { option: 'a-shard', clientBytesPerDay: shardOnly + onDemand, servesReaders: false, crossShard: true },
    { option: 'b-on-demand', clientBytesPerDay: onDemand, servesReaders: true, crossShard: true },
    { option: 'c-p2p-only', clientBytesPerDay: 0, servesReaders: false, crossShard: false },
    { option: 'd-dht', clientBytesPerDay: dht, servesReaders: true, crossShard: true },
    { option: 'e-interest-topics', clientBytesPerDay: interestHolders * beaconsPerProvider * s.beacon, servesReaders: false, crossShard: true },
  ];
}

// ── The shipping PresenceStore under churn (H-D5) ────────────────────────────

/**
 * Drive the REAL PresenceStore with churning providers over simulated days.
 * `sweepEveryMs` 0 reproduces the shipping wiring (nothing calls sweep).
 */
export function presenceStoreUnderChurn(args: {
  days: number; liveProviders: number; newProvidersPerDay: number; beaconsPerDay: number; sweepEveryMs: number;
}): { size: number; live: number } {
  const store = new PresenceStore();
  const accept = () => true;   // signatures are not what this measures
  let next = 0;
  const live: string[] = [];
  for (let i = 0; i < args.liveProviders; i++) live.push(`p${next++}`);
  const step = DAY_MS / args.beaconsPerDay;
  const churnPerStep = args.newProvidersPerDay / args.beaconsPerDay;
  let churnDebt = 0;
  let cursor = 0;
  let lastSweep = 0;
  for (let t = 0; t < args.days * DAY_MS; t += step) {
    // churn: a provider leaves for good and a brand-new one (new key) arrives
    churnDebt += churnPerStep;
    while (churnDebt >= 1 && live.length > 0) {
      live[cursor % live.length] = `p${next++}`;
      cursor++;
      churnDebt -= 1;
    }
    for (const pub of live) {
      store.record({ beacon: { pub, ts: t }, signature: '' }, accept, t, 60_000);
    }
    if (args.sweepEveryMs > 0 && t - lastSweep >= args.sweepEveryMs) {
      store.sweep(t, PRESENCE_TTL_MS);
      lastSweep = t;
    }
  }
  return { size: store.size(), live: live.length };
}

// ── Relay side of the recommendation ─────────────────────────────────────────

export interface RelayPresenceLoad {
  /** Relays needed for connectivity (projection.ts's relay-tier rule). */
  relayFleet: number;
  /** Beacons one relay stores (latest per provider, rendezvous-replicated). */
  beaconsStoredPerRelay: number;
  bytesStoredPerRelay: number;
  /** Beacon POSTs one relay accepts per day. */
  postsPerRelayPerDay: number;
  /** Presence/holder GETs one relay answers per day (batched ≤ PRESENCE_BATCH, asked of 2 relays). */
  getsPerRelayPerDay: number;
}

/**
 * What serving presence costs a relay. Beacons are assigned to `replication`
 * relays by rendezvous hashing on the provider's pub (net/relay-directory.ts), so
 * a relay holds its SHARE, never the whole set — the archive tier's rule.
 */
export function relayPresenceLoad(
  a: TopologyAssumptions, s: MessageSizes, replication = 3, relayCapacityPeers = 5_000, relayReplication = 2,
): RelayPresenceLoad {
  const online = a.users * a.onlineFraction;
  const relayFleet = Math.max(1, Math.ceil((online * relayReplication) / relayCapacityPeers));
  const replicas = Math.min(replication, relayFleet);
  const providers = a.users * a.providerFraction;
  const beaconsPerProvider = a.sessionsPerDay + DAY_MS / PRESENCE_REFRESH_MS;
  const stored = (providers * replicas) / relayFleet;
  const pulls = recommendedTopicCosts(a, s).find((r) => r.topic.startsWith('presence'))!.msgsPerDay;
  return {
    relayFleet,
    beaconsStoredPerRelay: stored,
    bytesStoredPerRelay: stored * s.beacon,
    postsPerRelayPerDay: (providers * beaconsPerProvider * replicas) / relayFleet,
    getsPerRelayPerDay: (online * Math.ceil(pulls / PRESENCE_BATCH) * 2) / relayFleet,
  };
}

/** Smallest N in the grid at which today's topology exceeds a daily byte budget. */
export function breakEvenUsers(
  base: Omit<TopologyAssumptions, 'users'>, s: MessageSizes, budgetBytesPerDay: number,
  grid: readonly number[] = [1e2, 3e2, 1e3, 3e3, 1e4, 3e4, 1e5, 3e5, 1e6, 1e7, 1e8, 1e9, 1e10],
  cost: (a: TopologyAssumptions, s: MessageSizes) => TopicCost[] = todayTopicCosts,
): number | undefined {
  for (const users of grid) {
    if (total(cost({ ...base, users }, s)) > budgetBytesPerDay) return users;
  }
  return undefined;
}
