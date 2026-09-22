import { describe, it, expect } from 'vitest';
import {
  settlementSlot, settlementDue, settlementPeriodMs, periodIndexAt,
  publishRecordRoot, serviceRecordRoot, storedBytesOf, MIN_SETTLE_BYTES,
  settlementOutcome, GB_BYTES, FREE_TIER_BYTES, STORE_SERVE_RATIO,
  type SettlementClaim,
} from './storage-settlement.js';
import { MIN_DISTINCT_READERS } from './read-receipts.js';

/**
 * Scheduling and the two record roots.
 *
 * The scheduling claim: settlements spread across the period with no
 * coordination, never settle a period twice, and never write a block to move
 * nothing. The root claim: two nodes holding the same data compute the same
 * commitment.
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

describe('the two record roots', () => {
  const files = [
    { cid: 'bbb', sizeBytes: 200 },
    { cid: 'aaa', sizeBytes: 100 },
    { cid: 'ccc', sizeBytes: 300 },
  ];

  it('does not depend on iteration order', () => {
    // Two nodes holding the same files must commit to the same root. An
    // unordered hash would only disagree once two implementations differed.
    const shuffled = [files[2]!, files[0]!, files[1]!];
    expect(publishRecordRoot(files)).toBe(publishRecordRoot(shuffled));
  });

  it('changes when the content changes', () => {
    expect(publishRecordRoot(files))
      .not.toBe(publishRecordRoot([...files, { cid: 'ddd', sizeBytes: 1 }]));
  });

  it('commits the service record from SETTLED baselines, order-independently', () => {
    const a = new Map([['r1', 100], ['r2', 200]]);
    const b = new Map([['r2', 200], ['r1', 100]]);
    expect(serviceRecordRoot(a)).toBe(serviceRecordRoot(b));
    expect(serviceRecordRoot(a)).not.toBe(serviceRecordRoot(new Map([['r1', 101], ['r2', 200]])));
  });

  it('totals stored bytes for the burn side', () => {
    expect(storedBytesOf(files)).toBe(600);
  });

  it('gives an empty account a stable root rather than nothing', () => {
    // A new account still commits to "I store nothing", which is a different
    // statement from having no commitment at all.
    expect(publishRecordRoot([])).toBe(publishRecordRoot([]));
    expect(publishRecordRoot([])).not.toBe(publishRecordRoot(files));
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
describe('H-D1: denomination and the free tier', () => {
  const claim = (creditedBytes: number, storedBytes: number): SettlementClaim => ({
    creditedBytes, storedBytes, distinctReaders: MIN_DISTINCT_READERS,
    periodIndex: 1, publishRoot: '', serviceRoot: '',
  });

  it('pays 1 UNIT per GB served, in whole milli-UNIT', () => {
    // The rate that was already chosen, now measured on served bytes.
    const o = settlementOutcome({ claim: claim(GB_BYTES, 0) });
    expect(o.minted).toBe(1_000);
    expect(Number.isInteger(o.minted)).toBe(true);
  });

  it('charges nothing for the first gigabyte stored', () => {
    const o = settlementOutcome({ claim: claim(0, FREE_TIER_BYTES) });
    expect(o.burned).toBe(0);
  });

  it('charges ten times the serve rate beyond it', () => {
    // 1 GB over the tier costs what 10 GB of service earns — the whole rule.
    const o = settlementOutcome({ claim: claim(0, FREE_TIER_BYTES + GB_BYTES) });
    expect(o.burned).toBe(10_000);
    expect(o.burned).toBe(settlementOutcome({ claim: claim(10 * GB_BYTES, 0) }).minted);
  });

  it('is self-paying at exactly ten reads per byte stored', () => {
    // The break-even the design rests on, stated as a number rather than a claim.
    const stored = FREE_TIER_BYTES + 100 * GB_BYTES;
    const o = settlementOutcome({ claim: claim(100 * GB_BYTES * STORE_SERVE_RATIO, stored) });
    expect(o.net).toBe(0);
  });

  it('rounds mint DOWN and burn UP', () => {
    // Dust in the claimant's favour is free money at scale: a quantum per
    // account per period across 10B accounts is 10M UNITS a period from
    // nothing. So both roundings go against whoever is claiming.
    const dust = settlementOutcome({ claim: claim(GB_BYTES / 2_000, 0) });
    expect(dust.minted).toBe(0);                       // half a milli-UNIT, not one

    const overByAByte = settlementOutcome({ claim: claim(0, FREE_TIER_BYTES + 1) });
    expect(overByAByte.burned).toBe(1);                // one byte over still costs
  });

  it('never returns a fraction, at any input', () => {
    // A float would let two honest nodes disagree in the last bit and reject
    // each other's block mid-chain — the failure mode that strands a chain.
    for (const served of [0, 1, 7, 1_048_576, 3 * GB_BYTES + 12345]) {
      for (const stored of [0, 1, FREE_TIER_BYTES - 1, FREE_TIER_BYTES + 99]) {
        const o = settlementOutcome({ claim: claim(served, stored) });
        expect(Number.isInteger(o.minted), `${served}/${stored} minted`).toBe(true);
        expect(Number.isInteger(o.burned), `${served}/${stored} burned`).toBe(true);
      }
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
