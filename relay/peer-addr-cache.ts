/**
 * The relay's peer-addrs replay cache: the latest peer-addrs message per
 * sender, replayed to late joiners (p2p.ts → wireRelayNode explains why).
 *
 * Keyed by a peerId taken from the gossip payload — a value any outsider
 * chooses — so it must name its remover (CLAUDE.md → scale invariant). It used
 * to check its 3-minute TTL only on READ, so every peerId ever gossiped stayed
 * forever. Now:
 *   - entries are kept in write order (re-writing a key moves it to the back),
 *     so the expired ones are always at the FRONT and `set` pops them off in
 *     amortised O(1) — no scan on the hot path;
 *   - the count is capped at `maxEntries`; past it the oldest write goes first;
 *   - a payload over `maxBytes` is not cached at all (honest ones are a peerId,
 *     a few circuit addrs and a smoke address — well under 1 KB).
 */

/** The TTL the read paths always applied — unchanged, now also the remover. */
export const PEER_ADDR_TTL_MS = 3 * 60 * 1000;
/** 2 × the circuit relay's maxReservations: room for every peer this relay can hold. */
export const PEER_ADDR_CACHE_MAX = 2048;
export const PEER_ADDR_MAX_BYTES = 8 * 1024;

export interface CachedPeerAddr { topic: string; data: Uint8Array; timestamp: number }

export class PeerAddrCache {
  readonly #entries = new Map<string, CachedPeerAddr>();

  constructor(
    readonly ttlMs = PEER_ADDR_TTL_MS,
    readonly maxEntries = PEER_ADDR_CACHE_MAX,
    readonly maxBytes = PEER_ADDR_MAX_BYTES,
  ) {}

  get size() { return this.#entries.size; }

  /** Record `peerId`'s latest message; false if it was refused (too large). */
  set(peerId: string, topic: string, data: Uint8Array, now = Date.now()): boolean {
    if (data.byteLength > this.maxBytes) return false;
    // delete-then-set: Map keeps first-insertion order, and the eviction below
    // relies on the front being the oldest WRITE.
    this.#entries.delete(peerId);
    this.#entries.set(peerId, { topic, data, timestamp: now });
    this.evictExpired(now);
    while (this.#entries.size > this.maxEntries) {
      const oldest = this.#entries.keys().next().value as string;
      this.#entries.delete(oldest);
    }
    return true;
  }

  /** Pop expired entries off the front; stops at the first live one. */
  evictExpired(now = Date.now()): number {
    let dropped = 0;
    for (const [peerId, e] of this.#entries) {
      if (now - e.timestamp < this.ttlMs) break;
      this.#entries.delete(peerId);
      dropped++;
    }
    return dropped;
  }

  /** Unexpired entries on `topic` whose peer passes `include` (the "connected" filter). */
  *fresh(topic: string, include: (peerId: string) => boolean, now = Date.now()): Generator<CachedPeerAddr> {
    for (const [peerId, e] of this.#entries) {
      if (e.topic === topic && now - e.timestamp < this.ttlMs && include(peerId)) yield e;
    }
  }

  has(peerId: string) { return this.#entries.has(peerId); }
}
