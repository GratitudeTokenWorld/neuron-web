/**
 * The archive queries over engine-block rows — what `/providers`, `/head-proof`,
 * `/token`, `/pending-sends` and the delta server compute. Pure over the rows
 * they are handed (the HTTP layer passes the live store), so the selection
 * rules are testable without a server.
 *
 * ⚠ Every one of these is a scan of the whole archive — the JSON-file stopgap
 * (config.ts → ENGINE_BLOCKS_FILE). Not new with the split; noted so an index
 * is the next step rather than a surprise.
 */

import { decodeBlock, encodeBlock } from '../src/engine/core/block.js';
import { bytesToHex, hexToBytes } from '../src/engine/core/hash.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { selectDiscoveryBlocks } from '../src/engine/content/provider-discovery.js';
import type { EngineRow } from './engine-blocks.js';

/**
 * Provider discovery (ARCHITECTURE.md §8.4): the PROVIDERS' own signed blocks,
 * hex-encoded, capped at `limit`.
 */
export function selectProviderBlockHexes(rows: Iterable<EngineRow>, network: string, limit: number, now: number) {
  const blocks = [];
  for (const row of rows) {
    if (row.network !== network) continue;
    // Missing `type` = predates denormalization = not a storage block. Only
    // the two types discovery folds: settle blocks carry receipts (tens of
    // KB), and decoding them per request would be amplification.
    const rowType = String(row.type || '');
    if (rowType !== 'storage-register' && rowType !== 'storage-deregister') continue;
    try { blocks.push(decodeBlock(hexToBytes(row.blockHex))); } catch { /* skip bad row */ }
  }
  const selected = selectDiscoveryBlocks(blocks, limit, now);
  return selected.map(b => bytesToHex(encodeBlock(b)));
}

/** One account's archived rows in `network`, in chain order. */
export function chainRows(rows: Iterable<EngineRow>, accountId: string, network: string) {
  return [...rows]
    .filter(r => r.accountId === accountId && r.network === network)
    .sort((a, b) => a.index - b.index);
}

/** The accumulator commits every leaf, so a gappy/forked chain refuses. */
export function isContiguous(rows: EngineRow[]) {
  return rows.length > 0 && rows.every((r, i) => r.index === i);
}

export type HeadProofResult =
  | { ok: true; body: { openHex: string; headHex: string; sendHex: string; openProof: unknown; sendProof: unknown } }
  | { ok: false; haveIndex: number };

/**
 * G2 proof packet for one transfer: { open, head, send } + RFC-6962 audit
 * paths for open (leaf 0) and the send into the head's accumulator root.
 * On a miss, `haveIndex` is how far our copy of the chain reaches (−1 if it is
 * gappy or absent) — the caller backfills from there.
 */
export function buildHeadProof(rows: Iterable<EngineRow>, network: string, pub: string, send: string): HeadProofResult {
  const chain = chainRows(rows, pub, network);
  const contiguous = isContiguous(chain);
  const sendRow = chain.find(r => r.hash === send);
  if (!contiguous || !sendRow) {
    const haveIndex = contiguous && chain.length > 0 ? chain[chain.length - 1].index : -1;
    return { ok: false, haveIndex };
  }
  const acc = new AccountAccumulator();
  for (const r of chain) acc.append(r.hash);
  return {
    ok: true,
    body: {
      openHex: chain[0].blockHex,
      headHex: chain[chain.length - 1].blockHex,
      sendHex: sendRow.blockHex,
      openProof: acc.proofHex(0),
      sendProof: acc.proofHex(sendRow.index),
    },
  };
}

/**
 * Decode a row that predates the denormalized fields and fill them in place;
 * false if it does not decode. `markDirty` is told so the store flushes.
 */
function backfillRowFields(r: EngineRow, markDirty: () => void): boolean {
  try {
    const b = decodeBlock(hexToBytes(r.blockHex));
    r.type = b.type; r.recipient = b.recipient; r.tokenId = b.tokenId;
    markDirty();
    return true;
  } catch { return false; }
}

/**
 * G2 for NFTs: prove the token's nft-mint against the MINTER's chain, as
 * /head-proof does (the transfer packet proves only the send). Null = token
 * unknown or minter chain incomplete.
 */
export function buildTokenProof(store: Iterable<EngineRow>, network: string, tokenId: string, markDirty: () => void) {
  let mintRow: EngineRow | null = null;
  for (const r of store) {
    if (r.network !== network) continue;
    if (r.type === undefined) {
      // Row predates the denormalized fields — decode once and backfill.
      if (!backfillRowFields(r, markDirty)) continue;
    }
    if (r.type === 'nft-mint' && r.tokenId === tokenId) { mintRow = r; break; }
  }
  const chain = mintRow ? chainRows(store, mintRow.accountId, network) : [];
  if (!mintRow || !isContiguous(chain)) return null;
  const acc = new AccountAccumulator();
  for (const r of chain) acc.append(r.hash);
  return {
    openHex: chain[0].blockHex,
    headHex: chain[chain.length - 1].blockHex,
    mintHex: mintRow.blockHex,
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
export function findPendingSends(store: Iterable<EngineRow>, network: string, pub: string, markDirty: () => void) {
  const sends: PendingSend[] = [];
  let headIndex = -1;
  for (const r of store) {
    if (r.network !== network) continue;
    if (r.accountId === pub && r.index > headIndex) headIndex = r.index;
    if (r.type === undefined) {
      // Row predates the denormalized fields — decode once and backfill.
      if (!backfillRowFields(r, markDirty)) continue;
    }
    const type = r.type;
    if ((type === 'send' || type === 'nft-send') && r.recipient === pub) {
      sends.push({ sender: r.accountId, blockHash: r.hash, shard: r.shard, type });
    }
  }
  return { headIndex, sends };
}

/** The highest index we hold for `accountId` in `network`, or −1. */
export function highestIndex(store: Iterable<EngineRow>, network: string, accountId: string) {
  let haveIndex = -1;
  for (const r of store) {
    if (r.network === network && r.accountId === accountId && r.index > haveIndex) haveIndex = r.index;
  }
  return haveIndex;
}

/** An archived chain's tail past `haveIndex`, in order — what a delta request is served. */
export function deltaRows(store: Iterable<EngineRow>, accountId: string, network: string, haveIndex: number) {
  return [...store]
    .filter(r => r.accountId === accountId && r.network === network && r.index > haveIndex)
    .sort((a, b) => a.index - b.index);
}
