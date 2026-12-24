/**
 * The archive queries over engine-block rows — what `/providers`, `/head-proof`,
 * `/token`, `/pending-sends` and the delta server compute — answered from the
 * store's indexes (engine-row-store.ts), so each costs O(its answer), never
 * O(archive). Pure over the store they are handed, so the selection rules are
 * testable without a server.
 */

import { bytesToBase64 } from '../src/engine/core/block-codec.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { anchorCustody, MAX_PACKET_HISTORY } from '../src/engine/core/counterparty-proof.js';
import { decodeBlock } from '../src/engine/core/block.js';
import type { CustodyProof } from '../src/engine/core/nft.js';
import type { EngineRow, EngineRowStore } from './engine-row-store.js';

/** A stored block as JSON answers carry it: its binary encoding, base64. */
const b64 = (r: EngineRow) => bytesToBase64(r.block);

/**
 * Provider discovery (ARCHITECTURE.md §8.4): the PROVIDERS' own signed blocks,
 * base64 binary, capped at `limit`, from the asker's `salt` on the ring (T4) —
 * selectDiscoveryBlocks' answer, kept by the store as rows arrive (settle blocks are never decoded here).
 */
export function selectProviderBlocks(store: EngineRowStore, network: string, limit: number, now: number, salt = '') {
  return store.providerRows(network, limit, now, salt).map(b64);
}

/** The accumulator commits every leaf, so a gappy/forked chain refuses. */
export function isContiguous(rows: EngineRow[]) {
  return rows.length > 0 && rows.every((r, i) => r.index === i);
}

export type HeadProofResult =
  | { ok: true; body: { open: string; head: string; send: string; history: string[]; anchorParent?: string; custody?: CustodyProof; openProof: unknown; sendProof: unknown } }
  | { ok: false; haveIndex: number; tooLong?: boolean };

/**
 * G2 proof packet for one transfer: { open, head, send, history } + RFC-6962
 * audit paths for open (leaf 0) and the send into the head's accumulator root.
 * `history` runs from the sender's latest checkpoint before the send (or its
 * open) through the send's parent, `anchorParent` is that checkpoint's parent:
 * the client step-checks all of it and asks the send be covered by what the
 * checkpoint's cosigners vouched for (D15, D19) — for an nft-send, `custody`
 * proves that checkpoint names the token (D24). Longer than
 * MAX_PACKET_HISTORY = the sender must checkpoint first (`tooLong`).
 * On a miss, `haveIndex` is how far our copy of the chain reaches (−1 if it is
 * gappy or absent) — the caller backfills from there.
 */
export function buildHeadProof(store: EngineRowStore, network: string, pub: string, send: string): HeadProofResult {
  const chain = store.chain(network, pub);
  const contiguous = isContiguous(chain);
  const sendRow = chain.find(r => r.hash === send);
  if (!contiguous || !sendRow || sendRow.index < 1) {
    const haveIndex = contiguous && chain.length > 0 ? chain[chain.length - 1].index : -1;
    return { ok: false, haveIndex };
  }
  let anchor = sendRow.index - 1;
  while (anchor > 0 && chain[anchor].type !== 'checkpoint') anchor--;
  if (sendRow.index - anchor > MAX_PACKET_HISTORY) return { ok: false, haveIndex: chain[chain.length - 1].index, tooLong: true };
  const acc = new AccountAccumulator();
  for (const r of chain) acc.append(r.hash);
  const custody = anchor > 0 && sendRow.type === 'nft-send' && sendRow.tokenId
    ? anchorCustody(chain, decodeBlock(chain[anchor].block), sendRow.tokenId) : undefined;
  return {
    ok: true,
    body: {
      open: b64(chain[0]),
      head: b64(chain[chain.length - 1]),
      send: b64(sendRow),
      history: chain.slice(anchor, sendRow.index).map(b64),
      ...(anchor > 0 ? { anchorParent: b64(chain[anchor - 1]) } : {}),
      ...(custody ? { custody } : {}),
      openProof: acc.proofHex(0),
      sendProof: acc.proofHex(sendRow.index),
    },
  };
}

/**
 * G2 for NFTs: prove the token's nft-mint against the MINTER's chain, as
 * /head-proof does (the transfer packet proves only the send). Null = token
 * unknown or minter chain incomplete.
 */
export function buildTokenProof(store: EngineRowStore, network: string, tokenId: string) {
  const mintRow = store.mint(network, tokenId);
  const chain = mintRow ? store.chain(network, mintRow.accountId) : [];
  if (!mintRow || !isContiguous(chain)) return null;
  const acc = new AccountAccumulator();
  for (const r of chain) acc.append(r.hash);
  return {
    open: b64(chain[0]),
    head: b64(chain[chain.length - 1]),
    mint: b64(mintRow),
    openProof: acc.proofHex(0),
    mintProof: acc.proofHex(mintRow.index),
  };
}

export interface PendingSend { sender: string; blockHash: string; shard: number; type: string }

/**
 * Offline-transfer discovery: which send / nft-send blocks address `pub`, and
 * the asker's archived head (claiming on a local head behind it forks the
 * claimant's own chain into self-signed equivocation evidence).
 */
export function findPendingSends(store: EngineRowStore, network: string, pub: string) {
  const sends: PendingSend[] = store.inbound(network, pub)
    .map(r => ({ sender: r.accountId, blockHash: r.hash, shard: r.shard, type: r.type as string }));
  return { headIndex: store.head(network, pub), sends };
}

/** The highest index we hold for `accountId` in `network`, or −1. */
export function highestIndex(store: EngineRowStore, network: string, accountId: string) {
  return store.head(network, accountId);
}

/** An archived chain's tail past `haveIndex`, in order — what a delta request is served. */
export function deltaRows(store: EngineRowStore, accountId: string, network: string, haveIndex: number) {
  return store.chain(network, accountId).filter(r => r.index > haveIndex);
}
