/**
 * Engine-block archival: persist every engine block seen (via topic mirroring)
 * and serve delta requests, so chains survive their shard's light clients going
 * offline. Owns the block store, the height index and the conflict publisher.
 */

import { promises as fs } from 'fs';
import { decodeBlock, verifyBlock } from '../src/engine/core/block.js';
import { hexToBytes } from '../src/engine/core/hash.js';
import { ARCHIVE_ENABLED, ENGINE_BLOCKS_FILE, dlog } from './config.js';
import { atomicWrite } from './persist.js';
import { backfill } from './backfill-limiter.js';
import { pendingFaceUses } from './face-slots.js';

export interface EngineRow {
  hash: string; accountId: string; index: number; shard: number; network: string; blockHex: string;
  type?: string; recipient?: string; tokenId?: string;
}

// hash → { accountId, index, shard, network, blockHex, type?, recipient?, tokenId? }.
export const engineBlockStore = new Map<string, EngineRow>();
/**
 * A RE-iterable live view of the rows, for block-queries.ts functions that scan
 * twice (a bare `.values()` iterator is exhausted after the first pass).
 */
export const engineRows: Iterable<EngineRow> = { [Symbol.iterator]: () => engineBlockStore.values() };
let engineStoreDirty = false;
// `${network}:${accountId}:${index}` → hash. Two hashes at one height = a
// double-spend. Since G2 recipients hold no sender chains, so forks are noticed
// HERE and both blocks gossiped on the shard's conflict topic (clients verify, fraud.ts).
const engineHeightIndex = new Map<string, string>();
// Set once pubsub exists (p2p.ts).
let publishConflict: ((network: string, shard: number, aHex: string, bHex: string) => void) | null = null;

// One evidence publish per forked height, not per sibling (the first pair
// freezes the account everywhere). Cleared with the archive on a wipe.
const conflictAnnounced = new Set<string>();

export function setConflictPublisher(fn: typeof publishConflict) { publishConflict = fn; }
/** A row was mutated in place (denormalized fields backfilled): flush it on the next timer. */
export function markEngineStoreDirty() { engineStoreDirty = true; }

/** Height-index a stored row; publish conflict evidence if a sibling exists. */
function indexEngineRow(row: EngineRow) {
  const hkey = `${row.network}:${row.accountId}:${row.index}`;
  const prior = engineHeightIndex.get(hkey);
  if (prior && prior !== row.hash) {
    if (conflictAnnounced.has(hkey)) return;
    conflictAnnounced.add(hkey);
    const sibling = engineBlockStore.get(prior);
    console.log(`[Archive] CONFLICT acct=${row.accountId.slice(0, 12)}… idx=${row.index} — publishing evidence`);
    if (sibling && publishConflict) publishConflict(row.network, row.shard, sibling.blockHex, row.blockHex);
    return;
  }
  engineHeightIndex.set(hkey, row.hash);
}

export async function loadEngineBlocks() {
  try {
    const rows = JSON.parse(await fs.readFile(ENGINE_BLOCKS_FILE, 'utf8'));
    let dropped = 0;
    for (const r of rows) {
      // Re-verify on load: a tampered or corrupt entry is dropped, never served.
      try {
        const block = decodeBlock(hexToBytes(r.blockHex));
        if (block.hash !== r.hash || !verifyBlock(block)) { dropped++; continue; }
      } catch { dropped++; continue; }
      engineBlockStore.set(r.hash, r);
      indexEngineRow(r);
    }
    console.log(`[Archive] Loaded ${engineBlockStore.size} engine block(s)${dropped ? ` (dropped ${dropped} invalid)` : ''}`);
  } catch { /* no archive yet */ }
}

export async function saveEngineBlocks() {
  if (!engineStoreDirty) return;
  engineStoreDirty = false;
  await atomicWrite(ENGINE_BLOCKS_FILE, JSON.stringify([...engineBlockStore.values()]));
}

export function archiveEngineBlock(blockHex: string, network: string) {
  if (!ARCHIVE_ENABLED || !blockHex) return;
  let block;
  try { block = decodeBlock(hexToBytes(blockHex)); } catch { return; }
  if (!verifyBlock(block)) return;
  if (engineBlockStore.has(block.hash)) return;
  const row = {
    hash: block.hash, accountId: block.accountId, index: block.index,
    shard: block.shard, network, blockHex,
    // Denormalized so /pending-sends, /token and /providers scan without decoding;
    // older rows lacking them are decoded on demand and backfilled.
    type: block.type, recipient: block.recipient, tokenId: block.tokenId,
  };
  engineBlockStore.set(block.hash, row);
  indexEngineRow(row);
  engineStoreDirty = true;
  // Settle on the DATA arriving, never a peer's acknowledgement.
  backfill.settle(`${network}:${block.accountId}`);
  // The account exists — its face slot is now permanent.
  if (block.type === 'open') pendingFaceUses.delete(block.accountId);
  dlog(`[Archive] Stored ${block.type} acct=${block.accountId.slice(0, 12)}… idx=${block.index} shard=${block.shard}`);
}

/** Wipe: the archive, and the conflict index that follows it. */
export function clearEngineBlocks() {
  engineBlockStore.clear(); engineStoreDirty = true;
  engineHeightIndex.clear(); conflictAnnounced.clear(); // conflict index follows the archive
}
