/**
 * Replay guard for withdrawals and for the publishes they undo. A delete
 * request is owner-signed over a timestamp, but a valid signature never expires: captured once, it could be replayed after the owner
 * re-publishes the same CID — same bytes, same CID — and destroy the new copy;
 * and a captured cache request, replayed after a delete, would bring the
 * content back (ARCHITECTURE.md §13).
 *
 * This remembers, per (CID, owner), the newest owner-signed timestamp of each
 * kind this node has ACTED ON: a publish it took the content in under (a cache
 * request, or one it made itself) and a withdrawal it carried out.
 * A withdrawal acts only if signed AFTER both; a cache request is taken in only
 * if signed after the withdrawal. A timestamp orders only its own signer's
 * records (PROPOSALS T3): the owner is part of the key, and nothing is compared
 * with this node's clock or another signer's time.
 *
 * In memory. The publish time also persists with the holder's own record of
 * the CID — its cached-meta (smoke-store.ts → CachedOwner) or tracked-CID
 * record — so a restarted holder still refuses an old delete. A withdrawal
 * time does not persist: the withdrawal deletes that record. So a node with no
 * record of the withdrawal (restarted, past the cap, or never a holder) takes
 * in a replayed old cache request, and only the archive withdrawal sweep
 * (node/withdrawal-sweep.ts) drops it again, while the tombstone is retained.
 */

/**
 * Records held at once; the least recently noted goes first. ASSUMED, not
 * measured: a re-publish re-notes its CIDs, so the record a replay must meet
 * is always among the most recent, and only a node noting more than this many
 * CIDs between a re-publish and the replay loses it. Size DERIVED, unmeasured:
 * ~300 B a record (a CID + an engine id as one key), so ~3 MB at the cap.
 */
export const MAX_WITHDRAWAL_RECORDS = 10_000;

export type RecordKind = 'publish' | 'withdrawal';

const keyOf = (cid: string, owner: string): string => `${cid}\u0000${owner}`;

export class WithdrawalClock {
  private readonly newestTs = new Map<string, Partial<Record<RecordKind, number>>>();

  constructor(private readonly max = MAX_WITHDRAWAL_RECORDS) {}

  /** Remember an owner-signed record of `kind` about each CID that this node acted on. */
  note(cids: Iterable<string>, owner: string, ts: number, kind: RecordKind): void {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || !owner) return;
    for (const cid of cids) {
      const key = keyOf(cid, owner);
      const rec = this.newestTs.get(key) ?? {};
      rec[kind] = Math.max(rec[kind] ?? ts, ts);
      // Re-insert so Map order is least-recently-noted first.
      this.newestTs.delete(key);
      this.newestTs.set(key, rec);
    }
    while (this.newestTs.size > this.max) {
      this.newestTs.delete(this.newestTs.keys().next().value as string);
    }
  }

  /** The newest record of either kind by `owner` about `cid` this node acted on, if it remembers one. */
  newest(cid: string, owner: string): number | undefined {
    const rec = this.newestTs.get(keyOf(cid, owner));
    if (!rec) return undefined;
    return Math.max(rec.publish ?? -Infinity, rec.withdrawal ?? -Infinity);
  }

  /** The newest withdrawal by `owner` of `cid` this node carried out, if it remembers one. */
  newestWithdrawal(cid: string, owner: string): number | undefined {
    return this.newestTs.get(keyOf(cid, owner))?.withdrawal;
  }

  /** Blocks released with the root they were reached through: that root answers for them. Their own publish may be dated far ahead, and would outlast the next deletion. */
  forget(cids: Iterable<string>, owner: string): void {
    for (const cid of cids) this.newestTs.delete(keyOf(cid, owner));
  }

  get size(): number { return this.newestTs.size; }

  clear(): void { this.newestTs.clear(); }
}

/**
 * Why a withdrawal by `owner` signed at `ts` may not act on `cid`, or undefined
 * when it may. Equal counts as stale: that is the exact replay of one acted on.
 * `persisted` is the CID's owner record as stored here; its publish time is
 * weighed only when it is `owner`'s own (T3).
 */
export function staleWithdrawal(
  clock: Pick<WithdrawalClock, 'newest'>,
  cid: string,
  owner: string,
  ts: unknown,
  persisted?: { owner: string; publishedAt?: number },
): string | undefined {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return 'no valid timestamp';
  const remembered = clock.newest(cid, owner);
  const kept = persisted?.owner === owner ? persisted.publishedAt : undefined;
  const newest = remembered === undefined ? kept
    : kept === undefined ? remembered : Math.max(remembered, kept);
  if (newest !== undefined && ts <= newest) {
    return `signed at ${ts}, not after this owner's own record at ${newest} — a replay, or superseded by a re-publish`;
  }
  return undefined;
}

/**
 * Why a cache request by `owner` signed at `ts` may not be taken in, or
 * undefined when it may: one of its CIDs was withdrawn by that same owner at
 * or after `ts` — the request is a replay, or superseded. Refused whole: its
 * signature covers every CID in it at that one time.
 */
export function staleCacheRequest(
  clock: Pick<WithdrawalClock, 'newestWithdrawal'>,
  cids: readonly string[],
  owner: string,
  ts: unknown,
): string | undefined {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return 'no valid timestamp';
  for (const cid of cids) {
    const withdrawn = clock.newestWithdrawal(cid, owner);
    if (withdrawn !== undefined && ts <= withdrawn) {
      return `signed at ${ts}, not after this owner's withdrawal of ${cid.slice(0, 16)}… at ${withdrawn} — a replay`;
    }
  }
  return undefined;
}
