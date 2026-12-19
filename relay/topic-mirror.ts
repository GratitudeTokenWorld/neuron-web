/**
 * Which topics a relay subscribes to because a peer did, and when it stops.
 *
 * A GossipSub node forwards only topics it subscribes to, so a client's
 * per-target topics — shard and inbox topics, and the smoke WebRTC signal
 * topic `neuronchain/{network}/ws/{peerId}` — cross the relay only if it
 * mirrors them. The signal topic carries no PROTOCOL_VERSION; until D8 it
 * crossed only on the direct client-to-client links that peer-addrs dialled
 * (every peer: O(N)), so deleting peer-addrs made the relay its only path.
 *
 * Every mirrored topic is per peer or per session, so a mirror that never
 * unsubscribes grows with every peer ever seen. `sweep` is the remover:
 * a topic no peer subscribes to any more is dropped (ARCHITECTURE §1.1).
 */

/** At most this many mirrored topics; past it a new one is refused, never an old one evicted. */
export const MAX_MIRRORED_TOPICS = 50_000;

const SIGNAL_TOPIC = /^neuronchain\/(testnet|mainnet)\/ws\/[A-Za-z0-9]{1,128}$/;

export function isMirrorable(topic: string, protocolVersion: string): boolean {
  return topic.startsWith(`neuronchain/${protocolVersion}/`) || SIGNAL_TOPIC.test(topic);
}

export class TopicMirror {
  readonly #mirrored = new Set<string>();

  constructor(
    private readonly protocolVersion: string,
    /** Subscribed for the relay's own use: never mirrored, never swept. */
    private readonly fixed: ReadonlySet<string>,
    private readonly max = MAX_MIRRORED_TOPICS,
  ) {}

  /** A peer subscribed to `topic`: true when the relay should subscribe too. */
  add(topic: string): boolean {
    if (this.fixed.has(topic) || this.#mirrored.has(topic)) return false;
    if (!isMirrorable(topic, this.protocolVersion)) return false;
    if (this.#mirrored.size >= this.max) return false;
    this.#mirrored.add(topic);
    return true;
  }

  /** Topics no peer subscribes to any more — the caller unsubscribes them. */
  sweep(subscriberCount: (topic: string) => number): string[] {
    const gone: string[] = [];
    for (const t of this.#mirrored) {
      if (subscriberCount(t) > 0) continue;
      this.#mirrored.delete(t);
      gone.push(t);
    }
    return gone;
  }

  get size(): number { return this.#mirrored.size; }
}
