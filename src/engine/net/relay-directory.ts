import { hashHex, utf8ToBytes, type Hex } from '../core/hash.js';

/**
 * Relay federation by rendezvous (HRW) hashing: a peer maps to its `replication`
 * highest-scoring relays, score = H(relayId ‖ peerId). Deterministic with no
 * coordinator, balanced, and adding/removing a relay reshuffles only ≈1/relays
 * of peers — capacity scales by adding relays. ARCHITECTURE.md §6.2; used only
 * by sims so far (no runtime caller).
 */
export class RelayDirectory {
  private readonly relays = new Set<Hex>();

  add(relayId: Hex): this {
    this.relays.add(relayId);
    return this;
  }

  remove(relayId: Hex): this {
    this.relays.delete(relayId);
    return this;
  }

  size(): number {
    return this.relays.size;
  }

  list(): Hex[] {
    return [...this.relays];
  }

  /** The `replication` relays a peer should reserve on, highest HRW score first. */
  assign(peerId: Hex, replication = 2): Hex[] {
    const scored: { relay: Hex; score: Hex }[] = [];
    for (const relay of this.relays) {
      scored.push({ relay, score: hashHex(utf8ToBytes(`${relay}:${peerId}`)) });
    }
    scored.sort((a, b) => (a.score > b.score ? -1 : a.score < b.score ? 1 : 0));
    return scored.slice(0, Math.min(replication, scored.length)).map((s) => s.relay);
  }

  /** Relays needed to serve `peers` at `replication` given a per-relay capacity. */
  static relaysNeeded(peers: number, replication: number, perRelayCap: number): number {
    return Math.ceil((peers * replication) / perRelayCap);
  }
}
