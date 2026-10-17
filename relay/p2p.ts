/**
 * The libp2p side of the relay: circuit relay v2 + DHT server + GossipSub
 * router, the relay-to-relay mesh, the gossip handlers that feed the archives,
 * the generation follower, and the peer-addr cache/replay.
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
import type { RelayPrivateKey } from './identity-keys.js';
import { ARCHIVE_ENABLED, PEER_RELAYS, PORT, PROTOCOL_VERSION, dlog, networkFromTopic } from './config.js';
import { archiveEngineBlock, engineBlockStore, setConflictPublisher } from './engine-blocks.js';
import { deltaRows } from './block-queries.js';
import { archiveAccountRecord } from './accounts.js';
import { archiveFileRecord } from './files.js';
import { setPubsubRef } from './backfill.js';
import { followPeerGenerations, handleResetMessage } from './generation.js';

// gossipsub 14 is typed against @libp2p/interface 2.x, libp2p 3.x against 3.x;
// applyGossipsubCompat bridges the runtime gap, this the type gap.
type ServiceOf<F> = F extends (...args: never[]) => (...args: never[]) => infer S ? S : never;
type GossipsubService = ServiceOf<typeof gossipsub>;
type GossipsubFactory = (components: unknown) => GossipsubService;
export type RelayNode = Awaited<ReturnType<typeof createLibp2p<{
  pubsub: GossipsubService; identify: ServiceOf<typeof identify>; ping: ServiceOf<typeof ping>;
  relay: ServiceOf<typeof circuitRelayServer>; dht: ServiceOf<typeof kadDHT>;
}>>>;

type PrivateKey = RelayPrivateKey;

const NUM_SYNAPSES = 4;

/**
 * Create and start the libp2p node, then wire it up. Null if it fails to start
 * (e.g. EADDRINUSE) — the caller's HTTP server stays up regardless.
 */
export async function startP2P(privKey: PrivateKey): Promise<RelayNode | null> {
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
    return null;
  }
  await wireRelayNode(node);
  return node;
}

async function wireRelayNode(node: RelayNode) {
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
  setPubsubRef(pubsub);   // see requestArchiveBackfill — HTTP handlers run outside this closure

  // Arm the conflict publisher (see engine-blocks.ts → indexEngineRow).
  setConflictPublisher((network, shard, aHex, bHex) => {
    const topic = `neuronchain/${PROTOCOL_VERSION}/${network}/engine-conflict/${shard}`;
    pubsub.publish(topic, new TextEncoder().encode(JSON.stringify({ a: aHex, b: bHex }))).catch(() => {});
  });

  // ── Generation follower: converge on peer relays' reset epoch ──────────────
  // (generation.ts → followPeerGenerations.)
  if (PEER_RELAYS.length > 0) {
    setInterval(followPeerGenerations, 60_000);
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
  const peerAddrCache = new Map<string, { topic: string; data: Uint8Array; timestamp: number }>();
  // topic → setTimeout handle (debounce)
  const rebroadcastTimers = new Map<string, ReturnType<typeof setTimeout>>();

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
    const matches = deltaRows(engineBlockStore.values(), accountId, network, haveIndex);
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
        const network = networkFromTopic(topic);
        if (network !== 'testnet') return; // reset is testnet-only
        handleResetMessage(network, JSON.parse(new TextDecoder().decode(msg.data)));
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
}
