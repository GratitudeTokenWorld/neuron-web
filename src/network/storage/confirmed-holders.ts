/**
 * The bound on an own CID's `confirmedProviders` ("ever confirmed", persisted).
 * Any validly-signed receipt adds a key (ARCHITECTURE.md §13 S11), so the set
 * needs a bound that does not wait for the repair loop. Who COUNTS is unchanged
 * — still the live holders (PROPOSALS D7 is undecided); this only decides who
 * is kept once the set is full.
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
