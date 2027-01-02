/**
 * Drop content whose owner has withdrawn it. A delete is one fire-and-forget
 * gossip message (SCREENING.md §7), so a holder that missed it would keep the
 * bytes forever; instead archives keep signed tombstones (`tombstoneRetainMs()`)
 * and holders converge. Cost is bounded by recent deletions, not CIDs held.
 * ⚠ Every tombstone is verified, must come from the CID's provable owner, and
 * deletes only what that owner's gossip delete could — this drives destruction
 * on a holder.
 *
 * The store, the archive queries and the full-check clock are injected so the
 * decision is testable without a browser.
 */
import { MAX_OFFLINE_MS } from '../../engine/content/provider-ledger';
import { newestVerifiedFor, ranksAt, verifiedWithdrawals, type FileRecord } from '../../engine/content/file-index';

/** Key-value key: when this device last checked every held CID for a withdrawal. */
export const WITHDRAWAL_FULL_CHECK_KEY = 'neuronchain_withdrawal_full_check';

/** Concurrent per-CID queries during a full check. */
export const FULL_CHECK_CONCURRENCY = 4;

/** The recent page: the newest tombstones network-wide. */
export const RECENT_WITHDRAWALS_LIMIT = 200;

/** Per-CID record cap during a full check. */
export const PER_CID_RECORD_LIMIT = 50;

/**
 * The recent page holds only the 200 newest tombstones network-wide, so after a
 * gap longer than a lease ours may have scrolled off it: then ask per held CID
 * (own data only), and fall back to the page between gaps.
 */
export function isFullCheckDue(lastFull: number, now: number, gapMs = MAX_OFFLINE_MS): boolean {
  return now - lastFull > gapMs;
}

/** Thrown when no archive answered a query — distinct from "answered with no records". */
export class NoArchiveAnswered extends Error {
  constructor() { super('no archive answered'); this.name = 'NoArchiveAnswered'; }
}

/**
 * The records of an archive query that never throws (`fetchFileRecords`: a
 * down relay is just absent), or a throw when NO base answered. Without this
 * an all-relays-down full check returned empty for every CID, counted every
 * CID as answered and recorded itself complete — skipping the per-CID check for
 * the next MAX_OFFLINE_MS while having learned nothing.
 */
export async function requireAnswer(
  q: Promise<{ records: FileRecord[]; answered: number }>,
): Promise<FileRecord[]> {
  const { records, answered } = await q;
  if (answered === 0) throw new NoArchiveAnswered();
  return records;
}

/**
 * Ask about every CID in `held`, `concurrency` at a time. `answered` counts the
 * CIDs at least one archive answered for; a throwing query (no archive answered,
 * see `requireAnswer`) is skipped and that CID retries on the next full check,
 * so `answered === held.size` is the completion test.
 */
export async function queryEachHeld(
  held: ReadonlySet<string>,
  fetchForCid: (cid: string) => Promise<FileRecord[]>,
  concurrency = FULL_CHECK_CONCURRENCY,
): Promise<{ records: FileRecord[]; answered: number }> {
  const records: FileRecord[] = [];
  const queue = [...held];
  let answered = 0;
  const worker = async () => {
    for (let cid = queue.pop(); cid; cid = queue.pop()) {
      try {
        records.push(...await fetchForCid(cid));
        answered++;
      } catch { /* that CID retries on the next full check */ }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { records, answered };
}

/**
 * Only a provable owner of the CID — one of its claimants, as for a gossip
 * delete — may withdraw it: anyone can sign a tombstone for a CID. Unknown
 * owner: keep the bytes (an uncounted spare; eviction reclaims space under
 * real pressure). Not held: nothing to do.
 */
export function shouldDropWithdrawn(
  cid: string, withdrewIt: ReadonlySet<string>, held: ReadonlySet<string>, owner: string | undefined,
): boolean {
  if (!held.has(cid)) return false;
  return !!owner && withdrewIt.has(owner);
}

export interface WithdrawalSweepDeps {
  isStarted(): boolean;
  listCached(): Promise<string[]>;
  /** The CID's provable owners — its claimants (storage/ownership.ts → provableOwnersOf); empty when unknown. */
  ownersOf(cid: string): Promise<string[]>;
  /**
   * Carry out `owner`'s withdrawal of all it dated before `timestamp` through the gate a
   * gossip delete passes (StorageManager.applyArchiveWithdrawal): 'deleted'
   * when `cid`'s bytes went, 'released' when only that owner's claim did
   * (others still claim it, DECISIONS.md D18), undefined when refused.
   */
  withdraw(cid: string, owner: string, timestamp: number): Promise<'deleted' | 'released' | undefined>;
  lastFullCheck(): number;
  recordFullCheck(at: number): void;
  now(): number;
  /** Archive records for one CID; throws when no archive answered. */
  fetchForCid(cid: string): Promise<FileRecord[]>;
  /** The recent-withdrawals page; throws when no archive answered. */
  fetchRecent(): Promise<FileRecord[]>;
  verify(payload: string, pub: string, signature: string): Promise<boolean> | boolean;
  /** Told each CID dropped and the owner whose withdrawal it carried out (→ `storage:deleted`). */
  onDropped?(cid: string, owner: string): void;
}

/** One sweep; returns how many held CIDs were dropped. */
export async function sweepWithdrawn(deps: WithdrawalSweepDeps): Promise<number> {
  if (!deps.isStarted()) return 0;
  let held: Set<string>;
  try { held = new Set(await deps.listCached()); } catch { return 0; }
  if (held.size === 0) return 0;

  let records: FileRecord[] = [];
  if (isFullCheckDue(deps.lastFullCheck(), deps.now())) {
    const r = await queryEachHeld(held, deps.fetchForCid);
    records = r.records;
    if (r.answered === held.size) deps.recordFullCheck(deps.now());
  } else {
    try { records = await deps.fetchRecent(); } catch { return 0; } // no archive reachable — try next poll
  }
  if (records.length === 0) return 0;

  const withdrawn = await verifiedWithdrawals(records, deps.verify);

  let dropped = 0;
  for (const [cid, withdrewIt] of withdrawn) {
    if (!held.has(cid)) continue;
    // Each claimant's tombstone removes its own claim; the bytes go with the last.
    for (const owner of await deps.ownersOf(cid)) {
      if (!shouldDropWithdrawn(cid, withdrewIt, held, owner)) continue;
      // Its own signed time: a tombstone signed before the owner re-published is stale.
      const tombstone = await newestVerifiedFor(records, cid, owner, deps.verify);
      if (!tombstone?.removed) continue;
      if ((await deps.withdraw(cid, owner, ranksAt(tombstone)).catch(() => undefined)) !== 'deleted') continue;
      dropped++;
      deps.onDropped?.(cid, owner);
      break;
    }
  }
  return dropped;
}
