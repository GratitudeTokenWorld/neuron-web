import { describe, it, expect } from 'vitest';
import { claimFor, potTable, type PotEvents } from './ubi.js';
import {
  cosignOutcome, decodeOutcome, encodeOutcome, outcomeQuorumError, OUTCOME_RECALL,
} from './send-outcome.js';
import { checkpointPolicyFrom } from './checkpoint.js';
import { testIdentityPolicy, TEST_ATTESTERS } from './test-identity.js';
import { generateKeyPair } from './keys.js';

const W = 10;

describe('the UBI pot — integer milli-UNIT, nothing created or lost', () => {
  it('splits a period\'s pot per human; the remainder and unclaimed shares roll over W + 1 periods later', () => {
    const ev: PotEvents = { openPeriods: [0, 0, 0], pooled: new Map([[1, 1_000n]]), claimers: new Map([[1, 2]]) };
    const t = potTable(ev, 13, W);
    expect(t.get(1)).toEqual({ humans: 3, pot: 1_000n, share: 333n });
    // Period 1's claims close at the end of 11; at 12 its unpaid 1000 − 2×333 = 334 joins the pot.
    expect(t.get(12)!.pot).toBe(334n);
    expect(t.get(12)!.share).toBe(111n);
    // Conservation: paid + carried = pooled.
    expect(333n * 2n + t.get(12)!.pot).toBe(1_000n);
  });

  it('no human yet: the share is 0 and the whole pot rolls over', () => {
    const t = potTable({ openPeriods: [5], pooled: new Map([[2, 900n]]), claimers: new Map() }, 14, W);
    expect(t.get(2)!.share).toBe(0n);
    expect(t.get(13)!.pot).toBe(900n);
    expect(t.get(13)!.share).toBe(900n);
  });

  it('a claim covers missed closed periods within the window, never one before the open or older than W', () => {
    const t = potTable({ openPeriods: [0, 3], pooled: new Map([[1, 100n], [3, 100n], [4, 100n]]), claimers: new Map() }, 20, W);
    // Opened in 3, first checkpoint in 6: periods 3..5 (not 1 — before the open).
    expect(claimFor(t, 3, 0, 6, W)).toEqual({ ubiThrough: 5, ubi: t.get(3)!.share + t.get(4)!.share + t.get(5)!.share, from: 3 });
    // Again in 6: nothing new.
    expect(claimFor(t, 3, 5, 6, W).ubi).toBe(0n);
    // Silent until 20: only 10..19 can still be claimed.
    expect(claimFor(t, 0, 0, 20, W).from).toBe(10);
  });
});

describe('the recall outcome record', () => {
  const policy = checkpointPolicyFrom(testIdentityPolicy('testnet'));
  const statement = { network: 'testnet', sendHash: 'ab'.repeat(32), kind: OUTCOME_RECALL } as const;
  const T = 1_766_000_000_000;
  it('round-trips one encoding; MEASURED size with k = 2', () => {
    const o = { statement, cosigs: TEST_ATTESTERS.map(a => cosignOutcome(statement, a, T)) };
    const bytes = encodeOutcome(o);
    expect(decodeOutcome(bytes)).toEqual({ statement, cosigs: [...o.cosigs].sort((a, b) => (a.signer < b.signer ? -1 : 1)) });
    expect(bytes.length).toBe(261);   // 1 + 8 (network) + 32 + 1 + 1 + 2 × (33 + 6 + 6 + 64)
    expect(() => decodeOutcome(Uint8Array.of(...bytes, 0))).toThrow(/trailing/);
    expect(outcomeQuorumError(o, T + 1, policy)).toBeUndefined();
    expect(outcomeQuorumError({ statement, cosigs: [o.cosigs[0]!, o.cosigs[0]!] }, T + 1, policy)).toMatch(/1\/2/);
    expect(outcomeQuorumError({ statement: { ...statement, sendHash: 'cd'.repeat(32) }, cosigs: o.cosigs }, T + 1, policy)).toMatch(/0\/2/);
    const stranger = generateKeyPair();
    expect(outcomeQuorumError({ statement, cosigs: [o.cosigs[0]!, cosignOutcome(statement, stranger, T)] }, T + 1, policy)).toMatch(/1\/2/);
  });
});
