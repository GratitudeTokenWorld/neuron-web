/**
 * What this relay cosigned about a storer's lock and has not seen on its chain (content/escrow.ts `closedOn`). A storer could else keep a checkpoint that
 * takes its lock back, let a close pay the same days from the lock it empties, and show it then. Written to disk before the
 * cosignature leaves. An entry is of account while the chain's head is the block it was signed over: any later block there, that checkpoint or
 * another, ends it. One entry per storer at most; a wipe clears all.
 */
import { promises as fs } from 'fs';
import { MAX_ATTESTATION_TTL_MS } from '../src/engine/core/attestation.js';
import type { Lock } from '../src/engine/content/escrow.js';
import { UNSEEN_LOCKS_FILE } from './config.js';
import { durableSaver } from './persist.js';
import { forgetNetwork } from './network-keys.js';

/** Different statements over one head: one a day while another relay is down and none can be written. ASSUMED. */
export const MAX_UNSEEN = 120;
/** After one device got a signature, another of the same account waits until that can no longer be written: both would write, and a forked chain is frozen. */
export const OTHER_DEVICE_WAIT_MS = MAX_ATTESTATION_TTL_MS;

interface Unseen { through: number; locks: Lock[] }
const table = new Map<string, Unseen>();
/** Who was last answered over which head; gone after the wait. */
const askers = new Map<string, { through: number; from: string; at: number }>();
const saver = durableSaver(UNSEEN_LOCKS_FILE, () => JSON.stringify([...table].map(([k, u]) => [k, u.through, u.locks.map(l => [String(l.locked), l.bytes, l.day])])));
const key = (network: string, pub: string) => `${network}:${pub}`;

/** May `from` be answered over head `through` now? */
export function mayAsk(network: string, pub: string, through: number, from: string, now: number): boolean {
  for (const [k, a] of askers) { if (now - a.at < OTHER_DEVICE_WAIT_MS) break; askers.delete(k); }   // oldest first: re-set on every answer
  const k = key(network, pub), a = askers.get(k);
  return !(a && a.through === through && a.from !== from);
}
/** It was given a signature. */
export function noteAnswered(network: string, pub: string, through: number, from: string, now: number): void {
  askers.delete(key(network, pub));
  askers.set(key(network, pub), { through, from, at: now });
}

/** About to be cosigned over `through`. False: too many already, so nothing may be signed. */
export function noteUnseen(network: string, pub: string, through: number, lock: Lock): boolean {
  const k = key(network, pub), had = table.get(k), u = had?.through === through ? had : { through, locks: [] };
  if (u.locks.some(l => l.locked === lock.locked && l.bytes === lock.bytes && l.day === lock.day)) return true;
  if (u.locks.length >= MAX_UNSEEN) return false;
  u.locks.push(lock);
  table.set(k, u);
  saver.mark();
  return true;
}

/** The locks signed over `head` and not seen since. */
export function unseenLocks(network: string, pub: string, head: number): readonly Lock[] {
  const u = table.get(key(network, pub));
  return u && u.through === head ? u.locks : [];
}

/** Drop what the chains have moved past. `headOf`: this relay's archived head. */
export function sweepUnseen(headOf: (network: string, pub: string) => number): void {
  for (const [k, u] of table) {
    const at = k.indexOf(':');
    if (headOf(k.slice(0, at), k.slice(at + 1)) > u.through) { table.delete(k); saver.mark(); }
  }
}

export async function loadUnseen(file = UNSEEN_LOCKS_FILE): Promise<void> {
  let raw: string;
  try { raw = await fs.readFile(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  // Unreadable = refuse to start: a forgotten one could be paid twice.
  for (const [k, through, locks] of JSON.parse(raw) as [string, number, [string, number, number][]][]) {
    if (typeof k !== 'string' || !Number.isSafeInteger(through)) throw new Error('unseen locks: malformed');
    table.set(k, { through, locks: locks.map(([locked, bytes, day]) => {
      if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(day)) throw new Error('unseen locks: malformed');
      return { locked: BigInt(locked), bytes, day };
    }) });
  }
}

/** Resolves once everything noted so far is on disk; rejects if it could not be. */
export function saveUnseen(file = UNSEEN_LOCKS_FILE): Promise<void> { return saver.save(file); }
/** Wipe (generation bump), and tests. */
export function clearUnseen(network?: string): void { forgetNetwork(network, table, askers); saver.mark(); }
