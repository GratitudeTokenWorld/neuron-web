/**
 * Cap a keyed store whose rows an outsider can add (a relay's file archive is
 * fed by gossip), evicting the OLDEST rows by their own claimed time.
 *
 * Why the headroom: trimming to exactly `cap` means one sort of the whole store
 * per write once it is full — `O(n log n)` on every gossiped record, which is
 * the store's size an attacker chooses turned into CPU on the hot path.
 * Trimming to `cap - headroom` pays that sort once per `headroom` writes, so the
 * amortized cost per write is `O((n log n) / headroom)`, while the store still
 * never holds more than `cap` rows after a write returns.
 *
 * Rows are ranked by `ageOf` (smaller = older = evicted first); ties keep Map
 * insertion order, so the result is deterministic.
 */
export function trimOldest<V>(
  store: Map<string, V>,
  cap: number,
  headroom: number,
  ageOf: (row: V) => number,
): number {
  if (store.size <= cap) return 0;
  const target = Math.max(0, cap - Math.max(0, Math.floor(headroom)));
  const excess = store.size - target;
  const oldest = [...store.entries()]
    .sort((a, b) => ageOf(a[1]) - ageOf(b[1]))
    .slice(0, excess);
  for (const [k] of oldest) store.delete(k);
  return oldest.length;
}
