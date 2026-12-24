import { AccountAccumulator, verifyInclusion } from './accumulator.js';
import { hashHex, utf8ToBytes, type Hex } from './hash.js';
import type { BlockContent } from './block.js';

/**
 * Native NFT rules that need no cross-account state (ARCHITECTURE §4.2): what a
 * token's id is, and which tokens one chain holds. The ledger's custody
 * fixpoint (ledger/engine/nft-state.ts), a checkpoint's token root and the light
 * (G2) claim all read these, so none is weaker than another.
 */

/** Deterministic, collision-free token id: unique per (minter, chain index, content). */
export function nftTokenId(minter: string, index: number, contentRef: string): Hex {
  return hashHex(utf8ToBytes(`nft:${minter}:${index}:${contentRef}`));
}

/** Only the one position a token's id derives from mints it: anyone else naming that id mints nothing. */
export function mintsItsToken(b: Pick<BlockContent, 'type' | 'accountId' | 'index' | 'tokenId' | 'contentRef'>): boolean {
  return b.type === 'nft-mint' && !!b.contentRef && b.tokenId === nftTokenId(b.accountId, b.index, b.contentRef);
}

/** What {@link heldTokens} reads of a block (a relay's archive row carries it undecoded). */
export interface TokenStep { type?: string; index: number; tokenId?: string }

/**
 * The tokens a chain holds through `through` with their custody shown, ascending:
 * minted, or acquired by a receive not in `pending` (indices), and not sent or
 * burned since. A function of the chain and the list alone, so every holder of
 * the prefix recomputes a checkpoint's root.
 */
export function heldTokens(chain: Iterable<TokenStep>, through: number, pending: readonly number[]): Hex[] {
  const unshown = new Set(pending);
  const held = new Map<Hex, boolean>();
  for (const b of chain) {
    if (b.index > through || !b.tokenId) continue;
    if (b.type === 'nft-mint') held.set(b.tokenId, true);
    else if (b.type === 'nft-receive') held.set(b.tokenId, held.get(b.tokenId) === true || !unshown.has(b.index));
    else if (b.type === 'nft-send' || b.type === 'nft-burn') held.delete(b.tokenId);
  }
  return [...held].filter(([, shown]) => shown).map(([id]) => id).sort();
}

function treeOf(tokens: readonly Hex[]): AccountAccumulator {
  const t = new AccountAccumulator();
  for (const id of tokens) t.append(id);
  return t;
}

/** RFC-6962 root over the ascending token ids; undefined for none (a checkpoint then carries only the zero count). */
export function tokensRoot(tokens: readonly Hex[]): Hex | undefined {
  return tokens.length ? treeOf(tokens).rootHex() : undefined;
}

/** Proof that a checkpoint's token root names `tokenId`: its place in the ascending list and the audit path. */
export interface CustodyProof { index: number; proof: Hex[] }

export function custodyProof(tokens: readonly Hex[], tokenId: Hex): CustodyProof | undefined {
  const index = tokens.indexOf(tokenId);
  return index < 0 ? undefined : { index, proof: treeOf(tokens).proofHex(index) };
}

function custodyShown(anchor: { tokens: number; tokensRoot?: Hex } | undefined, tokenId: Hex, p: CustodyProof | undefined): boolean {
  if (!anchor?.tokensRoot || !p || !Number.isSafeInteger(p.index) || !Array.isArray(p.proof)) return false;
  try { return verifyInclusion(anchor.tokensRoot, tokenId, p.index, anchor.tokens, p.proof); } catch { return false; }
}

/**
 * Light (G2) custody: does the sender hold the token it sends? `steps` =
 * [anchor, …, send], step-checked by the caller; `anchor` = the cosigned
 * statement when the history starts at a checkpoint. A receive since the anchor
 * is unshown (its source is another chain), exactly as a payment's credit is
 * (`lightBackingError`), so its holder checkpoints before sending the token on.
 */
export function lightCustodyError(
  steps: readonly BlockContent[], anchor: { tokens: number; tokensRoot?: Hex } | undefined, proof: CustodyProof | undefined,
): string | undefined {
  const send = steps[steps.length - 1]!;
  if (!send.tokenId) return 'nft-send names no token';
  let shown = custodyShown(anchor, send.tokenId, proof);
  for (const b of steps.slice(1, -1)) {
    if (b.tokenId !== send.tokenId) continue;
    if (mintsItsToken(b)) shown = true;
    else if (b.type === 'nft-send' || b.type === 'nft-burn') shown = false;
  }
  return shown ? undefined : 'nft-send not backed: its sender\'s custody of the token is unshown since the last checkpoint';
}
