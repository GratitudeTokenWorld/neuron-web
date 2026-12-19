/**
 * The bounds on an own CID's `confirmedProviders` ("ever confirmed", persisted)
 * and `assigned` (who the owner's own selection asked to hold it). A holder is
 * admitted only when assigned, bound to this owner by its own receipt, and
 * proven by the owner's own probe (DECISIONS.md D7, nominations.ts); the cap
 * decides who is kept once the set is full. Who COUNTS is the live holders.
 */

import { MAX_REPLICA_TARGET } from '../../engine/content/custody';

/**
 * Keys kept per own CID. At most MAX_REPLICA_TARGET holders ever count; the same
 * again is headroom for lapsed holders the repair loop has not dropped yet —
 * the bound and reason of MAX_ADDRS_PER_CID (gossip-observations.ts).
 */
export const MAX_CONFIRMED_PER_CID = 2 * MAX_REPLICA_TARGET;

/**
 * Add `pub` to `holders` without exceeding `cap`, mutating the set. When full,
 * room is made only for a LIVE newcomer, by dropping lapsed holders oldest
 * confirmation first — the repair loop's own drop (custody.ts → planRepair),
 * applied sooner. A lapsed newcomer counts for nothing, so it displaces
 * nothing; and when every holder is live the newcomer is refused, as surplus
 * is shed newest-first (planRepair.release): evicting a long-standing holder
 * for it would let a receipt flood push out the holders that proved they serve.
 */
export function admitConfirmedHolder(
  holders: Set<string>,
  pub: string,
  isLive: (pub: string) => boolean,
  cap = MAX_CONFIRMED_PER_CID,
): { admitted: boolean; evicted: string[] } {
  if (holders.has(pub)) return { admitted: true, evicted: [] };
  if (holders.size < cap) {
    holders.add(pub);
    return { admitted: true, evicted: [] };
  }
  if (!isLive(pub)) return { admitted: false, evicted: [] };
  const evicted: string[] = [];
  for (const h of holders) {                       // Set order = confirmation order
    if (holders.size - evicted.length < cap) break;
    if (!isLive(h)) evicted.push(h);
  }
  if (holders.size - evicted.length >= cap) return { admitted: false, evicted: [] };
  for (const h of evicted) holders.delete(h);
  holders.add(pub);
  return { admitted: true, evicted };
}

/**
 * Record that the owner's own selection asked `pubs` to hold a CID — the only
 * writer of `assigned`, so an outsider cannot make a key assignable (D6: count
 * only holders the owner assigned). Capped like the confirmed set: past `cap`
 * the oldest assignments that are not confirmed holders go first.
 */
export function noteAssigned(
  assigned: Set<string>,
  pubs: Iterable<string>,
  confirmed: ReadonlySet<string>,
  cap = MAX_CONFIRMED_PER_CID,
): void {
  for (const p of pubs) { assigned.delete(p); assigned.add(p); }    // re-insert: newest last
  for (const p of [...assigned]) {
    if (assigned.size <= cap) break;
    if (!confirmed.has(p)) assigned.delete(p);
  }
}
