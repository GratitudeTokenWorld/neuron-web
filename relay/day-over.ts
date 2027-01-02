/**
 * When this relay may close yesterday: one answer for all that do it once and for good (the count of the checks, the passes written down, the signed statement,
 * who gives enough). One that came back must first hear again what checkers could not tell it: a statement signed without those results costs their holders the day at every relay.
 */
import { dayOf } from '../src/engine/content/checker-draw.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';

export const HOUR_MS = STORAGE_EPOCH_MS / 24;
/** A checker tells again each hour, a quarter more at most (custody.ts → `pollIntervalMs`), and the day's ring must be made anew first. */
const TOLD_AGAIN_MS = 1.5 * HOUR_MS;
/** One that starts over and over closes the day all the same, before the next begins. Not at noon: who came back at one would hear nobody. */
const LATEST_MS = STORAGE_EPOCH_MS - TOLD_AGAIN_MS;

let startedAt = Date.now();
/** For tests. */
export function setStartedAt(at: number): void { startedAt = at; }

/** `after`: for what reads what the others closed, so much later than they. */
export function mayCloseYesterday(now: number, after = 0): boolean {
  const then = now - after, ofDay = then - dayOf(now) * STORAGE_EPOCH_MS;
  return ofDay >= HOUR_MS && (then - startedAt >= TOLD_AGAIN_MS || ofDay >= LATEST_MS);
}
