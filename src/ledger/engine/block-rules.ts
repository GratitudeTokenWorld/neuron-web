import { GENESIS_PREV, type Block } from '../../engine/core/block.js';
import { MINT } from './types.js';
import { nftTokenId } from './nft-state.js';
import { isBlockTimestamp } from '../../engine/core/timestamps.js';

/** What the linked-block rules may consult beyond the account's own head. */
export interface RuleContext {
  /** Any block we hold by hash (a cross-account source may be absent: replay order). */
  getBlock(hash: string): Block | undefined;
  /** Written only by mint/burn — never inferred from ownership. */
  nftExists(tokenId: string): boolean;
  /** A mint record is held (nftExists minus burned-only). */
  nftMinted(tokenId: string): boolean;
  nftOwner(tokenId: string): string | undefined;
  /** A receive has already claimed this nft-send (it replayed first). */
  nftTransferClaimed(sendHash: string): boolean;
  /** A receive has already claimed this send — known even when the send is not held. */
  sendClaimed(sendHash: string): boolean;
  /** ProviderLedger.validate — the provider rules for storage-* blocks. */
  validateStorage(block: Block): string | null | undefined;
}

/** Shape rules for an index-0 block, independent of what we already hold. */
export function checkGenesis(block: Block): string | undefined {
  if (block.type !== 'open' || block.previousHash !== GENESIS_PREV) return 'bad genesis';
  if (!isBlockTimestamp(block.timestamp)) return 'timestamp must be a safe non-negative integer';
  // Balance conservation: an open mints EXACTLY the genesis amount, no more.
  if (block.balance !== MINT) return 'open must mint exactly the genesis amount';
  return undefined;
}

/**
 * Per-type rules for a block that extends `head` (linkage already checked).
 * A self-signed block passes hash/signature/linkage, so only this arithmetic
 * stops it minting (fraud proofs see a single valid chain). Cross-account
 * checks run only when the counterparty block is held — replay order is
 * accountId-then-index, so a recipient's chain may arrive first.
 */
export function checkLinkedBlock(block: Block, head: Block, ctx: RuleContext): string | undefined {
  // T1 (D1): time never runs backwards within one chain. Deterministic — the
  // parent is held — so it can never refuse what an honest author wrote.
  if (!isBlockTimestamp(block.timestamp)) return 'timestamp must be a safe non-negative integer';
  if (block.timestamp < head.timestamp) return 'timestamp before parent';
  if (block.type === 'update' && block.balance !== head.balance) {
    return 'update must preserve balance';
  }
  if (block.type === 'send') {
    if (block.amount === undefined || block.amount <= 0n) return 'send amount must be positive';
    if (block.balance < 0n || block.balance !== head.balance - block.amount) return 'send balance inconsistent';
  }
  if (block.type === 'receive') {
    if (block.amount === undefined || block.amount <= 0n) return 'receive amount must be positive';
    if (block.balance !== head.balance + block.amount) return 'receive balance inconsistent';
    // A send credits once. Checked against the claims, not the held source, so it
    // holds when the recipient replays before the sender.
    if (block.sourceHash && ctx.sendClaimed(block.sourceHash)) return 'source send already received';
    // If we hold the source send, the amount must match it; if not, the
    // self-consistent delta above still bounds the damage.
    const src = block.sourceHash ? ctx.getBlock(block.sourceHash) : undefined;
    if (src && (src.type !== 'send' || src.recipient !== block.accountId || src.amount !== block.amount)) {
      return 'receive does not match source send';
    }
  }
  // NFT blocks never move balance, and each has its own ownership invariant.
  if (block.type === 'nft-mint') {
    if (block.balance !== head.balance) return 'nft-mint must preserve balance';
    if (!block.tokenId || !block.contentRef) return 'nft-mint missing token/content';
    // Uniqueness from mint/burn records, NOT ownership: a receive replayed first
    // sets an owner before the mint, and rejecting the genuine mint truncated
    // the minter's chain on reload. Likewise a burn replayed first (the burner
    // sorts before the minter): burned with no mint record is accepted only
    // from the one position the id derives from — (minter, index, content).
    if (ctx.nftMinted(block.tokenId)) return 'nft tokenId already exists';
    if (ctx.nftExists(block.tokenId)
      && block.tokenId !== nftTokenId(block.accountId, block.index, block.contentRef)) {
      return 'nft tokenId already exists';
    }
  }
  if (block.type === 'nft-send') {
    if (block.balance !== head.balance) return 'nft-send must preserve balance';
    if (!block.tokenId || !block.recipient) return 'nft-send missing token/recipient';
    // Owner — OR already claimed by a receive that replayed first (cross-account
    // order). A genuine non-owner forgery is neither, so it's still rejected.
    if (ctx.nftOwner(block.tokenId) !== block.accountId && !ctx.nftTransferClaimed(block.hash)) {
      return 'nft-send: not the owner';
    }
  }
  if (block.type === 'nft-receive') {
    if (block.balance !== head.balance) return 'nft-receive must preserve balance';
    if (!block.tokenId || !block.sourceHash) return 'nft-receive missing token/source';
    if (ctx.nftTransferClaimed(block.sourceHash)) return 'source nft-send already received';
    // Check the source nft-send when held; if absent (replay order), apply
    // optimistically — any holder of the source rejects a forgery.
    const src = ctx.getBlock(block.sourceHash);
    if (src && (src.type !== 'nft-send' || src.recipient !== block.accountId || src.tokenId !== block.tokenId)) {
      return 'nft-receive does not match source';
    }
  }
  if (block.type === 'nft-burn') {
    if (block.balance !== head.balance) return 'nft-burn must preserve balance';
    if (!block.tokenId) return 'nft-burn missing token';
    if (ctx.nftOwner(block.tokenId) !== block.accountId) return 'nft-burn: not the owner';
  }
  // Storage: balance conservation FIRST, separately from the provider rules —
  // settle is the one minting type, and nothing else in the stack catches a
  // validly-signed settle naming any balance it likes.
  if (block.type === 'storage-register' || block.type === 'storage-deregister') {
    if (block.balance !== head.balance) return `${block.type} must preserve balance`;
  }
  if (block.type === 'storage-settle') {
    // Amount must equal the balance movement, so what is validated is what is paid.
    if (block.amount === undefined || block.amount <= 0n) return 'storage-settle amount must be positive';
    if (block.balance !== head.balance + block.amount) return 'storage-settle balance inconsistent';
  }
  if (block.type.startsWith('storage-')) {
    const err = ctx.validateStorage(block);
    if (err) return err;
  }
  return undefined;
}
