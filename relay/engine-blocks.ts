/**
 * Engine-block archival: persist every engine block seen (via topic mirroring)
 * and serve delta requests, so chains survive their shard's light clients going
 * offline. Owns the block store, the height index and the conflict publisher.
 */

import { promises as fs } from 'fs';
import { decodeBlock, verifyBlock, type Block } from '../src/engine/core/block.js';
import { hexToBytes } from '../src/engine/core/hash.js';
import { ARCHIVE_ENABLED, ENGINE_BLOCKS_FILE, dlog } from './config.js';
import { atomicWrite } from './persist.js';
import { backfill } from './backfill-limiter.js';
import { pendingFaceUses } from './face-slots.js';
import { EngineRowStore, type EngineRow } from './engine-row-store.js';
import { FutureDeferrals } from '../src/engine/net/future-deferrals.js';
import { checkOpenBlock } from '../src/engine/core/open-identity.js';
import { identityPolicyFor } from '../src/engine/core/trusted-attesters.js';
import type { QuorumPolicy } from '../src/engine/core/attestation.js';

export type { EngineRow };

let engineStoreDirty = false;
// hash → { accountId, index, shard, network, blockHex, type?, recipient?, tokenId? },
// indexed for the archive queries (engine-row-store.ts). A legacy row filled in
// place on load is flushed on the next timer.
export const engineBlockStore = new EngineRowStore(() => { engineStoreDirty = true; });
// `${network}:${accountId}:${index}` → hash. Two hashes at one height = a
// double-spend. Since G2 recipients hold no sender chains, so forks are noticed
// HERE and both blocks gossiped on the shard's conflict topic (clients verify, fraud.ts).
const engineHeightIndex = new Map<string, string>();
// Set once pubsub exists (p2p.ts).
let publishConflict: ((network: string, shard: number, aHex: string, bHex: string) => void) | null = null;

// One evidence publish per forked height, not per sibling (the first pair
// freezes the account everywhere). Cleared with the archive on a wipe.
const conflictAnnounced = new Set<string>();

// T2 (D1): blocks dated past our clock + skew, archived once due. Memory only —
// a restart drops them and a re-broadcast or backfill brings them back.
const deferredBlocks = new FutureDeferrals<{ hash: string; timestamp: number; blockHex: string; network: string }>();

export function setConflictPublisher(fn: typeof publishConflict) { publishConflict = fn; }

// Who admission trusts for an open: the baked set (D0). Defence in depth —
// every client's addBlock is the gate — so an archive never serves an open no
// client would accept. LOCAL_ONLY dev adds this relay's key (server.ts); tests inject.
let admissionPolicy: (network: string) => QuorumPolicy = identityPolicyFor;
export function setOpenAdmissionPolicy(fn: (network: string) => QuorumPolicy) { admissionPolicy = fn; }

/** An index-0 block must pass the shared open rule for the network it is filed under. */
function admissibleOpen(block: Block, network: string): boolean {
  return block.index !== 0 || checkOpenBlock(block, admissionPolicy(network)) === undefined;
}

/**
 * The fields the archive files and sorts by, as numbers it can compare. A
 * signature covers whatever JSON its signer chose: an `index` like
 * `{"toString":1}` verifies, then throws on every comparison — mid-`set` it
 * orphaned an index entry, and on reload it aborted the load and the next save
 * truncated the archive.
 */
export function wellFormedForArchive(b: { accountId: unknown; index: unknown; shard: unknown; timestamp: unknown }): boolean {
  return typeof b.accountId === 'string'
    && Number.isSafeInteger(b.index) && (b.index as number) >= 0
    && Number.isSafeInteger(b.shard) && (b.shard as number) >= 0
    && typeof b.timestamp === 'number' && Number.isFinite(b.timestamp);
}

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
      // Re-verify on load: a tampered, corrupt or ill-formed entry is dropped,
      // never served — and one bad row never stops the rows after it loading.
      try {
        const block = decodeBlock(hexToBytes(r.blockHex));
        // The row's own fields are what the indexes file — they must be the block's.
        if (block.hash !== r.hash || !verifyBlock(block) || !wellFormedForArchive(block)
          || !admissibleOpen(block, r.network)
          || r.accountId !== block.accountId || r.index !== block.index || r.shard !== block.shard) { dropped++; continue; }
        engineBlockStore.set(r.hash, r);
        indexEngineRow(r);
      } catch { dropped++; continue; }
    }
    console.log(`[Archive] Loaded ${engineBlockStore.size} engine block(s)${dropped ? ` (dropped ${dropped} invalid)` : ''}`);
  } catch { /* no archive yet */ }
}

export async function saveEngineBlocks() {
  if (!engineStoreDirty) return;
  engineStoreDirty = false;
  await atomicWrite(ENGINE_BLOCKS_FILE, JSON.stringify([...engineBlockStore.values()]));
}

export function archiveEngineBlock(blockHex: string, network: string, now = Date.now()) {
  if (!ARCHIVE_ENABLED || !blockHex) return;
  let block;
  try { block = decodeBlock(hexToBytes(blockHex)); } catch { return; }
  if (!verifyBlock(block) || !wellFormedForArchive(block)) return;
  if (engineBlockStore.has(block.hash)) return;
  if (!admissibleOpen(block, network)) return;
  // T2 at first sight only — loadEngineBlocks never applies it, so a reload
  // cannot drop what was admitted. A far-future block would otherwise be
  // served to every asker as current history.
  if (!deferredBlocks.admit({ hash: block.hash, timestamp: block.timestamp, blockHex, network }, now)) return;
  const row = {
    hash: block.hash, accountId: block.accountId, index: block.index,
    shard: block.shard, network, blockHex,
    // Denormalized so the store indexes them without decoding; a row lacking
    // them (older archive) is decoded once when indexed.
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

/** Archive the T2-deferred blocks that have come due (a timer in server.ts). */
export function releaseDeferredEngineBlocks(now = Date.now()) {
  for (const d of deferredBlocks.takeDue(now)) archiveEngineBlock(d.blockHex, d.network, now);
}

/** Held, not yet archived (tests, diagnostics). */
export function deferredEngineBlockCount(): number { return deferredBlocks.size; }

/** Wipe: the archive (its query indexes go with it), and the conflict index that follows it. */
export function clearEngineBlocks() {
  engineBlockStore.clear(); engineStoreDirty = true;
  engineHeightIndex.clear(); conflictAnnounced.clear(); // conflict index follows the archive
  deferredBlocks.clear();
}
