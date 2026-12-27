/**
 * The GossipSub adapter smoke's WebRTC signalling rides on. Pure: the libp2p
 * objects are passed in.
 */
import type { GossipSubAdapter } from '../smoke/hubs';

/** The slice of libp2p's pubsub service the adapter needs. */
export interface PubsubLike {
  publish(topic: string, data: Uint8Array): Promise<unknown>;
  subscribe(topic: string): void;
  getSubscribers(topic: string): unknown[];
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
    subscribers: (topic) => pubsub.getSubscribers(topic).length,
    addEventListener: (evt, cb) => pubsub.addEventListener(evt, cb),
    removeEventListener: (evt, cb) => pubsub.removeEventListener(evt, cb),
  };
}
