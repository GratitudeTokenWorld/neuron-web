import { admissibleAt, isBlockTimestamp, MAX_FUTURE_SKEW_MS } from '../core/timestamps.js';

/**
 * Most future-dated blocks held at once. Honest deferrals come only from clocks
 * more than the skew ahead, so this is sized for a flood, not for honest volume.
 */
export const MAX_DEFERRED_BLOCKS = 256;

/**
 * T2 at first sight (core/timestamps.ts): a block dated past `now + skew` is
 * held here until it is admissible, then judged like any arrival. It is a
 * hint, not state: an evicted block is never marked invalid, so a
 * re-broadcast, delta pull or backfill delivers it again. Removers: `takeDue`
 * once admissible, the cap (farthest-dated first — a flood can only displace
 * blocks by dating itself nearer, and those come due and leave), `clear`.
 */
export class FutureDeferrals<B extends { hash: string; timestamp: number }> {
  readonly #held = new Map<string, B>();

  constructor(
    private readonly max = MAX_DEFERRED_BLOCKS,
    private readonly skewMs = MAX_FUTURE_SKEW_MS,
  ) {}

  /**
   * True if `block` may be judged now. Otherwise it is held (or, past the cap,
   * dropped) and false. A timestamp no rule can compare is admitted, so the
   * validator refuses it with its own reason instead of it waiting forever.
   */
  admit(block: B, now: number): boolean {
    if (!isBlockTimestamp(block.timestamp) || admissibleAt(block.timestamp, now, this.skewMs)) return true;
    if (this.#held.has(block.hash)) return false;
    if (this.#held.size >= this.max) {
      let far: B | undefined;
      for (const b of this.#held.values()) if (!far || b.timestamp > far.timestamp) far = b;
      if (!far || far.timestamp <= block.timestamp) return false;
      this.#held.delete(far.hash);
    }
    this.#held.set(block.hash, block);
    return false;
  }

  /** Held blocks admissible at `now`, removed, earliest-dated first (a chain's own order under T1). */
  takeDue(now: number): B[] {
    const due: B[] = [];
    for (const b of this.#held.values()) if (admissibleAt(b.timestamp, now, this.skewMs)) due.push(b);
    for (const b of due) this.#held.delete(b.hash);
    return due.sort((a, b) => a.timestamp - b.timestamp);
  }

  get size(): number { return this.#held.size; }

  clear(): void { this.#held.clear(); }
  drop(which: (b: B) => boolean): void { for (const [k, b] of this.#held) if (which(b)) this.#held.delete(k); }
}
