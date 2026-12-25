import { describe, it, expect } from 'vitest';
import { quorumFor, tolerance, maxAccounts, maxAccountsBound, secondAccount, pickAvoids, available, race } from './face-registry.js';

/** Hypotheses H-A and H-B and their falsifiers: face-registry.ts. */

describe('H-A: which quorums hold one human to one account', () => {
  it('the search counts what a hand count gives (anchors independent of the formula)', () => {
    expect(maxAccounts(3, 1, 2, 0)).toBe(1);          // AB, then C alone
    expect(maxAccounts(3, 1, 2, 1)).toBe(2);          // liar L: LA, LB
    expect(maxAccounts(4, 1, 2, 0)).toBe(2);          // AB, CD
    expect(maxAccounts(3, 3, 2, 0)).toBe(4);          // 9 slots, 2 each: the testnet's FACE_MAX 3 at three relays
    expect(maxAccounts(3, 1, 2, 2)).toBe(Infinity);   // two liars are a quorum
  });

  it('search = ⌊(n − d)·f / (k − d)⌋, and it is 1 at f = 1 exactly when 2k > n + d', () => {
    for (let n = 2; n <= 7; n++) for (let k = 1; k <= n; k++) for (let d = 0; d < k; d++) for (const f of [1, 2]) {
      const found = maxAccounts(n, f, k, d);
      expect({ n, k, d, f, found }).toEqual({ n, k, d, f, found: maxAccountsBound(n, f, k, d) });
      if (f === 1) expect({ n, k, d, one: found === 1 }).toEqual({ n, k, d, one: 2 * k > n + d });
    }
  });

  it('three relays at k = 2 survive one absence and no liar; four at k = 3 survive one of each', () => {
    expect(quorumFor(3, 0)).toBe(2);
    expect(tolerance(3, 2)).toEqual({ liars: 0, offline: 1 });
    expect(tolerance(4, 3)).toEqual({ liars: 1, offline: 1 });
    expect(tolerance(7, 5)).toEqual({ liars: 2, offline: 2 });
  });

  it('asking the others closes one liar at three relays only while everyone answers', () => {
    expect(secondAccount(3, 2, 0, 1, 'local')).toMatchObject({ possible: false, enrolmentLives: true });
    expect(secondAccount(3, 2, 1, 0, 'local').possible).toBe(true);
    expect(secondAccount(3, 2, 1, 0, 'ask').possible).toBe(false);
    expect(secondAccount(3, 2, 1, 1, 'ask').possible).toBe(true);     // the one honest witness is down
    expect(secondAccount(3, 2, 1, 1, 'copy').possible).toBe(false);
    expect(secondAccount(4, 3, 1, 1, 'local')).toMatchObject({ possible: false, enrolmentLives: true });
    expect(secondAccount(3, 2, 2, 0, 'copy').possible).toBe(true);    // two liars: nothing helps
  });

  it('the exhaustive scenario search agrees with the quorum formula', () => {
    for (let n = 2; n <= 6; n++) for (let k = 1; k <= n; k++) for (let d = 0; d < k; d++) {
      expect({ n, k, d, p: secondAccount(n, k, d, 0, 'local').possible }).toEqual({ n, k, d, p: 2 * k <= n + d });
    }
  });

  it('tickets from every relay (today) make three relays less available than two; k of n makes them more', () => {
    expect(available(2, 2, 0.99)).toBeCloseTo(0.9801, 4);
    expect(available(3, 3, 0.99)).toBeCloseTo(0.9703, 4);
    expect(available(3, 2, 0.99)).toBeCloseTo(0.9997, 4);
    expect(pickAvoids(3, 2, 1)).toBeCloseTo(1 / 3, 12);               // one relay refusing a named person
  });
});

describe('H-B: two enrolments of one human at once', () => {
  it('a majority never opens both; below it local checks do', () => {
    for (const [n, k] of [[2, 2], [3, 2], [4, 3], [5, 3]] as const) expect(race(n, k, 'local').most).toBe(1);
    expect(race(4, 2, 'local').most).toBe(2);
  });

  it('FALSIFIED clause: asking before every signature is safe even at k ≤ n/2; asking once is not', () => {
    expect(race(4, 2, 'ask').most).toBe(1);
    expect(race(5, 2, 'ask').most).toBe(1);
    expect(race(4, 2, 'askOnce').most).toBe(2);
  });

  it('the price: both attempts can stop each other', () => {
    expect(race(3, 2, 'local').none).toBe(true);
    expect(race(4, 3, 'local').none).toBe(true);
  });
});
