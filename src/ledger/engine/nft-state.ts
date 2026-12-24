import type { Block } from '../../engine/core/block.js';
export { nftTokenId } from '../../engine/core/nft.js';

export interface NftInfo { minter: string; contentRef: string; meta: Record<string, string> }
export interface NftTransfer { tokenId: string; fromPub: string; toPub: string }
export interface OwnedNft extends NftInfo { tokenId: string }
/** A transfer its account wrote a receive of, whose source is not shown here yet: not owned, not movable. */
export interface PendingNft { tokenId: string; receiveHash: string; sourceHash: string }

export interface NftContext {
  getBlock(hash: string): Block | undefined;
  /** `block` sits at its index in a chain this node holds. */
  isHeld(block: Block): boolean;
  isFrozen(accountId: string): boolean;
  /** D27: a cosigned checkpoint of that chain made its receive at `index` final. */
  isBaked(accountId: string, index: number): boolean;
}

/**
 * One stay of a token on one chain: every acquisition since the last
 * departure, then the send or burn that ended it. A chain that receives a
 * token twice before sending it on has one stay, shown if either receive is.
 */
interface Stay {
  shown: boolean;
  /** Index of the latest shown acquisition. */
  shownAt: number;
  /** The mint is its only shown acquisition. */
  mintOnly: boolean;
  departure?: Block;
}

interface PendingReceive { hash: string; accountId: string; index: number; tokenId: string; sourceHash: string; stay: Stay }

/**
 * Native NFT custody, credited exactly as payments are (D24, DECISIONS
 * 2026-12-24; ARCHITECTURE §4.3): an `nft-receive` always joins its chain, but
 * gives custody only once its `nft-send` is shown —
 *  - proven by a G2 packet (or restored from one), or
 *  - held in a chain this node holds AND backed: the sender's stay it ends
 *    began with a mint or a receive that is itself shown, or
 *  - covered by a cosigned checkpoint of the receive's own chain (D27).
 * A send or burn resting on a pending receive joins its chain too and has no
 * effect: not offered, not burned. Claims are per chain and only a chain's
 * FIRST receive of a send counts, so a stranger's receive denies nobody.
 *
 * Every rule is monotone, so the shown set is the least fixpoint of the
 * evidence held, in any arrival order; the owner is read off it, never kept as
 * last-write-wins. Entries leave with their chain (`forgetAccount`) and `clear`.
 */
export class NftState {
  readonly owner = new Map<string, string>();
  /** Immutable mint records. */
  readonly info = new Map<string, NftInfo>();
  /** Backed or proven sends their recipient has not claimed. */
  readonly unclaimed = new Map<string, NftTransfer>();
  /** Tokens whose burn is backed. */
  readonly burned = new Set<string>();
  /** tokenId → accountId → its stays, oldest first. */
  readonly #stays = new Map<string, Map<string, Stay[]>>();
  /** source send → claimant chain → that chain's first receive of it. */
  readonly #claims = new Map<string, Map<string, string>>();
  readonly #pending = new Map<string, PendingReceive>();
  readonly #bySource = new Map<string, Set<string>>();
  readonly #byAccount = new Map<string, Set<string>>();
  /** Held sends whose stay is shown. */
  readonly #backed = new Set<string>();
  /** Sends proven without their chain. Bounded by this node's own claims. */
  readonly #proven = new Set<string>();
  /** tokenId → accountId → index of its latest PROVEN departure: a held chain that ends before it no longer holds the token. */
  readonly #gaveUp = new Map<string, Map<string, number>>();

  constructor(
    private readonly ctx: NftContext,
    /** A receive's custody became shown. */
    private readonly onReceived: (tokenId: string, accountId: string) => void = () => {},
    private readonly onBurned: (tokenId: string) => void = () => {},
  ) {}

  /** Does this chain's own latest block about the token acquire it (shown or not)? All the block rules ask (block-rules.ts). */
  lastAcquired(accountId: string, tokenId: string): boolean {
    const s = this.#open(accountId, tokenId);
    return !!s && !s.departure;
  }

  /** Does the account hold the token with its custody shown — may it send or burn it to any effect? */
  holds(accountId: string, tokenId: string): boolean {
    if (this.burned.has(tokenId)) return false;
    const s = this.#open(accountId, tokenId);
    return !!s && !s.departure && s.shown && s.shownAt > (this.#gaveUp.get(tokenId)?.get(accountId) ?? -1);
  }

  isPending(receiveHash: string): boolean { return this.#pending.has(receiveHash); }

  /** Chain indices ≤ `through` of the account's unshown receives — what its checkpoint lists (D27). */
  pendingIndices(accountId: string, through: number): number[] {
    return [...this.#byAccount.get(accountId) ?? []].map(h => this.#pending.get(h)!.index).filter(i => i <= through);
  }

  /** The recipient's own first receive of this transfer, if one is held. */
  claimOf(sendHash: string, recipient: string): string | undefined {
    return this.#claims.get(sendHash)?.get(recipient);
  }

  /** Every chain's first receive of this transfer. */
  claimants(sendHash: string): string[] { return [...this.#claims.get(sendHash)?.values() ?? []]; }

  /** Install a mint record without assigning ownership (proof claim / restore). */
  setInfoIfAbsent(tokenId: string, info: NftInfo): void {
    if (!this.info.has(tokenId)) this.info.set(tokenId, info);
  }

  applyMint(b: Block): void {
    this.info.set(b.tokenId!, { minter: b.accountId, contentRef: b.contentRef!, meta: b.nftMeta ?? {} });
    const stay = this.#acquire(b);
    stay.mintOnly = !stay.shown;
    this.#settle(this.#shown(stay, b.index, b.tokenId!));
  }

  applyReceive(b: Block): void {
    const stay = this.#acquire(b);
    let by = this.#claims.get(b.sourceHash!);
    if (!by) this.#claims.set(b.sourceHash!, by = new Map());
    if (!by.has(b.accountId)) by.set(b.accountId, b.hash);
    // Only its recipient's receive takes a transfer off offer.
    if (this.unclaimed.get(b.sourceHash!)?.toPub === b.accountId) this.unclaimed.delete(b.sourceHash!);
    const p: PendingReceive = { hash: b.hash, accountId: b.accountId, index: b.index, tokenId: b.tokenId!, sourceHash: b.sourceHash!, stay };
    this.#pending.set(p.hash, p);
    addTo(this.#bySource, p.sourceHash, p.hash);
    addTo(this.#byAccount, p.accountId, p.hash);
    this.#settle([p.hash]);
  }

  /** A send or burn on a held chain: ends the stay; effective now, or once the stay is shown. */
  applyDeparture(b: Block): void {
    const stay = this.#open(b.accountId, b.tokenId!);
    if (!stay || stay.departure) return;   // the block rule refused it already
    stay.departure = b;
    if (stay.shown) this.#settle(this.#depart(b));
    this.#deriveOwner(b.tokenId!);
  }

  /** A transfer proven by a G2 packet (its sender's custody with it), or restored from one. */
  noteProven(send: Block): void {
    this.#proven.add(send.hash);
    let by = this.#gaveUp.get(send.tokenId!);
    if (!by) this.#gaveUp.set(send.tokenId!, by = new Map());
    by.set(send.accountId, Math.max(by.get(send.accountId) ?? -1, send.index));
    this.#offer(send);
    this.#settle([...this.#bySource.get(send.hash) ?? []]);
    this.#deriveOwner(send.tokenId!);
  }

  /** A checkpoint of this chain made some of its receives final (D27). */
  recheckAccount(accountId: string): void {
    this.#settle([...this.#byAccount.get(accountId) ?? []]);
  }

  /** Tokens `pub` holds with their custody shown (content + metadata). */
  ownedBy(pub: string): OwnedNft[] {
    const out: OwnedNft[] = [];
    for (const tokenId of this.#stays.keys()) {
      const info = this.info.get(tokenId);
      if (info && this.holds(pub, tokenId)) out.push({ tokenId, contentRef: info.contentRef, meta: info.meta, minter: info.minter });
    }
    return out;
  }

  /** Tokens `pub` received and still has, whose transfer is not shown here yet. */
  pendingFor(pub: string): PendingNft[] {
    const out: PendingNft[] = [];
    for (const h of this.#byAccount.get(pub) ?? []) {
      const p = this.#pending.get(h)!;
      if (!p.stay.shown && !p.stay.departure && !this.burned.has(p.tokenId)) out.push({ tokenId: p.tokenId, receiveHash: h, sourceHash: p.sourceHash });
    }
    return out;
  }

  /** Incoming NFT transfers addressed to `pub` that haven't been claimed yet. */
  unclaimedFor(pub: string): { nftSendHash: string; tokenId: string; fromPub: string }[] {
    const out: { nftSendHash: string; tokenId: string; fromPub: string }[] = [];
    for (const [hash, t] of this.unclaimed) if (t.toPub === pub) out.push({ nftSendHash: hash, tokenId: t.tokenId, fromPub: t.fromPub });
    return out;
  }

  /** Void every unclaimed transfer from a frozen account. */
  voidFrom(accountId: string): void {
    for (const [hash, t] of this.unclaimed) if (t.fromPub === accountId) this.unclaimed.delete(hash);
  }

  /** Drop what one chain contributed (purge). Its mint records and effective burns stay: both are permanent facts. */
  forgetAccount(accountId: string): void {
    for (const h of [...this.#byAccount.get(accountId) ?? []]) this.#unlist(this.#pending.get(h)!);
    for (const [src, by] of this.#claims) if (by.delete(accountId) && by.size === 0) this.#claims.delete(src);
    for (const [tokenId, by] of this.#stays) {
      const stays = by.get(accountId);
      if (!stays) continue;
      for (const s of stays) if (s.departure) {
        this.#backed.delete(s.departure.hash);
        if (!this.#proven.has(s.departure.hash)) this.unclaimed.delete(s.departure.hash);
      }
      by.delete(accountId);
      if (by.size === 0) this.#stays.delete(tokenId);
      this.#deriveOwner(tokenId);
    }
  }

  clear(): void {
    for (const m of [this.owner, this.info, this.unclaimed, this.burned, this.#stays, this.#claims, this.#pending,
      this.#bySource, this.#byAccount, this.#backed, this.#proven, this.#gaveUp]) m.clear();
  }

  #open(accountId: string, tokenId: string): Stay | undefined {
    const stays = this.#stays.get(tokenId)?.get(accountId);
    return stays?.[stays.length - 1];
  }

  /** The stay an acquisition belongs to: the open one, or a new one. */
  #acquire(b: Block): Stay {
    let by = this.#stays.get(b.tokenId!);
    if (!by) this.#stays.set(b.tokenId!, by = new Map());
    let stays = by.get(b.accountId);
    if (!stays) by.set(b.accountId, stays = []);
    let stay = stays[stays.length - 1];
    if (!stay || stay.departure) stays.push(stay = { shown: false, shownAt: -1, mintOnly: false });
    return stay;
  }

  #releasable(p: PendingReceive): boolean {
    if (this.ctx.isBaked(p.accountId, p.index)) return true;
    const src = this.ctx.getBlock(p.sourceHash);
    if (!src || src.type !== 'nft-send' || src.recipient !== p.accountId || src.tokenId !== p.tokenId) return false;
    if (this.ctx.isFrozen(src.accountId) || this.claimOf(src.hash, p.accountId) !== p.hash) return false;
    return this.#proven.has(src.hash) || (this.ctx.isHeld(src) && this.#backed.has(src.hash));
  }

  #unlist(p: PendingReceive): void {
    this.#pending.delete(p.hash);
    dropFrom(this.#bySource, p.sourceHash, p.hash);
    dropFrom(this.#byAccount, p.accountId, p.hash);
  }

  /** Release every listed receive that is now shown, and what that unlocks (worklist, no recursion). */
  #settle(receives: Iterable<string>): void {
    const queue = [...receives];
    while (queue.length) {
      const p = this.#pending.get(queue.pop()!);
      if (!p || !this.#releasable(p)) continue;
      this.#unlist(p);
      p.stay.mintOnly = false;
      queue.push(...this.#shown(p.stay, p.index, p.tokenId));
      this.onReceived(p.tokenId, p.accountId);
    }
  }

  /** A stay gained a shown acquisition; returns the receives waiting on its departure. */
  #shown(stay: Stay, index: number, tokenId: string): string[] {
    const first = !stay.shown;
    stay.shown = true;
    stay.shownAt = Math.max(stay.shownAt, index);
    const next = first && stay.departure ? this.#depart(stay.departure) : [];
    this.#deriveOwner(tokenId);
    return next;
  }

  /** A departure from a shown stay takes effect; returns the receives waiting on it. */
  #depart(b: Block): string[] {
    if (b.type === 'nft-burn') {
      this.burned.add(b.tokenId!);
      for (const [hash, t] of this.unclaimed) if (t.tokenId === b.tokenId) this.unclaimed.delete(hash);
      this.onBurned(b.tokenId!);
      return [];
    }
    this.#backed.add(b.hash);
    this.#offer(b);
    return [...this.#bySource.get(b.hash) ?? []];
  }

  #offer(send: Block): void {
    if (this.claimOf(send.hash, send.recipient!) || this.ctx.isFrozen(send.accountId) || this.burned.has(send.tokenId!)) return;
    this.unclaimed.set(send.hash, { tokenId: send.tokenId!, fromPub: send.accountId, toPub: send.recipient! });
  }

  /**
   * One chain at most truly holds a token, but a held chain may end before the
   * departure that a baked receive elsewhere rests on. A minter that never got
   * it back yields to a shown receive; any other tie names nobody, whatever
   * the arrival order — "unknown" rather than a wrong owner.
   */
  #deriveOwner(tokenId: string): void {
    let holders = [...this.#stays.get(tokenId)?.keys() ?? []].filter(id => this.holds(id, tokenId));
    if (holders.length > 1) holders = holders.filter(id => !this.#open(id, tokenId)!.mintOnly);
    if (holders.length === 1) this.owner.set(tokenId, holders[0]!);
    else this.owner.delete(tokenId);
  }
}

function addTo(m: Map<string, Set<string>>, key: string, v: string): void {
  const s = m.get(key);
  if (s) s.add(v); else m.set(key, new Set([v]));
}

function dropFrom(m: Map<string, Set<string>>, key: string, v: string): void {
  const s = m.get(key);
  if (s?.delete(v) && s.size === 0) m.delete(key);
}
