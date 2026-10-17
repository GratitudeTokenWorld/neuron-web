/** The bounded caches behind inbound gossip: dedup sets, peer-addr TTL, per-peer rate limit. */

export const MAX_PROCESSED = 50_000;
export const PEER_ADDR_TTL_MS = 10 * 60 * 1000;
export const BUCKET_CAPACITY = 50;
export const BUCKET_REFILL_PER_SEC = 10;

/** Trim a dedup set to `max`, dropping the oldest insertions first. */
export function capSet(set: Set<string>, max = MAX_PROCESSED): void {
  if (set.size > max) {
    const excess = set.size - max;
    let count = 0;
    for (const v of set) { if (count++ < excess) set.delete(v); else break; }
  }
}

export interface PeerAddrEntry { addrs: string[]; updatedAt: number }

/** Evict entries older than `ttlMs`, then record `peerId` (TTL-evicted on insert). */
export function upsertPeerAddrs(
  table: Map<string, PeerAddrEntry>, peerId: string, addrs: string[], now: number, ttlMs = PEER_ADDR_TTL_MS,
): void {
  for (const [pid, entry] of table) {
    if (now - entry.updatedAt > ttlMs) table.delete(pid);
  }
  table.set(peerId, { addrs, updatedAt: now });
}

/** Per-peer gossip token bucket. */
export class PeerRateLimiter {
  private buckets: Map<string, { tokens: number; lastRefill: number }> = new Map();
  constructor(private readonly capacity = BUCKET_CAPACITY, private readonly refillPerSec = BUCKET_REFILL_PER_SEC) {}

  get size(): number { return this.buckets.size; }

  /** Consume one token from the peer's bucket; false when rate-limited. */
  consume(peerId: string, now: number): boolean {
    let bucket = this.buckets.get(peerId);
    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefill: now };
      this.buckets.set(peerId, bucket);
    }
    const elapsed = (now - bucket.lastRefill) / 1000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerSec);
    bucket.lastRefill = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens--;
    return true;
  }
}
