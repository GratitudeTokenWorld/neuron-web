/**
 * When a send is too old — or too new — for a receive to be credited by it
 * (chain retention step 3; ARCHITECTURE §4.6 → *Pruning*, SCREENING §29).
 *
 * Why it exists: once a holder drops an old receive it no longer knows that
 * chain claimed the send, so the chain can write a SECOND receive of it and any
 * holder or G2 packet that still has the send (an unpruned mirror) would back
 * it. The rule below makes that second receive dead on every holder, pruned or
 * not, from facts both hold: the receive's own chain and the send's timestamp.
 *
 * Time is read where it cannot be chosen by the party it binds. A checkpoint's
 * timestamp lies inside k cosigners' ≤ 15-min windows (T6), so it is about real
 * time; T1 then orders every later block of that chain after it. Only the
 * PERMANENT checkpoints are used — the first of each period, which no holder
 * ever drops (D20) — so a pruned and an unpruned holder read the same anchors.
 *
 * For a receive r of a send s, with `before` / `after` the permanent
 * checkpoints nearest r on r's own chain:
 *  - STALE: `before` ≥ s.timestamp + retention − slack. r was written at least
 *    a whole retention after s was dated; never credited.
 *  - ACAUSAL: `after` < s.timestamp − slack. r was written before s's date
 *    (a future-dated send honest nodes could not yet have admitted, T2);
 *    never credited. Without it a send dated years ahead would keep its
 *    receive droppable-then-repeatable inside the window.
 * `pruning.ts` drops a receive only once a permanent checkpoint is a whole
 * retention after r's `after`; a credited r has s.timestamp ≤ after + slack, so
 * any later receive of s sits behind a checkpoint ≥ s.timestamp + retention −
 * slack: STALE. The two rules and the drop rule share one slack for that reason.
 *
 * Both facts are fixed once the blocks exist (static, D16 stratum 1), so
 * every replay order reaches the same credits. An honest receive is touched by
 * neither: its send is admitted at most MAX_FUTURE_SKEW_MS early (T2) and a
 * checkpoint after it is dated by its cosigners, never earlier.
 */

import type { Block } from './block.js';
import { MAX_ATTESTATION_TTL_MS } from './attestation.js';
import { MAX_FUTURE_SKEW_MS } from './timestamps.js';
import { periodOf, type CheckpointPolicy } from './checkpoint.js';

/** T2's admission skew plus one cosigner window (T6): what separates two honest clocks at most. */
export const SOURCE_DATE_SLACK_MS = MAX_FUTURE_SKEW_MS + MAX_ATTESTATION_TTL_MS;

export type RetentionClock = Pick<CheckpointPolicy, 'periodMs' | 'retentionPeriods'>;
export const retentionMs = (c: RetentionClock): number => c.periodMs * c.retentionPeriods;

/** A checkpoint kept forever: the first of its period on its chain. */
export interface PermanentCheckpoint { index: number; timestamp: number }

/**
 * Is a checkpoint dated `timestamp`, joining a chain opened at `openTs` whose
 * latest permanent checkpoint is `last`, itself permanent? Periods run on the
 * chain's own open (checkpoint.ts → periodOf); timestamps are T1-monotone, so
 * "first of its period" is "in a later period than the last permanent one".
 */
export function isPermanentCheckpoint(timestamp: number, openTs: number, last: PermanentCheckpoint | undefined, periodMs: number): boolean {
  return !last || periodOf(timestamp, openTs, periodMs) > periodOf(last.timestamp, openTs, periodMs);
}

/** The permanent checkpoints of a chain (genesis first; gaps allowed — a pruned chain keeps every one of them). */
export function permanentCheckpoints(chain: readonly Block[], periodMs: number): PermanentCheckpoint[] {
  const out: PermanentCheckpoint[] = [];
  const openTs = chain[0]?.timestamp ?? 0;
  for (const b of chain) {
    if (b.type !== 'checkpoint') continue;
    if (isPermanentCheckpoint(b.timestamp, openTs, out[out.length - 1], periodMs)) out.push({ index: b.index, timestamp: b.timestamp });
  }
  return out;
}

/** Position in `permanent` (ascending) of the first checkpoint at an index above `index`. */
export function firstPermanentAfter(permanent: readonly PermanentCheckpoint[], index: number): number {
  let lo = 0, hi = permanent.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (permanent[mid]!.index > index) hi = mid; else lo = mid + 1;
  }
  return lo;
}

/** The timestamps of the permanent checkpoints nearest a block at `index`: the latest below it, the first above. */
export function anchorsAround(permanent: readonly PermanentCheckpoint[], index: number): { before?: number; after?: number } {
  const i = firstPermanentAfter(permanent, index);
  // A checkpoint AT `index` is the block itself, never its own anchor.
  const below = i > 0 && permanent[i - 1]!.index === index ? i - 2 : i - 1;
  return { before: permanent[below]?.timestamp, after: permanent[i]?.timestamp };
}

/** Why a receive anchored at `anchors` can never be credited by a send dated `sendTs`, if it cannot. */
export function sourceDatedOut(
  sendTs: number, anchors: { before?: number; after?: number }, clock: RetentionClock,
): 'stale' | 'acausal' | undefined {
  if (anchors.before !== undefined && anchors.before >= sendTs + retentionMs(clock) - SOURCE_DATE_SLACK_MS) return 'stale';
  if (anchors.after !== undefined && anchors.after < sendTs - SOURCE_DATE_SLACK_MS) return 'acausal';
  return undefined;
}
