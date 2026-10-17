/**
 * Small bounded structures the node's gossip ingest keeps: engine blocks that
 * arrived before their parent, and the inbox-signal dedup set. Each names what
 * removes an entry (CLAUDE.md → the invariant has two dimensions).
 */
import { capSet } from '../p2p/bounded';

/** How long an orphan engine block waits for its parent. */
export const PENDING_BLOCK_TTL_MS = 5 * 60 * 1000;

/** Inbox signals remembered for dedup; the oldest is forgotten past this. */
export const MAX_INBOX = 10_000;

/**
 * Engine blocks waiting for their parent, keyed by the parent hash. An entry
 * leaves when the parent lands (`take`) or when it outlives the TTL — swept on
 * every enqueue. ⚠ Bounded by TTL only, not by count: what gossip can put
 * here within one TTL is sender-chosen (an open item, not fixed by the split).
 */
export class PendingBlocks<B extends { previousHash: string }> {
  private readonly byParent = new Map<string, { blocks: B[]; addedAt: number }>();

  constructor(private readonly ttlMs = PENDING_BLOCK_TTL_MS) {}

  /** Queue `block` under its parent; expired entries are dropped first. */
  add(block: B, now: number): void {
    for (const [k, v] of this.byParent) {
      if (now - v.addedAt > this.ttlMs) this.byParent.delete(k);
    }
    const existing = this.byParent.get(block.previousHash);
    if (existing) existing.blocks.push(block);
    else this.byParent.set(block.previousHash, { blocks: [block], addedAt: now });
  }

  /** The children waiting on `parentHash`, removed from the queue. */
  take(parentHash: string): B[] | undefined {
    const entry = this.byParent.get(parentHash);
    if (!entry) return undefined;
    this.byParent.delete(parentHash);
    return entry.blocks;
  }

  get size(): number { return this.byParent.size; }
}

/** Insertion-ordered seen-set that forgets its oldest entry past `max`. */
export class BoundedSeen {
  private readonly seen = new Set<string>();

  constructor(private readonly max = MAX_INBOX) {}

  has(key: string): boolean { return this.seen.has(key); }

  add(key: string): void {
    this.seen.add(key);
    capSet(this.seen, this.max);
  }

  clear(): void { this.seen.clear(); }

  get size(): number { return this.seen.size; }
}

/** The dedup key for one inbox signal. */
export function inboxSignalKey(blockHash: string, sender: string): string {
  return `${blockHash}:${sender}`;
}

/**
 * The string an inbox signal's signature covers — one builder for signer and
 * verifier (SCREENING.md §3). The sender signs with its ENGINE key over accountId.
 */
export function inboxSignalPayload(blockHash: string, sender: string, recipient: string, amount: number | string): string {
  return `inbox:${blockHash}:${sender}:${recipient}:${amount}`;
}
