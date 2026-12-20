import { describe, it, expect } from 'vitest';
import {
  GB, PERIOD_MS, APP_GRANT_MILLI, ENGINE_MINT_AMOUNT_MILLI,
  intendedBurnPerPeriodMilli, simulatePreD2, grantCoverage,
  inlineRecordBytes, MerkleSumTree, verifySumProof, admitLeaf, proofWireBytes, inFreePrefix, syntheticCid,
  accruedChargeMilli, blockCharge, coverageEnd, coveredBytes, effectiveBalance,
  runStory, freeTierReach, timeDrivenBlocksPerYear, type ChainState,
  preD2SettleBurnMilli, simulateBuilt, supplyFlow, SUPPLY_MIX,
} from './storage-burn.js';
import { FREE_TIER_BYTES } from '../content/storage-settlement.js';
import { MINT_AMOUNT } from '../core/block.js';
import { chunkContent } from '../content/chunking.js';

/**
 * Stream A — the storage burn. Hypotheses H-A1…H-A4 are stated in
 * storage-burn.ts; each block below is one of them, and every assertion could
 * fail if the shipping rules or the model changed.
 *
 * ASSUMED scenario values (named people, from the report):
 *   Alice — publishes 50 GB, serves nothing, not a provider.
 *   Bob   — stores 20 GB, serves 1,000 GB/period, provider.
 *   Carol — stores 50 GB, serves 5 GB/period, provider.
 */

const YEARS_10 = 120;

describe('H-A1 — before D2 the burn was collected almost never (Q2)', () => {
  it('Alice (non-provider, 50 GB) pays nothing, ever', () => {
    const r = simulatePreD2({ storedBytes: 50 * GB, creditedPerPeriod: 0, provider: false }, YEARS_10);
    expect(r.intendedBurnMilli).toBe(120 * 490_000);   // 10 UNIT × 49 GB × 120 periods
    expect(r.collectedBurnMilli).toBe(0);
    expect(r.settlements).toBe(0);
  });

  it('Bob (serves 50× his storage) pays exactly what was intended', () => {
    const r = simulatePreD2({ storedBytes: 20 * GB, creditedPerPeriod: 1000 * GB, provider: true }, YEARS_10);
    expect(r.collectedFraction).toBe(1);
    expect(r.settlements).toBe(YEARS_10);
  });

  it('Carol (serves 5 GB, stores 50 GB) settles once in ~8 years and pays ~1% of the burn', () => {
    const r = simulatePreD2({ storedBytes: 50 * GB, creditedPerPeriod: 5 * GB, provider: true }, YEARS_10);
    expect(r.settlements).toBe(1);
    // 98 refused months, one settlement in month 99, then 21 more refused:
    // every refused month is a forgiven burn, not a deferred one
    expect(r.refusals).toBe(119);
    expect(r.collectedFraction).toBeLessThan(0.01);
    // and her mint is almost entirely eaten — the burn only ever touched earnings
    expect(r.mintedMilli - r.collectedBurnMilli).toBeLessThan(10_000);
  });

  it('an honest provider pays 1/k of the burn, k = periods needed for credit to EXCEED one burn', () => {
    // Net must be strictly positive, so k is the smallest integer with k×served > burn.
    // Hypothesis was min(1, served/burn); the measurement is a step below it.
    for (const servedGB of [49, 98, 245, 490, 491, 980]) {
      const r = simulatePreD2({ storedBytes: 50 * GB, creditedPerPeriod: servedGB * GB, provider: true }, YEARS_10);
      const k = Math.floor(490 / servedGB) + 1;
      const predicted = servedGB > 490 ? 1 : 1 / k;
      // tolerance: a trailing partial cycle inside the 120-period horizon
      expect(Math.abs(r.collectedFraction - predicted)).toBeLessThan(0.02);
    }
  });

  it('settling every K periods divides the burn by K (Bob, modified client)', () => {
    const yearly = simulatePreD2({ storedBytes: 20 * GB, creditedPerPeriod: 1000 * GB, provider: true, settleEvery: 12 }, YEARS_10);
    expect(yearly.collectedFraction).toBeCloseTo(1 / 12, 5);
    // …and he loses no mint by waiting: receipts are cumulative
    const monthly = simulatePreD2({ storedBytes: 20 * GB, creditedPerPeriod: 1000 * GB, provider: true }, YEARS_10);
    expect(yearly.mintedMilli).toBe(monthly.mintedMilli);
  });

  it('declaring storedBytes: 0 is accepted and burns nothing (Q1, S2)', () => {
    const r = simulatePreD2({ storedBytes: 20 * GB, creditedPerPeriod: 1000 * GB, provider: true, declaredStoredBytes: 0 }, YEARS_10);
    expect(r.collectedBurnMilli).toBe(0);
    expect(r.settlements).toBe(YEARS_10);
  });
});

describe('H-A2 — the grant makes the burn non-binding (Q2)', () => {
  it('1M UNIT covers 100 GB for more than 80 years', () => {
    const c = grantCoverage(APP_GRANT_MILLI, 100 * GB);
    expect(c.periods).toBeGreaterThan(1000);
    expect(c.years).toBeGreaterThan(80);
  });

  it('it only binds within a decade at roughly a terabyte', () => {
    expect(grantCoverage(APP_GRANT_MILLI, 1024 * GB).years).toBeLessThan(10);
    expect(grantCoverage(APP_GRANT_MILLI, 500 * GB).years).toBeGreaterThan(15);
  });

  it('the engine grant equals the grant the ledger enforces (D5, 2026-12-19)', () => {
    // Was 1,000× smaller; at that figure the burn bound at 10 GB within a year.
    expect(ENGINE_MINT_AMOUNT_MILLI).toBe(APP_GRANT_MILLI);
    expect(grantCoverage(ENGINE_MINT_AMOUNT_MILLI, 10 * GB).periods).toBeGreaterThan(12);
  });
});

describe('H-A3 — a Merkle-sum commitment binds the declared total (Q1)', () => {
  const files = Array.from({ length: 37 }, (_, i) => ({ cid: syntheticCid(i), sizeBytes: (i + 1) * 100 * 1024 * 1024 }));
  const tree = new MerkleSumTree(files);
  const total = files.reduce((s, f) => s + f.sizeBytes, 0);

  it('every honest proof verifies and yields the cumulative offset', () => {
    let offset = 0;
    files.forEach((f, i) => {
      const v = verifySumProof({ root: tree.root.hash, total, leaf: f, proof: tree.proof(i) });
      expect(v).not.toBeNull();
      expect(v!.offset).toBe(offset);
      offset += f.sizeBytes;
    });
  });

  it('under-declaring the total makes EVERY proof fail — no custody at all', () => {
    for (let i = 0; i < files.length; i++) {
      expect(verifySumProof({ root: tree.root.hash, total: total - 1, leaf: files[i]!, proof: tree.proof(i) })).toBeNull();
    }
  });

  it('a forged tree cannot hide a big leaf behind a small total', () => {
    // Attacker commits (root, 1 GB) and wants custody of a 40 GB file. The
    // only free parameters are sibling sums; lowering one changes the root.
    const big = { cid: syntheticCid(999), sizeBytes: 40 * GB };
    const small = { cid: syntheticCid(998), sizeBytes: 1 };
    const t = new MerkleSumTree([big, small]);
    const proof = t.proof(0);
    const forged = proof.map(s => ({ ...s, sum: 0 }));
    expect(verifySumProof({ root: t.root.hash, total: GB, leaf: big, proof })).toBeNull();
    expect(verifySumProof({ root: t.root.hash, total: GB, leaf: big, proof: forged })).toBeNull();
    expect(verifySumProof({ root: t.root.hash, total: 40 * GB + 1, leaf: big, proof })).not.toBeNull();
  });

  it('proofs for disjoint leaves never sum past the committed total', () => {
    const picked = [0, 5, 17, 36];
    const sum = picked.reduce((s, i) => {
      const v = verifySumProof({ root: tree.root.hash, total, leaf: files[i]!, proof: tree.proof(i) });
      expect(v).not.toBeNull();
      return s + files[i]!.sizeBytes;
    }, 0);
    expect(sum).toBeLessThanOrEqual(total);
  });

  it('a leaf that understates its size is refused against the manifest the holder must keep', () => {
    const { manifest } = chunkContent(new Uint8Array(300_000).fill(7), 65_536);
    expect(admitLeaf({ cid: manifest.cid, sizeBytes: manifest.size }, manifest)).toBe(true);
    expect(admitLeaf({ cid: manifest.cid, sizeBytes: 1 }, manifest)).toBe(false);
    // and the manifest cannot be edited to agree: its CID commits to its size
    expect(admitLeaf({ cid: manifest.cid, sizeBytes: 1 }, { ...manifest, size: 1 })).toBe(false);
  });

  it('the free prefix is decided from one proof', () => {
    const t = new MerkleSumTree([
      { cid: syntheticCid(1), sizeBytes: 600 * 1024 * 1024 },
      { cid: syntheticCid(2), sizeBytes: 400 * 1024 * 1024 },
      { cid: syntheticCid(3), sizeBytes: 5 * GB },
    ]);
    const free = [0, 1, 2].map(i => {
      const v = verifySumProof({ root: t.root.hash, total: t.root.sum, leaf: t.leaves[i]!, proof: t.proof(i) });
      return inFreePrefix(v!.offset, t.leaves[i]!.sizeBytes);
    });
    expect(free).toEqual([true, true, false]);
  });

  it('option (b) grows ~77 B per file; the proof grows with log2 of it', () => {
    const b1k = inlineRecordBytes(1_000);
    const b10k = inlineRecordBytes(10_000);
    expect(b1k / 1_000).toBeGreaterThan(75);
    expect(b1k / 1_000).toBeLessThan(95);
    // 10k files inline is >15× the ~50 KB the whole settle block is budgeted at
    expect(b10k).toBeGreaterThan(15 * 50_000);
    expect(proofWireBytes(10_000)).toBeLessThan(600);
    expect(proofWireBytes(100_000)).toBeLessThan(700);
  });
});

describe('H-A4 — lazy, capped, custody-coupled charge (Q7)', () => {
  it('one period of accrual equals the per-period settle burn it replaced, to the milli', () => {
    for (const gb of [1.5, 2, 20, 50, 1000]) {
      const lazy = accruedChargeMilli({ storedBytes: gb * GB, fromTs: 0, toTs: PERIOD_MS });
      expect(Number(lazy)).toBe(preD2SettleBurnMilli(gb * GB));
    }
  });

  it('within the free tier nothing accrues, however long', () => {
    expect(accruedChargeMilli({ storedBytes: FREE_TIER_BYTES, fromTs: 0, toTs: 100 * PERIOD_MS })).toBe(0n);
  });

  it('the charge is capped at the balance, and the cap is reported as a lapse', () => {
    const s: ChainState = { balance: 1_000n, ts: 0, storedBytes: 11 * GB };
    const r = blockCharge(s, PERIOD_MS);                 // accrues 100,000
    expect(r.charge).toBe(1_000n);
    expect(r.lapsed).toBe(true);
  });

  it('a charge-only block leaves coverage unchanged, so back-dating it buys nothing', () => {
    const s: ChainState = { balance: 5_000_000n, ts: 0, storedBytes: 21 * GB };
    const t = 0.37 * PERIOD_MS;
    const { charge } = blockCharge(s, t);
    const after: ChainState = { ...s, balance: s.balance - charge, ts: t };
    // ceil rounding can only shorten coverage, by less than a millisecond per milli
    expect(Math.abs(coverageEnd(after) - coverageEnd(s))).toBeLessThan(PERIOD_MS / 1e5);
  });

  it('back-dating a SEND leaks at most the unmaterialised accrual, and lapses coverage at once', () => {
    const s: ChainState = { balance: 2_000_000n, ts: 0, storedBytes: 21 * GB };
    const now = 3 * PERIOD_MS;
    const honestCharge = blockCharge(s, now).charge;       // 600,000
    // Liar stamps the send at ts=0: charge 0, sends the whole balance.
    const liar: ChainState = { ...s, balance: 0n, ts: 0 };
    expect(honestCharge).toBe(600_000n);
    expect(coveredBytes(liar, now)).toBe(FREE_TIER_BYTES);  // above-free bytes lose custody now
  });

  it('phone user on the free tier: never charged, always covered', () => {
    const rows = runStory({ grantMilli: APP_GRANT_MILLI, storedBytes: 0.9 * GB, servedPerPeriod: 0 }, 'v-lazy', 120);
    expect(rows.at(-1)!.balanceMilli).toBe(APP_GRANT_MILLI);
    expect(rows.every(r => r.coveredBytes === 0.9 * GB)).toBe(true);
  });

  it('Evan returns after a year offline: charged 12 months, covered all year, zero blocks written meanwhile', () => {
    const u = { grantMilli: APP_GRANT_MILLI, storedBytes: 30 * GB, servedPerPeriod: 0, offline: (m: number) => m <= 12 };
    const v = runStory(u, 'v-lazy', 13);
    expect(APP_GRANT_MILLI - v[11]!.balanceMilli).toBe(12n * 290_000n);
    expect(v.slice(0, 12).every(r => r.coveredBytes === 30 * GB)).toBe(true);
    expect(v.reduce((s, r) => s + r.timeDrivenBlocks, 0)).toBe(0);
    // the per-period alternatives needed a block a month for the same result
    const iv = runStory(u, 'iv-cap-withdraw', 13);
    expect(iv[11]!.balanceMilli).toBe(v[11]!.balanceMilli);
    expect(iv.reduce((s, r) => s + r.timeDrivenBlocks, 0)).toBe(13);
    // …and before D2 he paid nothing
    expect(runStory(u, 'i-pre-d2', 13)[11]!.balanceMilli).toBe(APP_GRANT_MILLI);
  });

  it('Faye (500 GB, never serves) runs her grant down over ~16.7 years; before D2 she never paid', () => {
    const u = { grantMilli: APP_GRANT_MILLI, storedBytes: 500 * GB, servedPerPeriod: 0 };
    const v = runStory(u, 'v-lazy', 240);
    const lastCovered = v.filter(r => r.coveredBytes === 500 * GB).at(-1)!.month;
    expect(lastCovered).toBeGreaterThanOrEqual(200);
    expect(lastCovered).toBeLessThan(202);
    expect(v.at(-1)!.coveredBytes).toBe(FREE_TIER_BYTES);
    expect(v.at(-1)!.balanceMilli).toBe(0n);
    expect(runStory(u, 'i-pre-d2', 240).at(-1)!.balanceMilli).toBe(APP_GRANT_MILLI);
  });

  it('Dana (1,000 UNIT left, 21 GB) runs out at the end of month 5 and keeps her free gigabyte', () => {
    const u = { grantMilli: 1_000_000n, storedBytes: 21 * GB, servedPerPeriod: 0 };
    const v = runStory(u, 'v-lazy', 12);
    expect(v[3]!.coveredBytes).toBe(21 * GB);            // month 4: still paid
    expect(v[3]!.balanceMilli).toBe(200_000n);
    expect(v[4]!.coveredBytes).toBe(FREE_TIER_BYTES);    // end of month 5: lapsed to the free prefix
    expect(v[11]!.balanceMilli).toBe(0n);                // floored, not negative
    // debt instead: the number grows with offline time alone (P3)
    const d12 = runStory(u, 'ii-debt', 12).at(-1)!.balanceMilli;
    const d24 = runStory(u, 'ii-debt', 24).at(-1)!.balanceMilli;
    expect(d12).toBe(1_000_000n - 12n * 200_000n);
    expect(d24 - d12).toBe(-12n * 200_000n);
    // cap-and-drop with no custody consequence: stores 21 GB free for ever
    const iii = runStory(u, 'iii-cap-drop', 120);
    expect(iii.at(-1)!.coveredBytes).toBe(21 * GB);
    expect(iii.at(-1)!.balanceMilli).toBe(0n);
  });

  it('coverage resumes when a lapsed user earns again', () => {
    const lapsed: ChainState = { balance: 0n, ts: 0, storedBytes: 21 * GB };
    expect(coveredBytes(lapsed, 1)).toBe(FREE_TIER_BYTES);
    const { charge } = blockCharge(lapsed, 2 * PERIOD_MS);
    expect(charge).toBe(0n);                              // nothing owed for the lapsed time
    const topped: ChainState = { ...lapsed, balance: 400_000n, ts: 2 * PERIOD_MS };
    expect(coveredBytes(topped, 2 * PERIOD_MS + 1)).toBe(21 * GB);
    expect(effectiveBalance(topped, 3 * PERIOD_MS)).toBe(200_000n);
  });
});

describe('identity and time', () => {
  it('a free tier per KEY multiplies with sub-accounts; allocated from the root it does not', () => {
    expect(freeTierReach(50, 'perKey')).toBe(51 * FREE_TIER_BYTES);
    expect(freeTierReach(50, 'allocated')).toBe(FREE_TIER_BYTES);
  });

  it('a per-period charge block is 12 blocks/account/year for time alone; lazy is 0', () => {
    expect(timeDrivenBlocksPerYear('per-period-charge')).toBe(12);
    expect(timeDrivenBlocksPerYear('lazy')).toBe(0);
  });

  it('the per-period burn this all rests on is 10 UNIT per GB over the free tier', () => {
    expect(intendedBurnPerPeriodMilli(11 * GB)).toBe(100_000);
  });
});

/**
 * H-A5 — the shipping consensus rule, block by block (`simulateBuilt` writes
 * each block with `storageChargeAt` and checks it with `chainStepError`). The
 * same people as H-A1, now under D2.
 */
describe('H-A5 — D2 as built: every account above the free tier pays (Q2 closed)', () => {
  const within = (r: { burnedMilli: bigint; continuousMilli: bigint; blocks: number }) => {
    // Ceil per block: never under the continuous accrual, over it by < 1 milli per block.
    expect(r.burnedMilli).toBeGreaterThanOrEqual(r.continuousMilli);
    expect(r.burnedMilli - r.continuousMilli).toBeLessThan(BigInt(r.blocks));
  };

  it('Alice (non-provider, 50 GB, one block a month) pays the full burn', () => {
    const r = simulateBuilt({ grantMilli: APP_GRANT_MILLI, storedBytes: 50 * GB, blocksPerPeriod: 1 }, YEARS_10);
    expect(r.refusal).toBeUndefined();
    within(r);
    expect(r.burnedMilli).toBe(BigInt(YEARS_10 * 490_000));      // = H-A1's intended burn, collected
  });

  it('Carol (serves 5 GB, stores 50 GB) pays the full burn; her settles are never refused', () => {
    const r = simulateBuilt({ grantMilli: APP_GRANT_MILLI, storedBytes: 50 * GB, blocksPerPeriod: 1, servedPerPeriod: 5 * GB }, YEARS_10);
    expect(r.refusal).toBeUndefined();
    within(r);
    expect(r.mintedMilli).toBe(BigInt(YEARS_10 * 5_000));         // every month's mint paid
  });

  it('settling rarely, or writing many blocks, changes nothing but ceil dust', () => {
    const yearly = simulateBuilt({ grantMilli: APP_GRANT_MILLI, storedBytes: 20 * GB, blocksPerPeriod: 1, offline: p => p % 12 !== 0 }, YEARS_10);
    const busy = simulateBuilt({ grantMilli: APP_GRANT_MILLI, storedBytes: 20 * GB, blocksPerPeriod: 30 }, YEARS_10);
    within(yearly);
    within(busy);
    expect(yearly.burnedMilli).toBe(BigInt(YEARS_10 * 190_000));
    expect(busy.burnedMilli - yearly.burnedMilli).toBeLessThan(BigInt(busy.blocks));
  });

  it('Evan writes nothing for a year and his first block carries the year', () => {
    const r = simulateBuilt({ grantMilli: APP_GRANT_MILLI, storedBytes: 30 * GB, blocksPerPeriod: 1, offline: p => p <= 12 }, 13);
    expect(r.blocks).toBe(2);                                     // the commit, then one block at month 13
    expect(r.burnedMilli).toBe(13n * 290_000n);
  });

  it('the burn is capped at the balance: Dana is never in debt', () => {
    const r = simulateBuilt({ grantMilli: 1_000_000n, storedBytes: 21 * GB, blocksPerPeriod: 1 }, 12);
    expect(r.refusal).toBeUndefined();
    expect(r.burnedMilli).toBe(1_000_000n);
    expect(r.finalBalance).toBe(0n);
  });

  it('within the free tier nothing is ever charged', () => {
    const r = simulateBuilt({ grantMilli: APP_GRANT_MILLI, storedBytes: FREE_TIER_BYTES, blocksPerPeriod: 4 }, YEARS_10);
    expect(r.burnedMilli).toBe(0n);
    expect(r.finalBalance).toBe(APP_GRANT_MILLI);
  });
});

/**
 * H-A6 — created vs destroyed. The population is ASSUMED (`SUPPLY_MIX`), so
 * these are projections of the shipping rules, not measurements; what IS
 * checked is the accounting: every period's supply = grants + mints − burns,
 * and the burn never exceeds what accounts hold.
 */
describe('H-A6 — supply: created vs destroyed (projection over an ASSUMED population)', () => {
  const rows = supplyFlow({ humans: 1_000_000, joinPerPeriod: 10_000, periods: 120 });

  it('the books balance every period', () => {
    let supply = 0n;
    for (const r of rows) {
      supply += r.grantsMilli + r.mintedMilli - r.burnedMilli;
      expect(r.supplyMilli).toBe(supply);
      expect(r.burnedMilli).toBeGreaterThanOrEqual(0n);
    }
  });

  it('the population mix sums to everyone', () => {
    expect(SUPPLY_MIX.reduce((s, c) => s + c.share, 0)).toBeCloseTo(1, 10);
  });

  it('the burn is a visible sink — DERIVED figures, pinned so a rule change is noticed', () => {
    const year = (y: number) => {
      const yr = rows.slice((y - 1) * 12, y * 12);
      const sum = (k: 'grantsMilli' | 'mintedMilli' | 'burnedMilli') => yr.reduce((s, r) => s + r[k], 0n);
      return { grants: sum('grantsMilli'), minted: sum('mintedMilli'), burned: sum('burnedMilli') };
    };
    const y1 = year(1);
    // Year 1 (UNIT): grants 1.11e12, read mint 1.33e8, burn 4.35e9.
    expect(y1.grants).toBe(MINT_AMOUNT * 1_110_000n);
    const burnShare = Number(y1.burned) / Number(y1.grants + y1.minted);
    expect(burnShare).toBeGreaterThan(0.003);        // ~0.39% of what was created
    expect(burnShare).toBeLessThan(0.005);
    // Under this mix storage outweighs reading ~33×: the 1% storing 2 TB pay most of it.
    expect(Number(y1.burned) / Number(y1.minted)).toBeGreaterThan(20);
    // …until their grants run out (~49 months at 2 TB): the sink shrinks as they lapse.
    expect(year(5).burned).toBeLessThan(y1.burned);
  });
});
