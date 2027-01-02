/**
 * The libp2p side of the relay: circuit relay v2 + DHT server + GossipSub
 * router, the relay-to-relay mesh, the gossip handlers that feed the archives,
 * and the generation follower.
 */

import { createLibp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { WebSockets as WsMatcher, WebSocketsSecure as WssMatcher } from '@multiformats/multiaddr-matcher';
import { tcp } from '@libp2p/tcp';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@libp2p/yamux';
import { circuitRelayServer } from '@libp2p/circuit-relay-v2';
import { gossipsub } from '@chainsafe/libp2p-gossipsub';
import { RELAY_DOOR } from './door.js';
import { followSubscribers, RELAY_MESH } from '../src/network/gossip-hub.js';
import { identify } from '@libp2p/identify';
import { kadDHT } from '@libp2p/kad-dht';
import { ping } from '@libp2p/ping';
import type { RelayPrivateKey } from './identity-keys.js';
import { ARCHIVE_ENABLED, LISTEN, PEER_RELAYS, PORT, PROTOCOL_VERSION, TLS_HOST, dlog, networkFromTopic } from './config.js';
import { tlsRelayAddr } from '../src/network/account-resolver.js';
import { archiveEngineBlock, engineBlockStore, setConflictPublisher } from './engine-blocks.js';
import { deltaRows } from './block-queries.js';
import { archiveAccountRecord } from './accounts.js';
import { archiveFileRecord } from './files.js';
import { setPubsubRef } from './backfill.js';
import { followPeerGenerations, getGeneration, handleResetMessage } from './generation.js';
import { decodeBlockMessage, encodeBlockMessage, encodeBlockPair } from '../src/engine/core/block-codec.js';
import { TopicMirror } from './topic-mirror.js';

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
          `/ip4/${LISTEN || '0.0.0.0'}/tcp/${PORT}/ws`,
          `/ip4/${LISTEN || '0.0.0.0'}/tcp/${PORT + 1}`,
        ],
        // Public listen addrs stay unverified, so without this the relay
        // advertises only loopback (identify, reservation addrs, /relay-info
        // `multiaddrs`). The wss one is dialable from http and https pages alike.
        appendAnnounce: TLS_HOST ? [tlsRelayAddr(TLS_HOST)] : [],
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
      connectionManager: RELAY_DOOR,
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      services: {
        pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false, runOnLimitedConnection: true, ...RELAY_MESH }) as GossipsubFactory,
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
  setConflictPublisher((network, shard, a, b) => {
    const topic = `neuronchain/${PROTOCOL_VERSION}/${network}/engine-conflict/${shard}`;
    pubsub.publish(topic, encodeBlockPair(a, b)).catch(() => {});
  });

  // ── Generation follower: converge on peer relays' reset epoch ──────────────
  // (generation.ts → followPeerGenerations.)
  if (PEER_RELAYS.length > 0) {
    setInterval(followPeerGenerations, 60_000);
  }

  const fixedTopics = new Set<string>();
  for (const network of ['testnet', 'mainnet']) {
    const pfx = `neuronchain/${PROTOCOL_VERSION}/${network}`;
    for (const name of ['accounts', 'generation', 'files', 'relays']) fixedTopics.add(`${pfx}/${name}`);
  }
  for (const t of fixedTopics) pubsub.subscribe(t);
  // Storage requests, receipts and presence ride no topic since D8: they go
  // point to point, and presence is asked of GET /presence (presence.ts).
  // NOTE: dynamic topics (engine-blocks/{shard}, engine-delta-req/{shard},
  // inbox/{pubShort}, the smoke signal topics ws/{peerId}) are forwarded by
  // the subscription-change mirror further below (topic-mirror.ts).

  // Serve an archived account's chain tail on a delta request.
  function serveEngineDeltaFromArchive(accountId: string, haveIndex: number, shard: number, network: string) {
    if (!ARCHIVE_ENABLED) return;
    const topic = `neuronchain/${PROTOCOL_VERSION}/${network}/engine-blocks/${shard}`;
    const matches = deltaRows(engineBlockStore, accountId, network, haveIndex);
    // Stamped with this relay's epoch: a client past it drops what a stale archive serves.
    for (const r of matches) {
      pubsub.publish(topic, encodeBlockMessage(getGeneration(), r.block)).catch(() => {});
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

    // Archive every engine block we see (binary: block-codec.ts → encodeBlockMessage).
    if (topic.includes('/engine-blocks/')) {
      try { archiveEngineBlock(decodeBlockMessage(msg.data).block, networkFromTopic(topic)); } catch { /* malformed */ }
      return;
    }
    // G1 directory tier (/resolve).
    if (topic.endsWith('/accounts')) {
      // Source = the originating peer: its share of the pending set (accounts.ts, S40 (c)).
      const source = msg.type === 'signed' ? `gossip:${msg.from.toString()}` : 'gossip:unsigned';
      try { archiveAccountRecord(JSON.parse(new TextDecoder().decode(msg.data)), networkFromTopic(topic), source); } catch { /* malformed */ }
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
        void handleResetMessage(network, JSON.parse(new TextDecoder().decode(msg.data)));
      } catch { /* malformed */ }
      return;
    }
    // Everything else is merely forwarded. No peer-addrs cache or replay: no
    // client needs every peer's address (DECISIONS.md D8).
  });

  // Mirror the per-peer topics peers subscribe to (topic-mirror.ts), and drop
  // each once no peer subscribes — the mirror's remover.
  const mirror = new TopicMirror(PROTOCOL_VERSION, fixedTopics);
  followSubscribers(pubsub as unknown as Parameters<typeof followSubscribers>[0], topic => mirror.add(topic));
  setInterval(() => {
    for (const t of mirror.sweep(topic => pubsub.getSubscribers(topic).length)) {
      try { pubsub.unsubscribe(t); } catch { /* not subscribed */ }
    }
  }, 60_000);
}
