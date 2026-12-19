/**
 * S6 — how many accounts can ONE face hold when every attester keeps its own
 * face DB? (ARCHITECTURE.md §13 S6; research 2026-12-19 d0-d14 §4.6.)
 *
 * Model: N attesters. Each recognises the face and issues it at most F
 * attestations (FACE_MAX), with no link between attesters — the anchor
 * nullifier is client-chosen at every one of them (`relay/routes-identity.ts`).
 * An account needs attestations from k DISTINCT attesters (the quorum). The
 * question is the most accounts one face can open.
 *
 * Inputs: N, F, k are parameters, swept. Today's configuration is N = 2 relay
 * boxes, k = REQUIRED_ATTESTERS = 2, F = FACE_MAX (1 mainnet, 3 testnet) —
 * read from config, not from behaviour. The bound ⌊N·F/k⌋ and its closure
 * condition are DERIVED; `maxAccountsExhaustive` is the measurement that
 * checks them by trying every way to spend the attesters' slots.
 */

/**
 * The most accounts one face can open, by exhaustive search over every
 * sequence of k-distinct-attester choices. Memoised on the sorted vector of
 * remaining slots (attesters are interchangeable). Exponential: for the small
 * N, F of the sweep only.
 */
export function maxAccountsExhaustive(n: number, f: number, k: number): number {
  if (k < 1 || k > n) return 0;
  const memo = new Map<string, number>();
  const best = (slots: number[]): number => {
    const key = slots.join(',');
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    const open = slots.map((s, i) => (s > 0 ? i : -1)).filter((i) => i >= 0);
    let most = 0;
    const choose = (from: number, picked: number[]): void => {
      if (picked.length === k) {
        const next = slots.slice();
        for (const i of picked) next[i]! -= 1;
        most = Math.max(most, 1 + best(next.sort((a, b) => b - a)));
        return;
      }
      for (let j = from; j < open.length; j++) choose(j + 1, [...picked, open[j]!]);
    };
    choose(0, []);
    memo.set(key, most);
    return most;
  };
  return best(Array<number>(n).fill(f));
}

/** DERIVED: ⌊N·F/k⌋ — each account spends k of the N·F slots. Zero when no quorum exists (k > N). */
export function accountsBound(n: number, f: number, k: number): number {
  if (k < 1 || k > n) return 0;
  return Math.floor((n * f) / k);
}

/**
 * DERIVED: the bound equals F (one human's per-attester allowance, i.e. dedup
 * across attesters works) iff k > N·F/(F + 1). At F = 1 that is a strict
 * majority of attesters.
 */
export function boundIsF(n: number, f: number, k: number): boolean {
  return k <= n && k > (n * f) / (f + 1);
}

/** The smallest quorum at which the bound is F: ⌊N·F/(F + 1)⌋ + 1 (always ≤ N for F ≥ 1). */
export function minQuorumForClosure(n: number, f: number): number {
  return Math.floor((n * f) / (f + 1)) + 1;
}

/**
 * DERIVED: the share of all humans the average attester's face DB must hold
 * when every face sits in k of N DBs — the price of closing S6 this way, an
 * `O(N)` biometric index per attester once k/N > 1/2.
 */
export function faceDbShare(n: number, k: number): number {
  return k / n;
}
