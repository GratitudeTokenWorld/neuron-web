/** The bounded caches behind inbound gossip: dedup sets, peer-addr TTL, per-peer rate limit. */

export const MAX_PROCESSED = 50_000;
export const PEER_ADDR_TTL_MS = 10 * 60 * 1000;
/**
 * Peer-addr entries held at once. The key is the gossip-claimed peerId, which
 * costs nothing to mint, so the TTL alone lets a flood fill memory for ten
 * minutes; past the cap the least recently updated entry goes.
 */
export const MAX_PEER_ADDRS = 1_000;
/** Addrs kept per peer — the list is the sender's choice too. */
export const MAX_ADDRS_PER_PEER = 16;
export const BUCKET_CAPACITY = 50;
export const BUCKET_REFILL_PER_SEC = 10;
/**
 * A bucket untouched this long has refilled to capacity (capacity/refill = 5 s),
 * so dropping it is lossless: a returning peer gets a new, equally full bucket.
 */
export const BUCKET_IDLE_MS = 5 * 60 * 1000;
/** Buckets held at once; least recently used goes first. */
export const MAX_BUCKETS = 10_000;
const BUCKET_SWEEP_MS = 60_000;

/** Trim a dedup set to `max`, dropping the oldest insertions first. */
export function capSet(set: Set<string>, max = MAX_PROCESSED): void {
  if (set.size > max) {
    const excess = set.size - max;
    let count = 0;
    for (const v of set) { if (count++ < excess) set.delete(v); else break; }
  }
}

export interface PeerAddrEntry { addrs: string[]; updatedAt: number }

/**
 * Evict entries older than `ttlMs`, record `peerId`, then trim to `max` by
 * dropping the least recently updated. The map is kept in update order
 * (delete + set), so both sweeps stop at the first entry they keep.
 */
export function upsertPeerAddrs(
  table: Map<string, PeerAddrEntry>, peerId: string, addrs: string[], now: number,
  ttlMs = PEER_ADDR_TTL_MS, max = MAX_PEER_ADDRS,
): void {
  for (const [pid, entry] of table) {
    if (now - entry.updatedAt > ttlMs) table.delete(pid);
    else break;
  }
  table.delete(peerId);
  table.set(peerId, { addrs: addrs.slice(0, MAX_ADDRS_PER_PEER), updatedAt: now });
  for (const pid of table.keys()) {
    if (table.size <= max) break;
    table.delete(pid);
  }
}

/**
 * Per-peer gossip token bucket. The key is the message's claimed author, which
 * an attacker mints freely, so buckets are swept when idle (and therefore full)
 * and capped; the map is kept in last-use order so both are O(evicted).
 */
export class PeerRateLimiter {
  private buckets: Map<string, { tokens: number; lastRefill: number }> = new Map();
  private lastSweep = -Infinity;
  constructor(
    private readonly capacity = BUCKET_CAPACITY,
    private readonly refillPerSec = BUCKET_REFILL_PER_SEC,
    private readonly idleMs = BUCKET_IDLE_MS,
    private readonly maxBuckets = MAX_BUCKETS,
  ) {}

  get size(): number { return this.buckets.size; }

  private sweep(now: number): void {
    if (now - this.lastSweep < BUCKET_SWEEP_MS) return;
    this.lastSweep = now;
    for (const [id, b] of this.buckets) {
      if (now - b.lastRefill > this.idleMs) this.buckets.delete(id);
      else break; // last-use order: everything after is fresher
    }
  }

  /** Consume one token from the peer's bucket; false when rate-limited. */
  consume(peerId: string, now: number): boolean {
    this.sweep(now);
    let bucket = this.buckets.get(peerId);
    if (bucket) {
      this.buckets.delete(peerId); // re-insert below: keeps the map in last-use order
    } else {
      bucket = { tokens: this.capacity, lastRefill: now };
      while (this.buckets.size >= this.maxBuckets) {
        const oldest = this.buckets.keys().next().value as string;
        this.buckets.delete(oldest);
      }
    }
    this.buckets.set(peerId, bucket);
    const elapsed = (now - bucket.lastRefill) / 1000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerSec);
    bucket.lastRefill = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens--;
    return true;
  }
}
