import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, realpathSync, statSync, writeSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { syncDir } from './journal.js';

/**
 * "This key has published a block", kept OUTSIDE the data directory it guards: a directory lost, unmounted or
 * restored from a copy made before the first publish then reads as a chain gone missing (head-check.ts → 'missing'),
 * never as a fresh key. On disk before the key's first block exists; never removed.
 */

const MARKER = 'neuron-marks';

/**
 * Refuses a mark directory inside (or equal to) the data directory, or one without its marker file unless `init`:
 * an unmounted volume's mount point is an empty directory, and must not read as "never published".
 */
export function checkMarkDir(markDir: string, dataDir: string, init: boolean): void {
  const real = (p: string) => { const abs = resolve(p); return existsSync(abs) ? realpathSync(abs) : abs; };
  const rel = relative(real(dataDir), real(markDir));
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error(`${markDir} is inside the data directory it guards: not started`);
  if (init) mkdirSync(markDir, { recursive: true, mode: 0o700 });
  else if (!existsSync(markDir)) throw new Error(`${markDir} does not exist (a volume not mounted?): not started`);
  if (existsSync(join(markDir, MARKER))) return;
  if (!init) throw new Error(`${markDir} is not a mark directory (no ${MARKER} file; a volume not mounted?): not started`);
  const fd = openSync(join(markDir, MARKER), 'w', 0o600);
  try { writeSync(fd, 'neuron mark directory\n'); fsyncSync(fd); } finally { closeSync(fd); }
  syncDir(markDir);
}

const markPath = (markDir: string, network: string, pub: string) => join(markDir, `published-${network}-${pub}`);

/** Throws when the mark cannot be read: an unreadable mark is not an absent one. */
export function hasPublished(markDir: string, network: string, pub: string): boolean {
  try { return statSync(markPath(markDir, network, pub)).isFile(); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/** Durable when it returns (file and directory entry synced), or throws. */
export function markPublished(markDir: string, network: string, pub: string): void {
  if (hasPublished(markDir, network, pub)) return;
  const fd = openSync(markPath(markDir, network, pub), 'wx', 0o600);
  try { writeSync(fd, `${pub}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  syncDir(markDir);
}
