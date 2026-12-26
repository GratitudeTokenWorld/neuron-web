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

/**
 * Cap a keyed store by evicting from whoever holds the most rows, so a flooding
 * owner pushes out its own first and no signer's claimed time ranks anything
 * across owners (T3). Every owner keeps its newest `level` rows, the largest
 * number that fits; rows are aged by Map order (re-insert on update). Headroom
 * as in `trimOldest`. Returns how many rows went.
 */
export function trimFairest<V>(
  store: Map<string, V>,
  cap: number,
  headroom: number,
  ownerOf: (row: V) => string,
): number {
  if (store.size <= cap) return 0;
  const target = Math.max(0, cap - Math.max(0, Math.floor(headroom)));
  const counts = new Map<string, number>();
  for (const row of store.values()) counts.set(ownerOf(row), (counts.get(ownerOf(row)) ?? 0) + 1);

  // Fill level: owners from the smallest up take what they have, the rest share what is left.
  let level = 0, room = target, left = counts.size;
  for (const n of [...counts.values()].sort((a, b) => a - b)) {
    level = Math.floor(room / left);
    if (n > level) break;
    room -= n;
    left--;
    level = n;
  }
  // `level` rows each leaves less than one row per remaining owner: the most recently updated get it.
  let spare = target;
  for (const n of counts.values()) spare -= Math.min(n, level);
  const doomed: string[] = [], borderline: string[] = [];
  const older = new Map(counts);                       // rows of this owner not yet walked past
  for (const [k, row] of store) {
    const owner = ownerOf(row);
    const n = older.get(owner)!;
    older.set(owner, n - 1);
    if (n === level + 1) borderline.push(k);
    else if (n > level) doomed.push(k);
  }
  doomed.push(...(spare > 0 ? borderline.slice(0, -spare) : borderline));
  for (const k of doomed) store.delete(k);
  return doomed.length;
}
