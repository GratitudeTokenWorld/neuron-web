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
  /** Sub-accounts, stratum 1 as in pending-credits.ts: the sub's main, and where that main cut it. */
  subParentOf?(accountId: string): string | undefined;
  cutOff?(accountId: string): { index: number; hash: string } | undefined;
}

/**
 * One stay of a token on one chain: every acquisition since the last
 * departure, then the send or burn that ended it. A chain that receives a
 * token twice before sending it on has one stay, shown if either receive is.
 */
interface Stay {
  shown: boolean;
  /** Indices of the first and the latest shown acquisition. */
  shownFrom: number;
  shownAt: number;
  /** The mint is its only shown acquisition. */
  mintOnly: boolean;
  departure?: Block;
}

interface PendingReceive { hash: string; accountId: string; index: number; tokenId: string; sourceHash: string; stay: Stay;
  /** The revoked device this receive collects the token from (its source is that device's `sub-revoke`). */
  sweepOf?: string;
}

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
 * A revoked device (D25): its sends and burns past the cut have no effect, and
 * its main collects each token it held there with an `nft-receive` whose source
 * is the `sub-revoke` — shown once the device's chain through the cut is held
 * and its custody at the cut is shown. A cut that arrives after what it undoes
 * needs `rebuild`.
 *
 * Every rule is monotone for a fixed set of cuts, so the shown set is the least fixpoint of the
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
  readonly #proven = new Map<string, Block>();
  /** revoked device → its main's receives waiting to collect from it. */
  readonly #sweeps = new Map<string, Set<string>>();
  /** While filing a batch nothing is judged: a stay whose departure is not filed yet would release (SCREENING §32). */
  #filing = false;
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

  /** Does the account hold the token with its custody shown? A revoked device holds what it held at its cut, until collected. */
  holds(accountId: string, tokenId: string): boolean {
    return !this.burned.has(tokenId) && !!this.#holding(accountId, tokenId);
  }

  /** The tokens a revoked device held at its cut and its main has not collected. */
  leftAtCut(device: string): string[] {
    const cut = this.ctx.cutOff?.(device);
    return cut ? [...this.#stays.keys()].filter(t => this.#shownAtCut(device, t, cut.index)) : [];
  }

  /** File everything `fn` applies, then judge it. */
  batch(fn: () => void): void {
    this.#filing = true;
    try { fn(); } finally { this.#filing = false; }
    this.#settle([...this.#pending.keys()]);
  }

  /** From scratch over every held chain: a device was cut below something it had already done here. */
  rebuild(held: readonly Block[]): void {
    const proven = [...this.#proven.values()], info = [...this.info];
    const rederived = new Set(held.filter(b => b.type === 'nft-burn').map(b => b.tokenId!));
    const burned = [...this.burned].filter(t => !rederived.has(t));   // burned on a chain since purged: permanent
    this.clear();
    for (const [t, i] of info) this.info.set(t, i);
    for (const t of burned) this.burned.add(t);
    this.batch(() => {
      for (const b of held) {
        if (b.type === 'nft-mint') this.applyMint(b);
        else if (b.type === 'nft-receive') this.applyReceive(b);
        else if (b.type === 'nft-send' || b.type === 'nft-burn') this.applyDeparture(b);
      }
      for (const s of proven) this.noteProven(s);
    });
  }

  /** Was a transfer of this account taken on a proof, before its chain was here? */
  hasProvenFrom(accountId: string): boolean {
    return [...this.#proven.values()].some(s => s.accountId === accountId);
  }

  /** Any block joined a held chain: a collection waiting on it as the cut may now be shown. */
  noteHeld(b: Block): void {
    const waiting = this.#sweeps.get(b.accountId);
    if (waiting && this.ctx.cutOff?.(b.accountId)?.hash === b.hash) this.#settle([...waiting]);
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
    this.#settle(this.#shown(stay, b.accountId, b.index, b.tokenId!));
  }

  applyReceive(b: Block): void {
    const stay = this.#acquire(b);
    // The main's own earlier block, so it is here if it exists; one revoke covers many tokens, each collected once.
    const src = this.ctx.getBlock(b.sourceHash!);
    const sweepOf = src?.type === 'sub-revoke' && src.accountId === b.accountId ? src.recipient : undefined;
    const claimKey = sweepOf ? sweepKey(b.sourceHash!, b.tokenId!) : b.sourceHash!;
    let by = this.#claims.get(claimKey);
    if (!by) this.#claims.set(claimKey, by = new Map());
    if (!by.has(b.accountId)) by.set(b.accountId, b.hash);
    // Only its recipient's receive takes a transfer off offer.
    if (this.unclaimed.get(b.sourceHash!)?.toPub === b.accountId) this.unclaimed.delete(b.sourceHash!);
    const p: PendingReceive = { hash: b.hash, accountId: b.accountId, index: b.index, tokenId: b.tokenId!, sourceHash: b.sourceHash!, stay, ...(sweepOf ? { sweepOf } : {}) };
    this.#pending.set(p.hash, p);
    addTo(this.#bySource, p.sourceHash, p.hash);
    addTo(this.#byAccount, p.accountId, p.hash);
    if (sweepOf) addTo(this.#sweeps, sweepOf, p.hash);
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
    this.#proven.set(send.hash, send);
    if (this.#pastCut(send)) return;
    this.#giveUp(send.tokenId!, send.accountId, send.index);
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
      this.#bySource, this.#byAccount, this.#backed, this.#proven, this.#gaveUp, this.#sweeps]) m.clear();
  }

  #open(accountId: string, tokenId: string): Stay | undefined {
    const stays = this.#stays.get(tokenId)?.get(accountId);
    return stays?.[stays.length - 1];
  }

  #pastCut(b: Block): boolean {
    const cut = this.ctx.cutOff?.(b.accountId);
    return !!cut && b.index > cut.index;
  }

  /** The shown stay the token is in on this chain now: not ended by a departure that counts, nor by a proven one or a collection. */
  #holding(accountId: string, tokenId: string): Stay | undefined {
    const stays = this.#stays.get(tokenId)?.get(accountId);
    const gone = this.#gaveUp.get(tokenId)?.get(accountId) ?? -1;
    return stays?.find(s => s.shown && s.shownAt > gone && (!s.departure || this.#pastCut(s.departure)));
  }

  #shownAtCut(device: string, tokenId: string, cutIndex: number): boolean {
    const s = this.burned.has(tokenId) ? undefined : this.#holding(device, tokenId);
    return !!s && s.shownFrom <= cutIndex;
  }

  /** May the main's receive `p` of its own `sub-revoke` collect the token? As a payment's sweep (pending-credits.ts → #sweepShown). */
  #sweepShown(revoke: Block, p: PendingReceive): boolean {
    const device = revoke.recipient!, cut = this.ctx.cutOff?.(device);
    const cutBlock = cut && this.ctx.getBlock(cut.hash);
    if (!cut || !cutBlock || !this.ctx.isHeld(revoke) || !this.ctx.isHeld(cutBlock) || this.ctx.isFrozen(device)) return false;
    if (this.ctx.subParentOf?.(device) !== p.accountId || cut.hash !== revoke.sourceHash) return false;
    return this.claimOf(sweepKey(revoke.hash, p.tokenId), p.accountId) === p.hash && this.#shownAtCut(device, p.tokenId, cut.index);
  }

  /** The stay an acquisition belongs to: the open one, or a new one. */
  #acquire(b: Block): Stay {
    let by = this.#stays.get(b.tokenId!);
    if (!by) this.#stays.set(b.tokenId!, by = new Map());
    let stays = by.get(b.accountId);
    if (!stays) by.set(b.accountId, stays = []);
    let stay = stays[stays.length - 1];
    if (!stay || stay.departure) stays.push(stay = { shown: false, shownFrom: Infinity, shownAt: -1, mintOnly: false });
    return stay;
  }

  #releasable(p: PendingReceive): boolean {
    if (this.ctx.isBaked(p.accountId, p.index)) return true;
    const src = this.ctx.getBlock(p.sourceHash);
    if (src && p.sweepOf) return this.#sweepShown(src, p);
    if (!src || src.type !== 'nft-send' || src.recipient !== p.accountId || src.tokenId !== p.tokenId) return false;
    if (this.#pastCut(src) || this.ctx.isFrozen(src.accountId) || this.claimOf(src.hash, p.accountId) !== p.hash) return false;
    return this.#proven.has(src.hash) || (this.ctx.isHeld(src) && this.#backed.has(src.hash));
  }

  #unlist(p: PendingReceive): void {
    this.#pending.delete(p.hash);
    dropFrom(this.#bySource, p.sourceHash, p.hash);
    dropFrom(this.#byAccount, p.accountId, p.hash);
    if (p.sweepOf) dropFrom(this.#sweeps, p.sweepOf, p.hash);
  }

  /** Release every listed receive that is now shown, and what that unlocks (worklist, no recursion). */
  #settle(receives: Iterable<string>): void {
    if (this.#filing) return;
    const queue = [...receives];
    while (queue.length) {
      const p = this.#pending.get(queue.pop()!);
      if (!p || !this.#releasable(p)) continue;
      this.#unlist(p);
      p.stay.mintOnly = false;
      if (p.sweepOf) this.#giveUp(p.tokenId, p.sweepOf, this.ctx.getBlock(p.sourceHash)?.cutIndex ?? -1);
      queue.push(...this.#shown(p.stay, p.accountId, p.index, p.tokenId));
      this.onReceived(p.tokenId, p.accountId);
    }
  }

  #giveUp(tokenId: string, accountId: string, index: number): void {
    let by = this.#gaveUp.get(tokenId);
    if (!by) this.#gaveUp.set(tokenId, by = new Map());
    by.set(accountId, Math.max(by.get(accountId) ?? -1, index));
  }

  /** A stay gained a shown acquisition; returns the receives waiting on its departure, or on this device's custody. */
  #shown(stay: Stay, accountId: string, index: number, tokenId: string): string[] {
    const first = !stay.shown;
    stay.shown = true;
    stay.shownAt = Math.max(stay.shownAt, index);
    stay.shownFrom = Math.min(stay.shownFrom, index);
    const next = first && stay.departure ? this.#depart(stay.departure) : [];
    next.push(...this.#sweeps.get(accountId) ?? []);
    this.#deriveOwner(tokenId);
    return next;
  }

  /** A departure from a shown stay takes effect; returns the receives waiting on it. */
  #depart(b: Block): string[] {
    if (this.#pastCut(b)) return [];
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
    if (holders.length > 1) holders = holders.filter(id => !this.#holding(id, tokenId)!.mintOnly);
    if (holders.length === 1) this.owner.set(tokenId, holders[0]!);
    else this.owner.delete(tokenId);
  }
}

/** One `sub-revoke` is the source of a receive per token. */
const sweepKey = (revokeHash: string, tokenId: string) => `${revokeHash}:${tokenId}`;

function addTo(m: Map<string, Set<string>>, key: string, v: string): void {
  const s = m.get(key);
  if (s) s.add(v); else m.set(key, new Set([v]));
}

function dropFrom(m: Map<string, Set<string>>, key: string, v: string): void {
  const s = m.get(key);
  if (s?.delete(v) && s.size === 0) m.delete(key);
}
