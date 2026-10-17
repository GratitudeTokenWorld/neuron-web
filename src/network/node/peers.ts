/**
 * Peer-dial ordering and the GossipSub adapter smoke's WebRTC signalling rides
 * on. Pure: the libp2p objects are passed in.
 */
import type { GossipSubAdapter } from '../smoke/hubs';

/**
 * The addresses to try for `peerId`, in order: simplified
 * /p2p/{relay}/p2p-circuit/p2p/{peer} addrs over each open connection first —
 * received addrs with wss/http-path components can fail the circuit transport's
 * dialFilter ("Can't interpret protocol p2p-circuit") — then the received ones.
 */
export function dialOrder(peerId: string, connectedPeerIds: Iterable<string>, addrs: readonly string[]): string[] {
  const constructed: string[] = [];
  for (const relayId of connectedPeerIds) {
    if (relayId !== peerId) {
      constructed.push(`/p2p/${relayId}/p2p-circuit/p2p/${peerId}`);
    }
  }
  return [...constructed, ...addrs];
}

/** The slice of libp2p's pubsub service the adapter needs. */
export interface PubsubLike {
  publish(topic: string, data: Uint8Array): Promise<unknown>;
  subscribe(topic: string): void;
  addEventListener(event: string, handler: EventListener): void;
  removeEventListener(event: string, handler: EventListener): void;
}

/**
 * WebRTC signalling rides the GossipSub mesh rather than a relay WebSocket
 * hub, so the hub is not a single point of failure. Publish is fire-and-forget.
 */
export function gossipSubAdapter(pubsub: PubsubLike, peerId: string, networkId: string): GossipSubAdapter {
  return {
    peerId,
    networkId,
    publish: (topic, data) => { pubsub.publish(topic, data).catch(() => {}); },
    subscribe: (topic) => pubsub.subscribe(topic),
    addEventListener: (evt, cb) => pubsub.addEventListener(evt, cb),
    removeEventListener: (evt, cb) => pubsub.removeEventListener(evt, cb),
  };
}
