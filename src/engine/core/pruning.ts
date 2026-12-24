/**
 * Chain retention step 3 — WHICH blocks of one account's own chain a holder
 * may drop (DECISIONS.md → *Pruning*, D20). The selection only: no store
 * deletes anything yet, because every store replays chains genesis-forward
 * and a gap truncates them (ARCHITECTURE §4.6 → *Pruning*: what deletion
 * still needs). Pure and deterministic in the chain plus the holder's own
 * resolution view, so two holders with the same evidence drop the same set.
 *
 * The rule:
 * - only payments (`send`, `receive`), superseded checkpoints and superseded
 *   provider settles are ever dropped; open, sub-open, update, NFT, the other
 *   storage blocks, recall and sub-revoke blocks are kept;
 * - of the checkpoints, the first of each period is PERMANENT (D20); a later
 *   one in the same period is dropped under the age rule;
 * - AGE is read on cosigner-dated blocks only (T3 — a payment's own timestamp
 *   is its signer's to choose): a block is old enough once the chain's latest
 *   permanent checkpoint is a whole retention after the FIRST permanent
 *   checkpoint that follows the block. Two real instants bracket the block, so
 *   back-dating it buys nothing;
 * - a send goes only once RESOLVED (claimed, recalled or pooled — D21);
 * - a receive goes only once its credit is RELEASED, and never while the chain
 *   holds another receive of the same send below the checkpoint that makes it
 *   old enough. Together with `stale-source.ts` this is what keeps "a send
 *   credits once" true after the receive is gone: any later receive of that
 *   send sits behind that checkpoint and is stale on every holder. A receive
 *   whose credit never released is kept — it still counts in `pending`.
 * - a `storage-settle` (decided 2026-12-21) goes only once every per-reader
 *   baseline it set is carried by a LATER KEPT settle. A settle pays
 *   `bytesTotal − baseline` on cumulative reader receipts, and the baselines
 *   exist nowhere but in the settles: drop one that still holds a reader's
 *   latest total and the same receipts — or that reader's next one — pay
 *   again on the pruned holder and are refused on the unpruned one
 *   (content/settle-pruning.test.ts). Summarising them in the checkpoint
 *   instead needs the whole map committed there: a format change, undecided.
 * Never dropped whatever the rule says: the genesis, the head, the latest
 * checkpoint and its parent (a G2 packet's anchor and `anchorParent`), and
 * the latest settle.
 *
 * ⚠ `dropSends` is reported apart from `drop`. A receive kept after its send
 * is gone stays credited only if a checkpoint of ITS chain covers it (D27,
 * ledger/engine/pending-credits.ts → isBaked); a claim not covered yet goes
 * back to pending on reload. So before a store acts on `dropSends`,
 * `sendResolved` must mean "claimed and covered there" (§4.6, prerequisite 6).
 */

import type { Block } from './block.js';
import { PAYMENT_RETENTION_PERIODS, checkpointPeriodMs } from './checkpoint.js';
import { firstPermanentAfter, permanentCheckpoints } from './stale-source.js';

/** What the holder knows about payments it may drop: its own replay's view (static facts only). */
export interface ResolutionView {
  /** The send was claimed (its recipient's held receive), recalled or pooled. */
  sendResolved(sendHash: string): boolean;
  /** The receive's credit is released here: its source was shown and nothing voids it. */
  receiveReleased(receiveHash: string): boolean;
  /**
   * The per-reader baselines a settle block moved (content/provider-ledger.ts →
   * `settleBaselines`). Absent: no settle is ever dropped.
   */
  settleBaselines?(settle: Block): ReadonlyArray<readonly [reader: string, bytesTotal: number]>;
}

export interface PrunePlan {
  /** Receives, superseded checkpoints and superseded settles a holder may drop, by chain index, ascending. */
  drop: number[];
  /** Settles old enough to drop that still carry some reader's latest baseline (kept). */
  heldSettles: number[];
  /** Resolved sends old enough to drop — only once credits are baked at checkpoints (see the header). */
  dropSends: number[];
  /** Checkpoints kept forever: the first of each period, by index. */
  permanentCheckpoints: number[];
  /** Payments old enough to drop but unresolved, unreleased or repeated (kept; a finding if it ever grows). */
  heldBack: number[];
}

/**
 * `chain` is one account's held chain, genesis first and index-contiguous
 * (chain[i].index === i). `periodMs` and `retention` default to the decided
 * values (a year, 10 periods); dev runs pass the fast clock's hour.
 */
export function prunePlan(
  chain: readonly Block[], view: ResolutionView,
  periodMs = checkpointPeriodMs(), retention = PAYMENT_RETENTION_PERIODS,
): PrunePlan {
  const empty: PrunePlan = { drop: [], dropSends: [], permanentCheckpoints: [], heldBack: [], heldSettles: [] };
  if (chain.length < 2) return empty;
  for (let i = 0; i < chain.length; i++) if (chain[i]!.index !== i) return empty;   // not ours to judge: a gap already

  const permanent = permanentCheckpoints(chain, periodMs);
  if (!permanent.length) return empty;
  const permanentSet = new Set(permanent.map(p => p.index));
  const newest = permanent[permanent.length - 1]!.timestamp;
  const horizon = retention * periodMs;
  let latestCheckpoint = -1;
  /** sourceHash → indices of the chain's receives naming it. */
  const receivesOf = new Map<string, number[]>();
  for (const b of chain) {
    if (b.type === 'checkpoint') latestCheckpoint = b.index;
    else if (b.type === 'receive' && b.sourceHash) {
      const at = receivesOf.get(b.sourceHash);
      if (at) at.push(b.index); else receivesOf.set(b.sourceHash, [b.index]);
    }
  }

  const keep = new Set<number>([0, chain.length - 1, latestCheckpoint, latestCheckpoint - 1]);
  // Bracketed by two cosigner-dated instants: the first permanent checkpoint after it, and one a retention later.
  const oldEnough = (i: number): boolean => {
    const after = firstPermanentAfter(permanent, i);
    return after < permanent.length && newest - permanent[after]!.timestamp >= horizon;
  };
  const plan: PrunePlan = { drop: [], dropSends: [], permanentCheckpoints: permanent.map(p => p.index), heldBack: [], heldSettles: [] };

  // Settles, newest first: one goes only if every baseline it set is carried by a settle kept after it.
  const settleGoes = new Set<number>();
  if (view.settleBaselines) {
    const carried = new Map<string, number>();
    let latest = true;
    for (let i = chain.length - 1; i >= 1; i--) {
      const b = chain[i]!;
      if (b.type !== 'storage-settle') continue;
      const set = view.settleBaselines(b);
      const superseded = set.every(([reader, total]) => (carried.get(reader) ?? -1) >= total);
      if (!latest && !keep.has(i) && oldEnough(i)) {
        if (superseded) { settleGoes.add(i); continue; }
        plan.heldSettles.push(i);
      }
      latest = false;
      for (const [reader, total] of set) if (total > (carried.get(reader) ?? -1)) carried.set(reader, total);
    }
    plan.heldSettles.reverse();
  }

  for (let i = 1; i < chain.length; i++) {
    if (keep.has(i)) continue;
    const b = chain[i]!;
    if (settleGoes.has(i)) { plan.drop.push(i); continue; }
    const isCheckpoint = b.type === 'checkpoint';
    if (b.type !== 'send' && b.type !== 'receive' && !isCheckpoint) continue;
    if (isCheckpoint && permanentSet.has(i)) continue;
    if (!oldEnough(i)) continue;
    const after = firstPermanentAfter(permanent, i);
    if (isCheckpoint) { plan.drop.push(i); continue; }
    if (b.type === 'send') { (view.sendResolved(b.hash) ? plan.dropSends : plan.heldBack).push(i); continue; }
    // The first permanent checkpoint a whole retention later: receives of this send above it are stale everywhere.
    let closes = after;
    while (permanent[closes]!.timestamp - permanent[after]!.timestamp < horizon) closes++;
    const repeated = (receivesOf.get(b.sourceHash ?? '') ?? []).some(j => j !== i && j < permanent[closes]!.index);
    (view.receiveReleased(b.hash) && !repeated ? plan.drop : plan.heldBack).push(i);
  }
  return plan;
}
