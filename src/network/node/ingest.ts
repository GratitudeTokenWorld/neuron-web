/**
 * Small bounded structures the node's gossip ingest keeps: engine blocks that
 * arrived before their parent, and the inbox-signal dedup set. Each names what
 * removes an entry (ARCHITECTURE.md §1.1).
 */
import { capSet } from '../p2p/bounded';

/** How long an orphan engine block waits for its parent. */
export const PENDING_BLOCK_TTL_MS = 5 * 60 * 1000;

/** Inbox signals remembered for dedup; the oldest is forgotten past this. */
export const MAX_INBOX = 10_000;

/**
 * Most orphan blocks held at once, network-wide. Gossip senders choose what
 * lands here, so a TTL alone bounded it only by what one TTL of floods could
 * deliver. Past this the oldest orphan goes: it is a hint, not state — the
 * delta pull and peers' re-broadcasts deliver it again once its parent is
 * known. An orphan is never written to the store (node.ts →
 * handleIncomingEngineBlock), so this queue is its only copy.
 */
export const MAX_PENDING_BLOCKS = 4096;

/**
 * Most orphans held for any ONE account, so a single flooding account cannot
 * fill the shared cap and evict every other account's honest orphans. Sized
 * above an honest out-of-order delta burst; past it that account's oldest goes.
 */
export const MAX_PENDING_PER_ACCOUNT = 256;

/**
 * Engine blocks waiting for their parent, keyed by the parent hash. An entry
 * leaves when the parent lands (`take`), when it outlives the TTL (swept on
 * every enqueue), or when a cap evicts it — oldest first, per account
 * (`maxPerAccount`) and in total (`maxTotal`). A re-delivered orphan (the
 * ingest clears gossip dedup, so a re-broadcast arrives again) is held once.
 */
export class PendingBlocks<B extends { hash: string; previousHash: string; accountId?: string }> {
  private readonly byParent = new Map<string, { blocks: B[]; addedAt: number }>();
  /** Held blocks per account; an account leaves at zero, so this is bounded by `byParent`. */
  private readonly perAccount = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly ttlMs = PENDING_BLOCK_TTL_MS,
    private readonly maxTotal = MAX_PENDING_BLOCKS,
    private readonly maxPerAccount = MAX_PENDING_PER_ACCOUNT,
  ) {}

  /** Queue `block` under its parent; expired entries are dropped first, then the caps apply. */
  add(block: B, now: number): void {
    for (const [k, v] of this.byParent) {
      if (now - v.addedAt > this.ttlMs) this.dropEntry(k, v.blocks);
    }
    const existing = this.byParent.get(block.previousHash);
    if (existing?.blocks.some((b) => b.hash === block.hash)) return;

    const acct = block.accountId ?? '';
    if ((this.perAccount.get(acct) ?? 0) >= this.maxPerAccount) this.evictOldest((b) => (b.accountId ?? '') === acct);
    if (this.total >= this.maxTotal) this.evictOldest(() => true);

    const entry = this.byParent.get(block.previousHash);
    if (entry) entry.blocks.push(block);
    else this.byParent.set(block.previousHash, { blocks: [block], addedAt: now });
    this.count(block, +1);
  }

  /** The children waiting on `parentHash`, removed from the queue. */
  take(parentHash: string): B[] | undefined {
    const entry = this.byParent.get(parentHash);
    if (!entry) return undefined;
    this.dropEntry(parentHash, entry.blocks);
    return entry.blocks;
  }

  /** Parents with waiting children. */
  get size(): number { return this.byParent.size; }

  /** Orphan blocks held, across every parent. */
  get blockCount(): number { return this.total; }

  /** The oldest held block matching `match` (Map order is arrival order of the parent entry). */
  private evictOldest(match: (b: B) => boolean): void {
    for (const [k, v] of this.byParent) {
      const i = v.blocks.findIndex(match);
      if (i < 0) continue;
      const [gone] = v.blocks.splice(i, 1);
      this.count(gone!, -1);
      if (v.blocks.length === 0) this.byParent.delete(k);
      return;
    }
  }

  private dropEntry(parentHash: string, blocks: B[]): void {
    this.byParent.delete(parentHash);
    for (const b of blocks) this.count(b, -1);
  }

  private count(block: B, delta: number): void {
    const acct = block.accountId ?? '';
    const n = (this.perAccount.get(acct) ?? 0) + delta;
    if (n <= 0) this.perAccount.delete(acct);
    else this.perAccount.set(acct, n);
    this.total += delta;
  }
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
