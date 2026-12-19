import { describe, it, expect } from 'vitest';
import {
  maxAccountsExhaustive, accountsBound, boundIsF, minQuorumForClosure, faceDbShare,
} from './identity-dedup.js';

/**
 * Hypothesis H-S6: with per-attester face DBs (N attesters, F = FACE_MAX each,
 * quorum k, no cross-attester link), one face can hold at most ⌊N·F/k⌋
 * accounts, and exactly that many are reachable.
 *
 * Disproved by: any (N, F, k) in the sweep where exhaustive search finds a
 * different maximum. Swept: N 2–7, F 1–3, k 1–min(4, N) (research 2026-12-19
 * d0-d14 §4.6, reproduced here from the scratch probe d0-measure.mts).
 */

function sweep(): Array<{ n: number; f: number; k: number }> {
  const out: Array<{ n: number; f: number; k: number }> = [];
  for (let n = 2; n <= 7; n++) for (let f = 1; f <= 3; f++) for (let k = 1; k <= Math.min(4, n); k++) out.push({ n, f, k });
  return out;
}

describe('H-S6: accounts per face with per-attester face DBs', () => {
  it('the search counts what a hand count gives (anchors independent of the formula)', () => {
    // 3 attesters, 1 slot each, pairs: AB uses A and B, C is left alone → 1.
    expect(maxAccountsExhaustive(3, 1, 2)).toBe(1);
    // 4 attesters, 1 slot each, pairs: AB, CD → 2.
    expect(maxAccountsExhaustive(4, 1, 2)).toBe(2);
    // 3 attesters, 2 slots each, pairs: AB, AC, BC → 3.
    expect(maxAccountsExhaustive(3, 2, 2)).toBe(3);
    // A quorum larger than the attester set opens nothing.
    expect(maxAccountsExhaustive(2, 3, 3)).toBe(0);
  });

  it('MEASURED: exhaustive search agrees with ⌊N·F/k⌋ across the whole sweep', () => {
    const disagree = sweep()
      .map(({ n, f, k }) => ({ n, f, k, searched: maxAccountsExhaustive(n, f, k), bound: accountsBound(n, f, k) }))
      .filter((r) => r.searched !== r.bound);
    expect(disagree).toEqual([]);
    expect(sweep()).toHaveLength(2 * 3 + 3 * 3 + 4 * 4 * 3);   // N=2: k≤2; N=3: k≤3; N=4..7: k≤4 — times F 1..3
  });

  it('DERIVED: the bound equals F exactly when k > N·F/(F + 1)', () => {
    for (const { n, f, k } of sweep()) {
      expect({ n, f, k, isF: accountsBound(n, f, k) === f }).toEqual({ n, f, k, isF: boundIsF(n, f, k) });
    }
  });

  it('today: N = k = 2 gives F — 1 account per face on mainnet, 3 on testnet', () => {
    expect(maxAccountsExhaustive(2, 1, 2)).toBe(1);
    expect(maxAccountsExhaustive(2, 3, 2)).toBe(3);
  });

  it('at F = 1 the closure needs a strict majority quorum, so every DB holds over half of all humans', () => {
    for (let n = 2; n <= 7; n++) {
      const k = minQuorumForClosure(n, 1);
      expect(k).toBe(Math.floor(n / 2) + 1);
      expect(maxAccountsExhaustive(n, 1, k)).toBe(1);
      if (k > 1) expect(maxAccountsExhaustive(n, 1, k - 1)).toBeGreaterThan(1);
      expect(faceDbShare(n, k)).toBeGreaterThan(0.5);
    }
  });

  it('it does not survive the attester tier growing at a fixed quorum', () => {
    // k = 2 stays a closure only while N = 2; each new attester adds F/k accounts per face.
    expect([2, 3, 4, 5, 6, 7].map((n) => maxAccountsExhaustive(n, 1, 2))).toEqual([1, 1, 2, 2, 3, 3]);
  });
});
