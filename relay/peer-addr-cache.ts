/**
 * The relay's peer-addrs replay cache: the latest peer-addrs message per
 * sender, replayed to late joiners (p2p.ts → wireRelayNode explains why).
 *
 * Keyed by the AUTHENTICATED gossip sender: `offer` refuses a payload whose
 * peerId is not the peer that signed the gossip message, so nobody can plant
 * or overwrite another peer's addresses here (and so in every client the relay
 * replays to), and keeps only that peer's own circuit addrs and smoke address.
 * It must still name its remover (CLAUDE.md → scale invariant):
 *   - entries are kept in write order (re-writing a key moves it to the back),
 *     so the expired ones are always at the FRONT and `set` pops them off in
 *     amortised O(1) — no scan on the hot path;
 *   - the count is capped at `maxEntries`; past it the oldest write goes first;
 *   - a payload over `maxBytes` is not cached at all (honest ones are a peerId,
 *     a few circuit addrs and a smoke address — well under 1 KB).
 */

import { PEER_ADDR_TTL_MS, sanitizePeerAddrs } from '../src/network/p2p/bounded.js';

/** Shared with the client table (src/network/p2p/bounded.ts): one TTL on both sides. */
export { PEER_ADDR_TTL_MS };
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

  /**
   * A peer-addrs gossip message as received: cached only when its peerId is
   * `sender`, the publisher gossipsub authenticated (StrictSign) — undefined for
   * an unsigned message. Another relay's replay is that relay's message, so it
   * is refused too; the named peer's own publish reaches us directly. What is
   * cached is what sanitizePeerAddrs keeps, the rule every client applies, so
   * the relay never re-signs addresses a client would drop.
   */
  offer(sender: string | undefined, topic: string, data: Uint8Array, now = Date.now()): boolean {
    if (!sender || data.byteLength > this.maxBytes) return false;
    let decoded: unknown;
    try { decoded = JSON.parse(new TextDecoder().decode(data)); } catch { return false; }
    const payload = sanitizePeerAddrs(decoded);
    if (!payload || payload.peerId !== sender) return false;
    return this.set(sender, topic, new TextEncoder().encode(JSON.stringify(payload)), now);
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
