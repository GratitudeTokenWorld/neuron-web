import { describe, it, expect } from 'vitest';
import {
  settlementSlot, settlementDue, settlementPeriodMs, periodIndexAt,
  serviceRecordRoot, MIN_SETTLE_BYTES, settlementOutcome, GB_BYTES,
  type SettlementClaim,
} from './storage-settlement.js';
import { MIN_DISTINCT_READERS } from './read-receipts.js';

/**
 * Scheduling and the service record root.
 *
 * The scheduling claim: settlements spread across the period with no
 * coordination, never settle a period twice, and never write a block to move
 * nothing. The root claim: two nodes holding the same data compute the same
 * commitment. (The publish record is a Merkle-sum commitment since D2:
 * publish-commitment.test.ts; the storage charge: storage-charge.test.ts.)
 */

const DAY = 24 * 60 * 60 * 1000;
const PERIOD = settlementPeriodMs(DAY);

describe('slots spread the load with nobody coordinating', () => {
  it('never returns a negative slot', () => {
    // The bug this function inherited from its measured ancestor: without
    // forcing back to unsigned, the modulo produced negative slots and the
    // spread contained more distinct values than the period has.
    for (let i = 0; i < 20_000; i++) {
      const slot = settlementSlot(`acct${i}`, 43_200);
      expect(slot).toBeGreaterThanOrEqual(0);
      expect(slot).toBeLessThan(43_200);
    }
  });

  it('spreads uniformly', () => {
    const buckets = new Map<number, number>();
    for (let i = 0; i < 100_000; i++) {
      const s = settlementSlot(`acct${i}`, 43_200);
      buckets.set(s, (buckets.get(s) ?? 0) + 1);
    }
    // ~2.3 per slot on average; nothing should be a spike.
    expect(Math.max(...buckets.values())).toBeLessThan(20);
    expect(buckets.size).toBeGreaterThan(38_000);
  });

  it('is deterministic, so a node computes its own slot and anyone can check', () => {
    expect(settlementSlot('alice', 43_200)).toBe(settlementSlot('alice', 43_200));
  });
});

describe('settlementDue', () => {
  const base = { accountId: 'alice', periodMs: PERIOD, lastSettledPeriod: -1, pendingBytes: MIN_SETTLE_BYTES };
  /** A time inside the current period, past alice's slot. */
  const slot = settlementSlot('alice', Math.floor(PERIOD / 60_000));
  const now = 500 * PERIOD + (slot + 5) * 60_000;

  it('is due once the slot is reached and there is enough to settle', () => {
    const d = settlementDue({ ...base, now });
    expect(d.due).toBe(true);
    expect(d.periodIndex).toBe(periodIndexAt(now, PERIOD));
  });

  it('refuses before the account slot, so the network does not spike', () => {
    const early = 500 * PERIOD + Math.max(0, slot - 5) * 60_000;
    if (slot > 5) expect(settlementDue({ ...base, now: early }).due).toBe(false);
  });

  it('refuses to settle a period twice', () => {
    const d = settlementDue({ ...base, now, lastSettledPeriod: periodIndexAt(now, PERIOD) });
    expect(d.due).toBe(false);
    expect(d.reason).toMatch(/already settled/);
  });

  it('refuses to write a block for a rounding error', () => {
    // Measured to cut claim volume ~65x: most accounts earn almost nothing, and
    // letting it accrue costs them nothing because receipts are cumulative.
    const d = settlementDue({ ...base, now, pendingBytes: 1024 });
    expect(d.due).toBe(false);
    expect(d.reason).toMatch(/below/);
  });

  it('still settles after a missed slot rather than waiting another month', () => {
    // The slot is a floor, not an exact match. A node offline at its slot must
    // not lose a period.
    const late = 500 * PERIOD + PERIOD - 60_000;
    expect(settlementDue({ ...base, now: late }).due).toBe(true);
  });
});

describe('the service record root', () => {
  it('commits the service record from SETTLED baselines, order-independently', () => {
    const a = new Map([['r1', 100], ['r2', 200]]);
    const b = new Map([['r2', 200], ['r1', 100]]);
    expect(serviceRecordRoot(a)).toBe(serviceRecordRoot(b));
    expect(serviceRecordRoot(a)).not.toBe(serviceRecordRoot(new Map([['r1', 101], ['r2', 200]])));
  });
});

/**
 * Hypothesis H-D1: the settlement amounts are exact integers in the
 * denomination already in use (milli-UNIT), and dust never resolves in the
 * claimant's favour.
 *
 * Disproved by: a fractional amount reaching a block, or a claim whose minted
 * total rounds up.
 */
describe('H-D1: denomination', () => {
  const claim = (creditedBytes: number): SettlementClaim => ({
    creditedBytes, distinctReaders: MIN_DISTINCT_READERS, periodIndex: 1, serviceRoot: '',
  });

  it('pays 1 UNIT per GB served, in whole milli-UNIT', () => {
    // The rate that was already chosen, now measured on served bytes.
    const o = settlementOutcome({ claim: claim(GB_BYTES) });
    expect(o.minted).toBe(1_000);
    expect(Number.isInteger(o.minted)).toBe(true);
  });

  it('only mints: what the account stores never reduces a settlement (D2)', () => {
    // The burn moved to the storer's own chain (storage-charge.ts): a settle
    // has no storage input left to lie about, and never nets negative.
    expect(Object.keys(settlementOutcome({ claim: claim(GB_BYTES) }))).toEqual(['minted']);
  });

  it('rounds mint DOWN', () => {
    // Dust in the claimant's favour is free money at scale: a quantum per
    // account per period across 10B accounts is 10M UNITS a period from nothing.
    expect(settlementOutcome({ claim: claim(GB_BYTES / 2_000) }).minted).toBe(0);   // half a milli-UNIT, not one
  });

  it('never returns a fraction, at any input', () => {
    // A float would let two honest nodes disagree in the last bit and reject
    // each other's block mid-chain — the failure mode that strands a chain.
    for (const served of [0, 1, 7, 1_048_576, 3 * GB_BYTES + 12345]) {
      expect(Number.isInteger(settlementOutcome({ claim: claim(served) }).minted), `${served}`).toBe(true);
    }
  });

  // REMOVED 2026-09-22: a test coupling the free tier to the per-pair read cap
  // used to live here, asserting that wash-reading yields less than the tier
  // gives away. Lucian muted the wash-reading finding (msg 37) and asked for
  // the cap to be EXPANDED (msg 38); this test would have failed the moment
  // anyone did that, so it was a reversed decision wearing a regression
  // guard's clothes. The tier stands on its own measurement — the fleet
  // footprint in the FREE_TIER_BYTES comment. See docs/DECISIONS.md -> D2.
});
