/**
 * What the publish loop sends, and when. The node broadcasts its OWN account
 * records plus the engine blocks it holds — every held block on a full pass
 * (a new peer, or an explicit re-broadcast), otherwise only blocks not yet
 * broadcast. Each block goes on its shard topic; receivers dedup on hash, and a
 * full pass is bounded by what this node holds (own + followed).
 */

/**
 * Publish `blocks` through `publish`, skipping those already in `published`
 * unless `full`, and mark each one sent. `published` is a WeakSet so an entry
 * goes when its block leaves the ledger — nothing to sweep. Returns the count
 * sent. A block is marked only AFTER its publish returns, so a throwing publish
 * leaves it eligible for the next incremental pass.
 */
export function publishBlocks<B extends object>(
  blocks: Iterable<B>, published: WeakSet<B>, full: boolean, publish: (block: B) => void,
): number {
  let sent = 0;
  for (const block of blocks) {
    if (!full && published.has(block)) continue;
    publish(block);
    published.add(block);
    sent++;
  }
  return sent;
}

/**
 * Debounced publish: the last call's delay wins, and a debounced publish that
 * ANY caller asked to be full stays full. One owner for the debounce timer and
 * the pending-full flag.
 */
export class PublishScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private fullPending = false;

  constructor(private readonly run: (full: boolean) => void) {}

  schedule(delayMs: number, full: boolean): void {
    this.fullPending ||= full;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      const f = this.fullPending;
      this.fullPending = false;
      this.run(f);
    }, delayMs);
  }

  /** Drop a pending publish (stop()). The full flag is kept, as before. */
  cancel(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }
}
