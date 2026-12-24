import type { Block } from '../../engine/core/block.js';

/**
 * D16 (ARCHITECTURE §13 S30): a receive credits only once its source is shown.
 * The receive block always joins its chain — refusing it would truncate a
 * recipient replayed before its sender (CLAUDE.md, replay order) — but its
 * amount stays PENDING, outside the spendable balance, until the source send is
 *  - proven by a G2 packet (or restored from one), or
 *  - held in a chain this node holds AND backed: its sender's balance after it
 *    still covers every credit of that chain, up to it, that is itself pending, or
 *  - covered by a cosigned checkpoint of the receive's own chain that does not
 *    list it as pending (D27): then for good, whatever happens to its source.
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
   * to it after a release needs `rebuild` (EngineLedger.recomputeCredits).
   */
  isVoided?(sendHash: string): boolean;
  /**
   * Sub-accounts, stratum 1 like D21: the main whose delegation a held
   * sub-account genesis carries, and the index its main's held `sub-revoke`
   * cut it at (that main must be the parent). Blocks past the cut back nothing.
   */
  subParentOf?(accountId: string): string | undefined;
  cutOff?(accountId: string): { index: number; hash: string } | undefined;
  /**
   * S42: this receive reached the holder when its source was already past the
   * recall horizon, so a recall may exist that the holder has not seen. Fixed
   * per receive (the holder's first sight is persisted), so the gate is the
   * same in every replay order. It then releases only once `claimShown`.
   */
  needsClaimEvidence?(receiveHash: string, send: Block): boolean;
  /** k referees answered `claim` for this send (noted as evidence, like a G2 proof — never fetched here). */
  claimShown?(sendHash: string): boolean;
  /**
   * S33 as a credit rule: the FIRST receive of this send on `recipient`'s
   * chain (lowest index — chains apply in order). A later one joins the chain
   * and never releases; refusing it would fork a holder that pruned the first.
   */
  firstClaim?(sendHash: string, recipient: string): string | undefined;
  /**
   * The send is too old, or dated after the receive, for this receive
   * (engine/core/stale-source.ts): fixed by the receive's own chain and the
   * send's timestamp, so stratum 1 — it never releases.
   */
  datedOut?(recipient: string, index: number, send: Block): boolean;
  /** D27: `accountId`'s latest held checkpoint covers index and does not list it — final, asked before anything about its source. */
  isBaked?(accountId: string, index: number): boolean;
}

/** #bySource key prefix for a sub-account sweep waiting on its cut block. */
const SWEEP = 'sweep:';

interface Pending { hash: string; accountId: string; index: number; sourceHash: string; amount: bigint; sweep: boolean }

export class PendingCredits {
  /** receive hash → its unreleased credit. */
  readonly #pending = new Map<string, Pending>();
  /**
   * source send hash → the receives waiting on it: its recipient's (one, S33)
   * and any a stranger's chain carries, which never release. Entries leave with
   * their receive (`#remove`).
   */
  readonly #bySource = new Map<string, Set<string>>();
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

  /** The chain indices of those receives (sweeps included) — what a checkpoint lists (D27). */
  pendingIndices(accountId: string, index: number): number[] {
    return [...this.#byAccount.get(accountId) ?? []].map(h => this.#pending.get(h)!.index).filter(i => i <= index);
  }

  /** Is this receive's credit still pending? */
  isPending(receiveHash: string): boolean {
    return this.#pending.has(receiveHash);
  }

  /** Does `send`'s chain cover it without pending credit? */
  isBacked(send: Block): boolean {
    if (this.ctx.isFrozen(send.accountId)) return false;
    const cut = this.ctx.cutOff?.(send.accountId);
    if (cut && send.index > cut.index) return false;   // a revoked device's later writes back nothing
    return send.balance - this.#sumPending(send.accountId, send.index) >= 0n;
  }

  /** A receive joined a held chain (linkage and S33 already checked). */
  noteReceive(r: Block): void {
    const p = this.#pendingOfBlock(r);
    if (!p) return;
    if (this.#releasable(p)) {
      if (!p.sweep) this.#proven.delete(p.sourceHash);   // consumed (a sweep consumes no proof)
      return;
    }
    this.#file(p);
  }

  /**
   * From scratch over every held chain, with `proven` sends. All of it is filed
   * before anything is judged: chain by chain, a recipient would be judged while
   * its sender's own pending credit is still missing, and released (S50).
   */
  rebuild(held: Iterable<Block>, proven: Iterable<Block>): void {
    this.clear();
    for (const s of proven) this.#proven.set(s.hash, s);
    const sends: Block[] = [];
    for (const b of held) {
      if (b.type === 'send' && b.recipient && b.amount !== undefined) { sends.push(b); continue; }
      const p = b.type === 'receive' || b.type === 'sub-revoke' ? this.#pendingOfBlock(b) : undefined;
      if (p) this.#file(p);
    }
    for (const s of sends) this.noteSend(s);
    this.#settle([...this.#pending.keys()]);
  }

  #pendingOfBlock(r: Block): Pending | undefined {
    if (!r.sourceHash || r.amount === undefined) return undefined;
    return { hash: r.hash, accountId: r.accountId, index: r.index, sourceHash: r.sourceHash, amount: r.amount, sweep: r.type === 'sub-revoke' };
  }

  #file(r: Pending): void {
    this.#pending.set(r.hash, r);
    // A sweep waits on its cut block under its own key: the cut may be a send whose receive waits too.
    const key = r.sweep ? SWEEP + r.sourceHash : r.sourceHash;
    let waiting = this.#bySource.get(key);
    if (!waiting) this.#bySource.set(key, waiting = new Set());
    waiting.add(r.hash);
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

  /** New evidence about `sendHash` (S42: its claim was shown): release what waits on it. */
  recheck(sendHash: string): void {
    this.#resolve([sendHash]);
  }

  /** A checkpoint of this chain made receives of it final (D27). */
  recheckAccount(accountId: string): void {
    this.#settle([...this.#byAccount.get(accountId) ?? []]);
  }

  /** Pending receives (not sweeps) with the send each waits on — what a holder may still need evidence for. */
  *pendingReceives(): IterableIterator<{ hash: string; accountId: string; sourceHash: string }> {
    for (const p of this.#pending.values()) if (!p.sweep) yield { hash: p.hash, accountId: p.accountId, sourceHash: p.sourceHash };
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

  #releasable(p: Pending): boolean {
    if (this.ctx.isBaked?.(p.accountId, p.index)) return true;
    const src = this.ctx.getBlock(p.sourceHash);
    if (p.sweep) return !!src && this.#sweepShown(src, p.accountId, p.amount);
    if (!src || src.type !== 'send' || src.recipient !== p.accountId || src.amount !== p.amount) return false;
    if (this.ctx.isFrozen(src.accountId) || this.ctx.isVoided?.(src.hash)) return false;
    // Stratum 1, facts of the receive's own chain: a repeat of an earlier receive, or a source dated out.
    const first = this.ctx.firstClaim?.(src.hash, p.accountId);
    if (first !== undefined && first !== p.hash) return false;
    if (this.ctx.datedOut?.(p.accountId, p.index, src)) return false;
    // S42: an old send may have been recalled where this holder cannot see it yet.
    if (this.ctx.needsClaimEvidence?.(p.hash, src) && !this.ctx.claimShown?.(src.hash)) return false;
    if (this.#proven.has(src.hash)) return true;
    return this.ctx.isHeld(src) && this.isBacked(src);
  }

  /**
   * A main's `sub-revoke` sweeps its sub's balance at the cut: shown once the
   * sub's chain through the cut is held, is the main's delegated sub, was cut
   * at exactly that block, and holds that balance with no credit still pending.
   */
  #sweepShown(cutBlock: Block, main: string, amount: bigint): boolean {
    if (!this.ctx.isHeld(cutBlock) || this.ctx.isFrozen(cutBlock.accountId)) return false;
    if (this.ctx.subParentOf?.(cutBlock.accountId) !== main) return false;
    if (this.ctx.cutOff?.(cutBlock.accountId)?.hash !== cutBlock.hash) return false;
    return cutBlock.balance === amount && this.#sumPending(cutBlock.accountId, cutBlock.index) === 0n;
  }

  /** Any block joined a held chain: a sweep waiting on it as its cut may now be shown. */
  noteHeld(b: Block): void {
    if (this.#bySource.has(SWEEP + b.hash)) this.#resolve([SWEEP + b.hash]);
  }

  #remove(receiveHash: string): void {
    const p = this.#pending.get(receiveHash);
    if (!p) return;
    this.#pending.delete(receiveHash);
    const key = p.sweep ? SWEEP + p.sourceHash : p.sourceHash;
    const waiting = this.#bySource.get(key);
    if (waiting?.delete(receiveHash) && waiting.size === 0) this.#bySource.delete(key);
    const set = this.#byAccount.get(p.accountId);
    set?.delete(receiveHash);
    if (set && set.size === 0) this.#byAccount.delete(p.accountId);
  }

  /** Release what the given sources now show, and everything that unlocks. */
  #resolve(sources: string[]): void {
    this.#settle(sources.flatMap(s => [...this.#bySource.get(s) ?? []]));
  }

  /** Release every listed receive that is now releasable, and what that unlocks (worklist, no recursion). */
  #settle(receives: string[]): void {
    const queue = [...receives];
    const waitingOn = (source: string) => { for (const h of this.#bySource.get(source) ?? []) queue.push(h); };
    while (queue.length) {
      const p = this.#pending.get(queue.pop()!);
      if (!p || !this.#releasable(p)) continue;
      this.#remove(p.hash);
      if (!p.sweep) this.#proven.delete(p.sourceHash);
      // A sweep of this chain's cut waits on this chain's pending credit.
      const cut = this.ctx.cutOff?.(p.accountId);
      if (cut) waitingOn(SWEEP + cut.hash);
      // The released credit may back sends of the same chain that spent it.
      const waiting = this.#unbacked.get(p.accountId);
      if (!waiting) continue;
      for (const [h, s] of waiting) {
        if (!this.isBacked(s)) continue;
        waiting.delete(h);
        this.onBacked(s);
        waitingOn(h);
      }
      if (waiting.size === 0) this.#unbacked.delete(p.accountId);
    }
  }
}
