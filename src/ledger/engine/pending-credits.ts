import type { Block } from '../../engine/core/block.js';

/**
 * D16 (ARCHITECTURE §13 S30): a receive credits only once its source is shown.
 * The receive block always joins its chain — refusing it would truncate a
 * recipient replayed before its sender (CLAUDE.md, replay order) — but its
 * amount stays PENDING, outside the spendable balance, until the source send is
 *  - proven by a G2 packet (or restored from one), or
 *  - held in a chain this node holds AND backed: its sender's balance after it
 *    still covers every credit of that chain, up to it, that is itself pending.
 * A send that spends pending credit is kept (never refused: its source may only
 * be late) but is not offered to its recipient until that credit releases.
 *
 * Every rule is monotone (a release only enables more releases; appending
 * blocks never un-backs an earlier send), so the released set is the least
 * fixpoint of the evidence held, whatever order it arrived in: replay in any
 * order converges, and cycles of credit with no outside source never release.
 * The state is derived from blocks the node persists (chains, proven sends),
 * so a reload recomputes it. Bounded by held chains; entries leave on release,
 * on `forgetAccount` (purge) and on `clear` (reset).
 */

export interface CreditContext {
  getBlock(hash: string): Block | undefined;
  /** `block` sits at its index in a chain this node holds. */
  isHeld(block: Block): boolean;
  isFrozen(accountId: string): boolean;
  /**
   * D21 stratum 1: the send was recalled or pooled. Fixed before this
   * fixpoint runs (a function of the held set), so it never releases; a change
   * to it after a release needs `clear` + re-note (EngineLedger.recomputeCredits).
   */
  isVoided?(sendHash: string): boolean;
}

interface Pending { hash: string; accountId: string; index: number; sourceHash: string; amount: bigint }

export class PendingCredits {
  /** receive hash → its unreleased credit. */
  readonly #pending = new Map<string, Pending>();
  /** source send hash → the receive waiting on it (one: a send is received once, S33). */
  readonly #bySource = new Map<string, string>();
  /** accountId → its pending receive hashes. */
  readonly #byAccount = new Map<string, Set<string>>();
  /** Sends proven by a G2 packet and not yet consumed by a receive. */
  readonly #proven = new Map<string, Block>();
  /** accountId → its held sends that spend pending credit (not offered yet). */
  readonly #unbacked = new Map<string, Map<string, Block>>();

  constructor(
    private readonly ctx: CreditContext,
    /** A held send became backed: offer it to its recipient. */
    private readonly onBacked: (send: Block) => void,
  ) {}

  /** Credit of `accountId` not yet shown to be real. */
  pendingOf(accountId: string): bigint {
    return this.#sumPending(accountId, Infinity);
  }

  /** Pending credit of `accountId` from receives at index ≤ `index` — what a checkpoint states (D19). */
  pendingThrough(accountId: string, index: number): bigint {
    return this.#sumPending(accountId, index);
  }

  /** Is this receive's credit still pending? */
  isPending(receiveHash: string): boolean {
    return this.#pending.has(receiveHash);
  }

  /** Is a pending receive waiting for this send? */
  awaits(sendHash: string): boolean {
    return this.#bySource.has(sendHash);
  }

  /** Does `send`'s chain cover it without pending credit? */
  isBacked(send: Block): boolean {
    if (this.ctx.isFrozen(send.accountId)) return false;
    return send.balance - this.#sumPending(send.accountId, send.index) >= 0n;
  }

  /** A receive joined a held chain (linkage and S33 already checked). */
  noteReceive(r: Block): void {
    if (!r.sourceHash || r.amount === undefined) return;
    if (this.#releasable(r.accountId, r.sourceHash, r.amount)) {
      this.#proven.delete(r.sourceHash);   // consumed
      return;
    }
    this.#pending.set(r.hash, { hash: r.hash, accountId: r.accountId, index: r.index, sourceHash: r.sourceHash, amount: r.amount });
    this.#bySource.set(r.sourceHash, r.hash);
    let set = this.#byAccount.get(r.accountId);
    if (!set) this.#byAccount.set(r.accountId, set = new Set());
    set.add(r.hash);
  }

  /** A send joined a held chain: offered now if backed, else once its funding releases. */
  noteSend(s: Block): void {
    if (this.isBacked(s)) {
      this.onBacked(s);
      this.#resolve([s.hash]);
      return;
    }
    let m = this.#unbacked.get(s.accountId);
    if (!m) this.#unbacked.set(s.accountId, m = new Map());
    m.set(s.hash, s);
  }

  /** A send proven by a G2 packet (D15's checks passed) or restored from one. */
  noteProven(s: Block): void {
    this.#proven.set(s.hash, s);
    this.#resolve([s.hash]);
  }

  /** A frozen account's held sends will never be offered. */
  dropUnbacked(accountId: string): void {
    this.#unbacked.delete(accountId);
  }

  forgetAccount(accountId: string): void {
    for (const h of this.#byAccount.get(accountId) ?? []) this.#remove(h);
    this.#unbacked.delete(accountId);
  }

  clear(): void {
    this.#pending.clear(); this.#bySource.clear(); this.#byAccount.clear();
    this.#proven.clear(); this.#unbacked.clear();
  }

  #sumPending(accountId: string, uptoIndex: number): bigint {
    let sum = 0n;
    for (const h of this.#byAccount.get(accountId) ?? []) {
      const p = this.#pending.get(h)!;
      if (p.index <= uptoIndex) sum += p.amount;
    }
    return sum;
  }

  #releasable(recipient: string, sourceHash: string, amount: bigint): boolean {
    const src = this.ctx.getBlock(sourceHash);
    if (!src || src.type !== 'send' || src.recipient !== recipient || src.amount !== amount) return false;
    if (this.ctx.isFrozen(src.accountId) || this.ctx.isVoided?.(src.hash)) return false;
    if (this.#proven.has(src.hash)) return true;
    return this.ctx.isHeld(src) && this.isBacked(src);
  }

  #remove(receiveHash: string): void {
    const p = this.#pending.get(receiveHash);
    if (!p) return;
    this.#pending.delete(receiveHash);
    this.#bySource.delete(p.sourceHash);
    const set = this.#byAccount.get(p.accountId);
    set?.delete(receiveHash);
    if (set && set.size === 0) this.#byAccount.delete(p.accountId);
  }

  /** Release what the given sources now show, and everything that unlocks (worklist, no recursion). */
  #resolve(sources: string[]): void {
    const queue = [...sources];
    while (queue.length) {
      const rh = this.#bySource.get(queue.pop()!);
      const p = rh ? this.#pending.get(rh) : undefined;
      if (!p || !this.#releasable(p.accountId, p.sourceHash, p.amount)) continue;
      this.#remove(p.hash);
      this.#proven.delete(p.sourceHash);
      // The released credit may back sends of the same chain that spent it.
      const waiting = this.#unbacked.get(p.accountId);
      if (!waiting) continue;
      for (const [h, s] of waiting) {
        if (!this.isBacked(s)) continue;
        waiting.delete(h);
        this.onBacked(s);
        queue.push(h);
      }
      if (waiting.size === 0) this.#unbacked.delete(p.accountId);
    }
  }
}
