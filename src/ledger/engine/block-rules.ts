import type { Block } from '../../engine/core/block.js';
import type { QuorumPolicy } from '../../engine/core/attestation.js';
import { checkOpenBlock } from '../../engine/core/open-identity.js';
import { mintsItsToken } from '../../engine/core/nft.js';
import { balanceBase, chainStepError } from '../../engine/core/chain-step.js';
import { checkpointBlockError, type CheckpointAnchor, type CheckpointPolicy, type OwnChainView } from '../../engine/core/checkpoint.js';
import { recallBlockError } from '../../engine/core/send-outcome.js';
import { subOpenError, subRevokeError } from '../../engine/core/sub-accounts.js';

/** What the linked-block rules may consult beyond the account's own head. */
export interface RuleContext {
  /** Any block we hold by hash (a cross-account source may be absent: replay order). */
  getBlock(hash: string): Block | undefined;
  /** The account's OWN chain's latest block about the token acquired it (its custody shown or not). */
  nftAcquired(accountId: string, tokenId: string): boolean;
  /** ProviderLedger.validate — the provider rules for storage-* blocks. */
  validateStorage(block: Block): string | null | undefined;
  /** The chain's latest checkpoint (or its open) before `beforeIndex` — read from the held chain. */
  checkpointAnchor(accountId: string, beforeIndex: number): CheckpointAnchor | undefined;
  /** Static: the network's designated cosigners and k (the identity policy's), and D21's clocks. */
  checkpointPolicy(): CheckpointPolicy;
  /** The account's OWN held chain, for rules that name its earlier blocks (D21 recall, pooled sends). */
  ownChain(accountId: string): OwnChainView;
}

/**
 * An index-0 block: the shared open rule (shape, exact grant, identity quorum,
 * T5) — the same function light verification and relay admission run (D0).
 */
export function checkGenesis(block: Block, identityPolicy: QuorumPolicy): string | undefined {
  // A sub-account's genesis carries its main key's delegation instead of attestations: one human, no new one.
  if (block.type === 'sub-open') return subOpenError(block, identityPolicy.network);
  return checkOpenBlock(block, identityPolicy);
}

/**
 * Per-type rules for a block that extends `head` (linkage already checked).
 * A self-signed block passes hash/signature/linkage, so only this arithmetic
 * stops it minting (fraud proofs see a single valid chain). Cross-account
 * checks run only when the counterparty block is held — replay order is
 * accountId-then-index, so a recipient's chain may arrive first; what a receive
 * of an unheld source may credit is the ledger's pending rule (D16), never this.
 */
export function checkLinkedBlock(block: Block, head: Block, ctx: RuleContext): string | undefined {
  // T1, the storage charge (D2) and a transfer's arithmetic — the step a light
  // (G2) claim checks too. Deterministic (the parent is held), so it never
  // refuses an honest author.
  const stepErr = chainStepError(block, head);
  if (stepErr) return stepErr;
  // The head's balance less this block's storage charge: every rule below starts here.
  const base = balanceBase(block, head);
  if (block.type === 'update' && block.balance !== base) {
    return 'update must preserve balance';
  }
  if (block.type === 'receive') {
    if (block.amount === undefined || block.amount <= 0n) return 'receive amount must be positive';
    if (!block.sourceHash) return 'receive missing source';
    if (block.balance !== base + block.amount) return 'receive balance inconsistent';
    // A send credits once — as a CREDIT rule, not a refusal: only a chain's
    // first receive of a send can release (pending-credits.ts → firstClaim). A
    // holder that pruned the first could not refuse the second, so refusing it
    // here would fork pruned holders from unpruned ones (SCREENING §29).
    // A held source must match. An unheld one is NOT refused (the recipient may
    // replay first): the ledger applies the credit as pending until the source
    // is held and backed, or proven by G2 (D16, ledger/engine/pending-credits.ts).
    const src = ctx.getBlock(block.sourceHash);
    if (src && (src.type !== 'send' || src.recipient !== block.accountId || src.amount !== block.amount)) {
      return 'receive does not match source send';
    }
  }
  // NFT blocks never move balance, and each has its own ownership invariant.
  if (block.type === 'nft-mint') {
    if (block.balance !== base) return 'nft-mint must preserve balance';
    if (!block.tokenId || !block.contentRef) return 'nft-mint missing token/content';
    // The id derives from this one position, so nobody else can take it first and no order of arrival matters.
    if (!mintsItsToken(block)) return 'nft-mint: the token id is not this block\'s own';
  }
  if (block.type === 'nft-send') {
    if (!block.tokenId || !block.recipient) return 'nft-send missing token/recipient';
    // This chain's own history only: whether the custody it rests on is SHOWN is the ledger's
    // credit rule (D24, nft-state.ts) — an unshown one leaves the send joined, without effect.
    if (!ctx.nftAcquired(block.accountId, block.tokenId)) return 'nft-send: not the owner';
  }
  if (block.type === 'nft-receive') {
    if (block.balance !== base) return 'nft-receive must preserve balance';
    if (!block.tokenId || !block.sourceHash) return 'nft-receive missing token/source';
    // Never refused for its source (absent, already received, another's): it stays pending (D24, SCREENING §28).
  }
  if (block.type === 'nft-burn') {
    if (block.balance !== base) return 'nft-burn must preserve balance';
    if (!block.tokenId) return 'nft-burn missing token';
    if (!ctx.nftAcquired(block.accountId, block.tokenId)) return 'nft-burn: not the owner';
  }
  // Storage: balance conservation FIRST, separately from the provider rules —
  // settle is the one minting type, and nothing else in the stack catches a
  // validly-signed settle naming any balance it likes.
  if (block.type === 'storage-register' || block.type === 'storage-deregister' || block.type === 'storage-commit') {
    if (block.balance !== base) return `${block.type} must preserve balance`;
  }
  if (block.type === 'storage-commit') {
    const err = storageCommitError(block);
    if (err) return err;
  }
  if (block.type === 'storage-settle') {
    // Amount must equal the balance movement, so what is validated is what is paid.
    if (block.amount === undefined || block.amount <= 0n) return 'storage-settle amount must be positive';
    if (block.balance !== base + block.amount) return 'storage-settle balance inconsistent';
  }
  if (block.type.startsWith('storage-')) {
    const err = ctx.validateStorage(block);
    if (err) return err;
  }
  if (block.type === 'checkpoint') {
    // Chain retention step 2: cosigned by k designated keys, about exactly its
    // parent, linked to the chain's previous checkpoint, dated inside every
    // cosigner's window (T6). Nothing here reads a node's own D16 view.
    const anchor = ctx.checkpointAnchor(block.accountId, block.index);
    if (!anchor) return 'checkpoint without a held anchor';
    const err = checkpointBlockError(block, head, anchor, ctx.checkpointPolicy(), ctx.ownChain(block.accountId));
    if (err) return err;
  }
  if (block.type === 'recall') {
    // D21: the sender's own send, past its horizon by the sender's own clock,
    // refereed by k of n cosigners with 2k > n. Nothing here reads D16 state.
    const err = recallBlockError(block, head, ctx.ownChain(block.accountId), ctx.checkpointPolicy());
    if (err) return err;
  }
  if (block.type === 'sub-revoke') {
    // The main's authority over its sub-accounts is its own key on its own chain; the cut is refereed (D25).
    const own = ctx.ownChain(block.accountId);
    const err = subRevokeError(block, base, own.genesisType, !!block.recipient && own.subRevoked(block.recipient), ctx.checkpointPolicy());
    if (err) return err;
  }
  return undefined;
}

/**
 * A `storage-commit` declares the publish record (D2): a Merkle-sum root whose
 * total is the block's `storedBytes` (`content/publish-commitment.ts`). Any
 * account may write one — the storer is whoever asks the network to keep
 * bytes. Checked for shape only: the root's total cannot be recomputed here
 * without the record, which is what custody proofs are for (§13 S36).
 */
function storageCommitError(block: Block): string | undefined {
  const st = block.storage;
  if (!st || typeof st.publishRoot !== 'string' || !/^[0-9a-f]{64}$/.test(st.publishRoot)) {
    return 'storage-commit: publishRoot must be a 64-hex root';
  }
  if (!Number.isSafeInteger(st.fileCount) || (st.fileCount as number) < 0) {
    return 'storage-commit: fileCount must be a safe non-negative integer';
  }
  if (!Number.isSafeInteger(block.storedBytes) || (block.storedBytes as number) < 0) {
    return 'storage-commit: storedBytes must be a safe non-negative integer';
  }
  if (st.fileCount === 0 && block.storedBytes !== 0) return 'storage-commit: no files cannot store bytes';
  return undefined;
}
