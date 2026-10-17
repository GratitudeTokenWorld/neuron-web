import type { Block } from '../../engine/core/block.js';
import { hashHex, utf8ToBytes, type Hex } from '../../engine/core/hash.js';

export interface NftInfo { minter: string; contentRef: string; meta: Record<string, string> }
export interface NftTransfer { tokenId: string; fromPub: string; toPub: string }
export interface CustodyEntry { index: number; holds: boolean }

/** Deterministic, collision-free token id: unique per (minter, chain index, content). */
export function nftTokenId(minter: string, index: number, contentRef: string): Hex {
  return hashHex(utf8ToBytes(`nft:${minter}:${index}:${contentRef}`));
}

/**
 * Derive a token's owner from per-account custody. `undefined` means "no
 * owner" (delete). Two holders is only reachable MID-replay — a chain whose
 * later send has not been applied yet. Keep the incumbent if it is still among
 * them so the view doesn't flicker; the extra holder resolves as its own chain finishes.
 */
export function deriveNftOwner(
  perAccount: ReadonlyMap<string, CustodyEntry>, current: string | undefined,
): string | undefined {
  const holders = [...perAccount.entries()].filter(([, v]) => v.holds).map(([id]) => id);
  if (holders.length === 1) return holders[0]!;
  if (holders.length === 0) return undefined;
  if (!current || !holders.includes(current)) return holders[holders.length - 1]!;
  return current;
}

/**
 * Native NFT state, transferred like payments. `owner`: tokenId → owner
 * (derived from `custody`); `info`: immutable minter + CID + metadata;
 * `unclaimed` mirrors the ledger's `unclaimedSends`. No events: the ledger
 * emits after calling in, so local create and foreign addBlock agree.
 */
export class NftState {
  readonly owner = new Map<string, string>();
  /**
   * Per-token custody: tokenId → accountId → index of the LATEST own-chain block
   * touching the token, and whether it left the account holding it. Ownership is
   * derived from this, never last-write-wins: replay order is not causal, and a
   * round trip let an older receive steal the token back (ARCHITECTURE.md §4.3).
   */
  readonly custody = new Map<string, Map<string, CustodyEntry>>();
  readonly info = new Map<string, NftInfo>();
  readonly unclaimed = new Map<string, NftTransfer>();
  readonly claimed = new Set<string>();
  readonly burned = new Set<string>();

  /**
   * Record this account's latest own-chain position for a token and re-derive
   * the owner. Ignores anything at or below an index already seen for the same
   * account, so a re-delivered or out-of-order block can never rewind custody.
   */
  recordCustody(tokenId: string, accountId: string, index: number, holds: boolean): void {
    let perAccount = this.custody.get(tokenId);
    if (!perAccount) this.custody.set(tokenId, (perAccount = new Map()));
    const prev = perAccount.get(accountId);
    if (prev && prev.index >= index) return;
    perAccount.set(accountId, { index, holds });
    this.recomputeOwner(tokenId);
  }

  private recomputeOwner(tokenId: string): void {
    if (this.burned.has(tokenId)) { this.owner.delete(tokenId); return; }
    const perAccount = this.custody.get(tokenId);
    if (!perAccount) return;
    const next = deriveNftOwner(perAccount, this.owner.get(tokenId));
    if (next === undefined) this.owner.delete(tokenId);
    else this.owner.set(tokenId, next);
  }

  /** Install a mint record without assigning ownership (proof claim / restore). */
  setInfoIfAbsent(tokenId: string, info: NftInfo): void {
    if (!this.info.has(tokenId)) this.info.set(tokenId, info);
  }

  // Returns whether the block carried what it needed (the ledger emits only then).
  applyMint(b: Block): boolean {
    if (!b.tokenId || !b.contentRef) return false;
    this.info.set(b.tokenId, { minter: b.accountId, contentRef: b.contentRef, meta: b.nftMeta ?? {} });
    this.recordCustody(b.tokenId, b.accountId, b.index, true);
    return true;
  }
  applySend(b: Block): boolean {
    if (!b.tokenId || !b.recipient) return false;
    this.recordCustody(b.tokenId, b.accountId, b.index, false);
    if (!this.claimed.has(b.hash)) {
      this.unclaimed.set(b.hash, { tokenId: b.tokenId, fromPub: b.accountId, toPub: b.recipient });
    }
    return true;
  }
  applyReceive(b: Block): boolean {
    if (!b.tokenId) return false;
    if (b.sourceHash) { this.claimed.add(b.sourceHash); this.unclaimed.delete(b.sourceHash); }
    this.recordCustody(b.tokenId, b.accountId, b.index, true);
    return true;
  }
  applyBurn(b: Block): boolean {
    if (!b.tokenId) return false;
    this.burned.add(b.tokenId);
    this.recordCustody(b.tokenId, b.accountId, b.index, false);
    this.owner.delete(b.tokenId);
    return true;
  }

  /** All NFTs currently owned by `pub` (with their content + metadata). */
  ownedBy(pub: string): { tokenId: string; contentRef: string; meta: Record<string, string>; minter: string }[] {
    const out: { tokenId: string; contentRef: string; meta: Record<string, string>; minter: string }[] = [];
    for (const [tokenId, owner] of this.owner) {
      if (owner !== pub) continue;
      const info = this.info.get(tokenId);
      if (info) out.push({ tokenId, contentRef: info.contentRef, meta: info.meta, minter: info.minter });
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

  clear(): void {
    this.claimed.clear();
    this.owner.clear();
    this.custody.clear();
    this.info.clear();
    this.unclaimed.clear();
    this.burned.clear();
  }
}
