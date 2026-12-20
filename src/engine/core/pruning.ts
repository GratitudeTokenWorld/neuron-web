/**
 * Chain retention step 3 — WHICH blocks of one account's own chain a holder
 * may drop (DECISIONS.md → *Pruning*, D20). The selection only: no store
 * deletes anything yet, because every store replays chains genesis-forward
 * and a gap truncates them (ARCHITECTURE §4.6 → *Pruning*: what deletion
 * still needs). Pure and deterministic in the chain plus the holder's own
 * resolution view, so two holders with the same evidence drop the same set.
 *
 * The rule as decided:
 * - only payments (`send`, `receive`) are ever dropped; open, sub-open,
 *   update, NFT, storage, recall, sub-revoke and checkpoint blocks are kept;
 * - a payment is dropped only once it is RESOLVED — a send claimed, recalled
 *   or pooled (D21); a receive whose credit is released, or whose source was
 *   voided (pending forever, D21 stratum 2) — and only once the chain holds a
 *   checkpoint dated ≥ `retention` periods after it (the account's OWN clock,
 *   T3) that covers it (its index is below the checkpoint's);
 * - of the checkpoints, the first of each period is kept forever; a later one
 *   in the same period is dropped under the payment rule (D20).
 * Never dropped whatever the rule says: the genesis, the head, the latest
 * checkpoint and its parent (a G2 packet's anchor and `anchorParent`).
 */

import type { Block } from './block.js';
import { PAYMENT_RETENTION_PERIODS, checkpointPeriodMs, periodOf } from './checkpoint.js';

/** What the holder knows about payments it may drop: its own replay's view (static facts only). */
export interface ResolutionView {
  /** The send was claimed (a held receive of it), recalled or pooled. */
  sendResolved(sendHash: string): boolean;
  /** The receive's credit is released, or its source was voided (it can never release). */
  receiveSettled(receiveHash: string): boolean;
}

export interface PrunePlan {
  /** Chain indices a holder may drop, ascending. */
  drop: number[];
  /** Checkpoints kept forever: the first of each period, by index. */
  permanentCheckpoints: number[];
  /** Payments old enough to drop but still unresolved (kept; a finding if it ever grows). */
  heldBack: number[];
}

const PAYMENT = new Set<Block['type']>(['send', 'receive']);

/**
 * `chain` is one account's held chain, genesis first and index-contiguous
 * (chain[i].index === i). `periodMs` and `retention` default to the decided
 * values (a year, 10 periods); dev runs pass the fast clock's hour.
 */
export function prunePlan(
  chain: readonly Block[], view: ResolutionView,
  periodMs = checkpointPeriodMs(), retention = PAYMENT_RETENTION_PERIODS,
): PrunePlan {
  const empty: PrunePlan = { drop: [], permanentCheckpoints: [], heldBack: [] };
  if (chain.length < 2) return empty;
  for (let i = 0; i < chain.length; i++) if (chain[i]!.index !== i) return empty;   // not ours to judge: a gap already
  const openTs = chain[0]!.timestamp;
  const period = (b: Block) => periodOf(b.timestamp, openTs, periodMs);

  // Each period's first checkpoint is permanent; the latest covering checkpoint
  // in period ≥ p + retention is what lets a period-p payment go.
  const permanent: number[] = [];
  const seenPeriod = new Set<number>();
  let latestCheckpoint = -1;
  for (const b of chain) {
    if (b.type !== 'checkpoint') continue;
    latestCheckpoint = b.index;
    const p = period(b);
    if (!seenPeriod.has(p)) { seenPeriod.add(p); permanent.push(b.index); }
  }
  if (latestCheckpoint < 0) return empty;

  // For each index, the highest checkpoint period at or after it: a payment
  // at i is old enough iff some checkpoint at index > i is ≥ retention periods later.
  const laterCheckpointPeriod = new Array<number>(chain.length).fill(-1);
  let best = -1;
  for (let i = chain.length - 1; i >= 0; i--) {
    laterCheckpointPeriod[i] = best;
    const b = chain[i]!;
    if (b.type === 'checkpoint') best = Math.max(best, period(b));
  }

  const keep = new Set<number>([0, chain.length - 1, latestCheckpoint, latestCheckpoint - 1]);
  const permanentSet = new Set(permanent);
  const drop: number[] = [];
  const heldBack: number[] = [];
  for (let i = 1; i < chain.length; i++) {
    if (keep.has(i)) continue;
    const b = chain[i]!;
    const isCheckpoint = b.type === 'checkpoint';
    if (!PAYMENT.has(b.type) && !isCheckpoint) continue;
    if (isCheckpoint && permanentSet.has(i)) continue;
    if (laterCheckpointPeriod[i]! < period(b) + retention) continue;
    if (isCheckpoint) { drop.push(i); continue; }
    const resolved = b.type === 'send' ? view.sendResolved(b.hash) : view.receiveSettled(b.hash);
    (resolved ? drop : heldBack).push(i);
  }
  return { drop, permanentCheckpoints: permanent, heldBack };
}
