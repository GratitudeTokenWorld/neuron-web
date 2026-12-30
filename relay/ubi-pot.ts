/**
 * The UBI pot's table (engine/core/ubi.ts → PotTable, ARCHITECTURE §4.6
 * prerequisite 9) as this relay keeps it: fed by every archived attested open
 * and every checkpoint k cosigners signed, persisted, so the share a cosigner
 * states does not depend on blocks that may one day be pruned.
 *
 * What it admits is a fact of the record, never of this relay's own replay: a
 * fork or an arrival order that differs between two cosigners would make them
 * state two shares, and no checkpoint claiming one would find k signatures.
 */
import { promises as fs } from 'fs';
import type { Block } from '../src/engine/core/block.js';
import { checkpointFromHex, cosignedStatement, D21_DEFAULTS, type CheckpointPolicy } from '../src/engine/core/checkpoint.js';
import { PotTable, type PotEvents, type PotTableJson } from '../src/engine/core/ubi.js';
import { UBI_POT_FILE } from './config.js';
import { durableSaver } from './persist.js';
import { forgetNetwork } from './network-keys.js';

/** network → its table: two at most (networkParam); emptied by a wipe. */
const tables = new Map<string, PotTable>();
const saver = durableSaver(UBI_POT_FILE, () => JSON.stringify([...tables].map(([n, t]) => [n, t.toJSON()])));

const tableOf = (network: string): PotTable => {
  let t = tables.get(network);
  if (!t) tables.set(network, t = new PotTable(D21_DEFAULTS));
  return t;
};

/** An admitted, archived block (archiveEngineBlock, loadEngineBlocks). Idempotent; any order. */
export function notePotBlock(network: string, block: Block, policy: CheckpointPolicy): void {
  if (block.type === 'open') {
    if (tableOf(network).noteOpen(block.accountId, block.timestamp)) saver.mark();
  } else if (block.type === 'checkpoint') {
    // Most checkpoints of a young network claim and pool nothing: two signature checks saved each.
    try { const s = checkpointFromHex(block.checkpoint).statement; if (!s.ubiThrough && !s.pooled.length) return; } catch { return; }
    const s = cosignedStatement(block, block.accountId, policy);
    if (typeof s !== 'string' && tableOf(network).noteCheckpoint(s, block.timestamp)) saver.mark();
  }
}

export function potEventsOf(network: string): PotEvents { return tableOf(network).events(); }

export async function loadUbiPot(file = UBI_POT_FILE): Promise<void> {
  let raw: string;
  try { raw = await fs.readFile(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;   // none yet: the archive load fills it
    throw e;
  }
  // Unreadable = refuse to start: an empty table states a wrong share once anything is pruned. While
  // nothing is, deleting the file is the repair (it re-fills from the archive).
  for (const [n, t] of JSON.parse(raw) as [string, PotTableJson][]) tables.set(n, PotTable.fromJSON(t, D21_DEFAULTS));
}

/** Resolves once every record noted so far is on disk. A pruning step must await it before it drops a checkpoint. */
export function saveUbiPot(file = UBI_POT_FILE): Promise<void> { return saver.save(file); }

/** Wipe (generation bump), and tests. */
export function clearUbiPot(network?: string): void { forgetNetwork(network, tables); saver.mark(); }
