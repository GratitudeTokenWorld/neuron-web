/**
 * Engine-block archival: persist every engine block seen (via topic mirroring)
 * and serve delta requests, so chains survive their shard's light clients going
 * offline. Owns the block store and the conflict publisher.
 */

import { promises as fs } from 'fs';
import { computeContentHash, decodeBlock, verifyBlock, type Block } from '../src/engine/core/block.js';
import { AppendLog, MAX_BODY } from './append-log.js';
import { ARCHIVE_ENABLED, ENGINE_BLOCKS_FILES, OLD_ENGINE_BLOCKS_FILE, dlog } from './config.js';
import { oneAtATime } from './persist.js';
import { backfill } from './backfill-limiter.js';
import { noteOpenArchived, pendingFaceUses } from './face-slots.js';
import { admitPendingAccount, setAccountOpenGate, setDeviceLookup } from './accounts.js';
import { setFileHumans } from './files.js';
import { EngineRowStore, type EngineRow } from './engine-row-store.js';
import { isListedForDiscovery, onDiscoveryListingChange, setPresenceGate } from './presence.js';
import { FutureDeferrals } from '../src/engine/net/future-deferrals.js';
import { attestedOpenText, checkOpenBlock } from '../src/engine/core/open-identity.js';
import { identityPolicyFor } from '../src/engine/core/trusted-attesters.js';
import type { QuorumPolicy } from '../src/engine/core/attestation.js';
import { noteArchivedBlock } from './send-outcomes.js';
import { notePotBlock } from './ubi-pot.js';
import { noteJudgedOpen } from './open-log.js';
import { judgeOf } from '../src/engine/core/open-log.js';
import { dayOf } from '../src/engine/core/vote.js';
import { checkpointPolicyFrom } from '../src/engine/core/checkpoint.js';
import { mintsItsToken } from '../src/engine/core/nft.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { MAX_SUBS_PER_PARENT, subOpenError } from '../src/engine/core/sub-accounts.js';
import { forgetNetwork } from './network-keys.js';

export type { EngineRow };

/** Bumped on every archive change: the checkpoint cosigner's ledger (checkpoints.ts) rebuilds only when it moved. */
let archiveVersion = 0;
export function engineArchiveVersion(): number { return archiveVersion; }
// `network:hash` → { accountId, index, shard, network, block (binary), type?, recipient?, tokenId? },
// indexed for the archive queries (engine-row-store.ts).
// Discovery lists only providers whose presence this relay has heard lately
// (presence.ts → DISCOVERY_LISTED_MS); the presence sweep is that ring's remover.
export const engineBlockStore = new EngineRowStore(isListedForDiscovery);
onDiscoveryListingChange((network, pub) => engineBlockStore.relistProvider(network, pub));
// A beacon is held — and a directory record stored — only for an account whose attested open is archived (S40).
setPresenceGate((network, pub) => engineBlockStore.hasOpen(network, pub));
setAccountOpenGate((network, pub) => engineBlockStore.hasOpen(network, pub));
setDeviceLookup((network, pub) => {
  const row = engineBlockStore.atIndex(network, pub, 0).find(r => r.type === 'sub-open'), b = row && decodeBlock(row.block);
  return b?.parent ? { main: b.parent, label: b.label ?? '' } : undefined;
});
setFileHumans((network, pub) => (engineBlockStore.hasOpen(network, pub) ? archivedRootOf(network, pub) : undefined));
// Set once pubsub exists (p2p.ts).
let publishConflict: ((network: string, shard: number, a: Uint8Array, b: Uint8Array) => void) | null = null;

// T2 (D1): blocks dated past our clock + skew, archived once due. Memory only —
// a restart drops them and a re-broadcast or backfill brings them back.
const deferredBlocks = new FutureDeferrals<{ hash: string; timestamp: number; bytes: Uint8Array; network: string }>();

export function setConflictPublisher(fn: typeof publishConflict) { publishConflict = fn; }

// Who admission trusts for an open: the baked set (D0). Defence in depth —
// every client's addBlock is the gate — so an archive never serves an open no
// client would accept. LOCAL_ONLY dev adds this relay's key (server.ts); tests inject.
let admissionPolicy: (network: string) => QuorumPolicy = identityPolicyFor;
export function setOpenAdmissionPolicy(fn: (network: string) => QuorumPolicy) { admissionPolicy = fn; }

/**
 * Does `openText` (an open block, binary as base64) attest `accountId` under
 * the policy admission applies — the same open rule, for a message that
 * carries its signer's open (calibration.ts, D11).
 */
export function attestedOpenFor(openText: unknown, accountId: string, network: string): boolean {
  return attestedOpenText(openText, accountId, admissionPolicy(network));
}

/** The open policy admission applies on `network` — also who may cosign a checkpoint there (checkpoints.ts). */
export function admissionPolicyFor(network: string): QuorumPolicy { return admissionPolicy(network); }

/** In whose log an archived open stands (open-log.ts). */
export function judgedBy(network: string, openHash: string): string | undefined {
  const row = engineBlockStore.byHash(network, openHash);
  return row && judgeOf(decodeBlock(row.block), admissionPolicy(network));
}

/** An account's attested opens here; more than one only of a key that signed two. */
const opensOf = (network: string, account: string): Block[] => engineBlockStore.atIndex(network, account, 0).filter(r => r.type === 'open').map(r => decodeBlock(r.block));
/** Who counts this person in a vote (votes.ts): one relay, whatever they signed. */
export function personsJudge(network: string, account: string): string | undefined {
  const policy = admissionPolicy(network);
  return opensOf(network, account).flatMap(b => judgeOf(b, policy) ?? []).sort()[0];
}
/** The day an account was opened, by the date its attesters signed for. */
export const openedOnDay = (network: string, account: string): number | undefined => {
  const days = opensOf(network, account).map(b => dayOf(b.timestamp));
  return days.length > 0 ? Math.min(...days) : undefined;
};

/** An index-0 block must pass the shared open rule for the network it is filed under. */
function admissibleOpen(block: Block, network: string): boolean {
  if (block.index !== 0) return true;
  if (block.type === 'sub-open') return admissibleSubOpen(block, network);
  return checkOpenBlock(block, admissionPolicy(network)) === undefined;
}

/** `${network}:${main}` → its sub-accounts archived here. Rebuilt by load, cleared by a wipe; a genesis is never pruned (core/pruning.ts), so nothing else removes one. */
const subsByParent = new Map<string, Set<string>>();
/** `${network}:${sub}` → its main: subsByParent's inverse, filled and cleared with it. */
const mainOfSub = new Map<string, string>();

/**
 * A sub-account genesis: the main's delegation valid, the main's ATTESTED open
 * archived here (depth one — a sub's sub is refused), and at most
 * MAX_SUBS_PER_PARENT per main — the bound on what one human's keys cost the
 * archive, the presence store and discovery (each counts as an open there).
 */
function admissibleSubOpen(block: Block, network: string): boolean {
  if (subOpenError(block, network)) return false;
  const main = engineBlockStore.chain(network, block.parent!)[0];
  if (!main || main.type !== 'open') return false;
  const set = subsByParent.get(`${network}:${block.parent}`);
  return !set || set.has(block.accountId) || set.size < MAX_SUBS_PER_PARENT;
}

/** network → day → accounts opened in it, each by the earliest of its attested openings here: of two signed round midnight each relay could else know another. A genesis is never pruned; a wipe clears it. */
const openedOn = new Map<string, Map<number, number>>();
/** People whose accounts opened before a day: by the date their attesters signed for, so every relay with the same openings says the same. */
export const openedBefore = (network: string, day: number): number => [...openedOn.get(network) ?? []].reduce((s, [d, n]) => (d < day ? s + n : s), 0);

function noteFirstArchived(block: Block, network: string): void {
  if (block.type === 'open') {
    const m = openedOn.get(network) ?? new Map<number, number>(), dayOf = (b: Block) => Math.floor(b.timestamp / STORAGE_EPOCH_MS), day = dayOf(block);
    const before = Math.min(...engineBlockStore.atIndex(network, block.accountId, 0).map(r => decodeBlock(r.block)).filter(b => b.type === 'open' && b.hash !== block.hash).map(dayOf));
    if (day < before) {
      m.set(day, (m.get(day) ?? 0) + 1);
      if (before !== Infinity) m.set(before, m.get(before)! - 1);
      openedOn.set(network, m);
    }
  }

  if (block.type !== 'sub-open' || !block.parent) return;
  const k = `${network}:${block.parent}`;
  const set = subsByParent.get(k) ?? new Set();
  set.add(block.accountId);
  subsByParent.set(k, set);
  mainOfSub.set(`${network}:${block.accountId}`, block.parent);
}

/** The devices of `main` archived here. */
export const devicesOf = (network: string, main: string): string[] => [...subsByParent.get(`${network}:${main}`) ?? []];

/** The human's account behind `pub`, by its archived genesis: a sub-account's main, else `pub` itself. */
export function archivedRootOf(network: string, pub: string): string {
  return mainOfSub.get(`${network}:${pub}`) ?? pub;
}

/**
 * The fields the archive files and sorts by, as numbers it can compare. Under
 * the JSON encoding a signature covered whatever its signer chose (an `index`
 * like `{"toString":1}` verified, then threw mid-`set`, orphaning an index
 * entry); the binary decoder now types every field, and this stays as the
 * archive's own check of what it relies on.
 */
export function wellFormedForArchive(b: { accountId: unknown; index: unknown; shard: unknown; timestamp: unknown }): boolean {
  return typeof b.accountId === 'string'
    && Number.isSafeInteger(b.index) && (b.index as number) >= 0
    && Number.isSafeInteger(b.shard) && (b.shard as number) >= 0
    && typeof b.timestamp === 'number' && Number.isFinite(b.timestamp);
}

/**
 * Two blocks at one height = a double-spend. Since G2 recipients hold no sender
 * chains, so forks are noticed HERE, when the second row lands, and both blocks
 * gossiped on the shard's conflict topic (clients verify, fraud.ts). A third
 * publishes nothing: the first pair freezes the account everywhere.
 */
function announceFork(row: EngineRow) {
  const at = engineBlockStore.atIndex(row.network, row.accountId, row.index);
  if (at.length !== 2) return;
  console.log(`[Archive] CONFLICT acct=${row.accountId.slice(0, 12)}… idx=${row.index} — publishing evidence`);
  publishConflict?.(row.network, row.shard, at[0]!.block, row.block);
}

/** One network's archive on disk (append-log.ts): what is not written yet, and whether the file is to go first. */
interface DiskArchive { log: AppendLog; unsaved: EngineRow[]; wiped: boolean }
const disk = new Map<string, DiskArchive>(Object.entries(ENGINE_BLOCKS_FILES).map(([n, file]) => [n, { log: new AppendLog(file), unsaved: [], wiped: false }]));

/**
 * As many of `blocks` as one body holds, each `u32 BE length | block` (block-codec.ts). Every other row field is
 * derived from the block on load, so a row can never disagree with its block.
 */
export function encodeRecords(blocks: readonly Uint8Array[]): { body: Uint8Array; count: number } {
  let count = 0, size = 0;
  while (count < blocks.length && size + 4 + blocks[count]!.length <= MAX_BODY) size += 4 + blocks[count++]!.length;
  const body = new Uint8Array(size), view = new DataView(body.buffer);
  let o = 0;
  for (const b of blocks.slice(0, count)) { view.setUint32(o, b.length); body.set(b, o + 4); o += 4 + b.length; }
  return { body, count };
}

/** The blocks of one body. Its hash held, so one that does not fit was written by other software: it throws. */
export function decodeRecords(body: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [], view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  for (let o = 0; o < body.length;) {
    const start = o + 4, end = start <= body.length ? start + view.getUint32(o) : Infinity;
    if (end > body.length) throw new Error('a record is cut short');
    out.push(body.slice(start, end));
    o = end;
  }
  return out;
}

/** A verified block as the row the store files: every field from the block itself. */
function rowOf(block: Block, bytes: Uint8Array, network: string): EngineRow {
  return {
    hash: block.hash, accountId: block.accountId, index: block.index, shard: block.shard, network, block: bytes,
    type: block.type, recipient: block.recipient, sourceHash: block.sourceHash,
    // A mint naming an id that is not its own mints nothing: filed under none, it cannot squat on `/token`.
    tokenId: block.type === 'nft-mint' && !mintsItsToken(block) ? undefined : block.tokenId,
  };
}

/**
 * Both files whole, then their blocks in the order they came. Damage, or a block this version cannot decode or that is not
 * what its hash says (the file's own hash held, so the software is wrong), stops the relay with the file untouched (S61).
 * Signatures are not checked again: each was before it was appended, and who can write this file can read the relay's keys. A block today's
 * admission refuses, which a changed attester set does to honest ones, is left out and stays in the file.
 */
export async function loadEngineBlocks() {
  if (await fs.access(OLD_ENGINE_BLOCKS_FILE).then(() => true, () => false)) {
    console.warn(`[Archive] ${OLD_ENGINE_BLOCKS_FILE} is of an older version and is not read: delete it`);
  }
  const read: [string, DiskArchive, Uint8Array[]][] = [];
  for (const [network, d] of disk) {
    const blocks: Uint8Array[] = [];
    await d.log.read(body => { for (const b of decodeRecords(body)) blocks.push(b); });
    read.push([network, d, blocks]);
  }
  let refused = 0, seen = 0;
  for (const [network, d, blocks] of read) {
    d.unsaved = []; d.wiped = false;   // what the disk holds is what there is
    const open = admissionPolicy(network), policy = checkpointPolicyFrom(open);
    for (const bytes of blocks) {
      // The port is held meanwhile: whoever calls is hung up on now, not left waiting until the last block is read.
      if (++seen % 64 === 0) await new Promise(next => setImmediate(next));
      let block: Block | undefined;
      try { block = decodeBlock(bytes); } catch { /* said below */ }
      if (!block || computeContentHash(block) !== block.hash || !wellFormedForArchive(block)) {
        throw new Error(`${d.log.file} holds a block this version cannot read: start the version that wrote it, or move the file away to start without it. Nothing was changed`);
      }
      // One bad row never stops the rows after it: a stranger's block that trips a rule must not keep a relay from starting.
      try {
        if (!admissibleOpen(block, network)) { refused++; continue; }
        const row = rowOf(block, bytes, network);
        engineBlockStore.put(row);
        announceFork(row);
        archiveVersion++;
        noteArchivedBlock(network, block, engineBlockStore, policy);
        notePotBlock(network, block, policy);
        noteJudgedOpen(network, block, open);
        noteFirstArchived(block, network);
        if (block.index === 0) noteOpenArchived(network, block.accountId);
      } catch { refused++; }
    }
  }
  console.log(`[Archive] Loaded ${engineBlockStore.size} engine block(s)${refused ? ` (${refused} refused by today's rules, kept in the file)` : ''}`);
}

/** Appends what was waiting at the call, one flush per body. What could not be written waits for the next save. */
async function writeUnsaved(d: DiskArchive): Promise<void> {
  let left = d.unsaved.length;
  while (d.wiped || left > 0) {
    if (d.wiped) {
      d.wiped = false;   // before the wait: a second wipe during it sets it again
      try { await d.log.remove(); } catch (e) { d.wiped = true; throw e; }
      left = d.unsaved.length;
      continue;
    }
    const rows = d.unsaved;   // a wipe during the append puts another list in its place
    const { body, count } = encodeRecords(rows.map(r => r.block));
    await d.log.append(body);
    rows.splice(0, count);
    left -= count;
  }
}

/** Resolves once every block archived before the call is on disk; rejects when it could not be written. */
export const saveEngineBlocks = oneAtATime(async () => {
  // Both done before it ends, one failed or not: the next save must not meet an append still under way.
  for (const r of await Promise.allSettled([...disk.values()].map(writeUnsaved))) if (r.status === 'rejected') throw r.reason;
});

/** Archive one block from its binary encoding (gossip or backfill). */
export function archiveEngineBlock(bytes: Uint8Array, network: string, now = Date.now()) {
  const onDisk = disk.get(network);   // `network` may come from a topic: there are two, whatever a stranger writes there
  if (!ARCHIVE_ENABLED || !onDisk || !bytes?.length) return;
  let block;
  try { block = decodeBlock(bytes); } catch { return; }
  if (!verifyBlock(block) || !wellFormedForArchive(block)) return;
  if (engineBlockStore.byHash(network, block.hash)) return;
  if (!admissibleOpen(block, network)) return;
  // T2 at first sight only — loadEngineBlocks never applies it, so a reload
  // cannot drop what was admitted. A far-future block would otherwise be
  // served to every asker as current history.
  if (!deferredBlocks.admit({ hash: `${network}:${block.hash}`, timestamp: block.timestamp, bytes, network }, now)) return;
  // A copy: `bytes` may be a view into a larger gossip message.
  const row = rowOf(block, bytes.slice(), network);
  engineBlockStore.put(row);
  onDisk.unsaved.push(row);
  announceFork(row);
  archiveVersion++;
  const policy = checkpointPolicyFrom(admissionPolicy(network));
  notePotBlock(network, block, policy);
  noteJudgedOpen(network, block, admissionPolicy(network));
  noteArchivedBlock(network, block, engineBlockStore, policy, now);   // D21 referee: first sight of a send, its recipient's claim
  noteFirstArchived(block, network);
  // Settle on the DATA arriving, never a peer's acknowledgement.
  backfill.settle(`${network}:${block.accountId}`);
  // The account exists — its face slot is now held for good (face-slots.ts).
  if (block.index === 0) {
    pendingFaceUses.delete(`${network}:${block.accountId}`);
    noteOpenArchived(network, block.accountId);
    admitPendingAccount(network, block.accountId);   // its directory record may have won the race (S40 (c))
  }
  dlog(`[Archive] Stored ${block.type} acct=${block.accountId.slice(0, 12)}… idx=${block.index} shard=${block.shard}`);
}

/** Archive the T2-deferred blocks that have come due (a timer in server.ts). */
export function releaseDeferredEngineBlocks(now = Date.now()) {
  for (const d of deferredBlocks.takeDue(now)) archiveEngineBlock(d.bytes, d.network, now);
}

/** Held, not yet archived (tests, diagnostics). */
export function deferredEngineBlockCount(): number { return deferredBlocks.size; }

/** Wipe: the archive (its indexes go with it); the next save takes its file away. */
export function clearEngineBlocks(network?: string) {
  // Refilled, not deleted from: a chain taken out block by block has its head looked for again each time.
  const kept = network === undefined ? [] : [...engineBlockStore.values()].filter(r => r.network !== network);
  engineBlockStore.clear(); archiveVersion++;
  for (const [n, d] of disk) if (network === undefined || n === network) { d.unsaved = []; d.wiped = true; }
  for (const r of kept) engineBlockStore.put(r);
  forgetNetwork(network, subsByParent, openedOn, mainOfSub);
  deferredBlocks.drop(b => network === undefined || b.network === network);
}
