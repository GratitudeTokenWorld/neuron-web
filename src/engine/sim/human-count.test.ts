import { describe, it, expect } from 'vitest';
import {
  OpenLog, headValid, inLog, countFromHeads, headsEquivocate, measureLogs, headVerifyMs, headBytes,
  countingRules, auditCatchProbability, auditCatchMeasured, hideableShare,
  wilson, wilsonCoverage, sampleForRelativeError, sampleForMargin, prefixDensityError, prefixBitsFor, withholdAll,
  canCountAsActive, ACTIVITY_RULES, sampledSumError, attestersNeeded, candidates, type ScaleInputs,
} from './human-count.js';
import { generateKeyPair, sign } from '../core/keys.js';
import { measureBlockSizes, measureBuiltCheckpoint, sizeOf } from './chain-retention.js';
import { hash, utf8ToBytes } from '../core/hash.js';

/* eslint-disable no-console */

/**
 * D29 — counting humans at scale. Hypotheses H-29a…f are stated in
 * human-count.ts; each block below is one of them. Run with
 * --reporter=verbose for the tables
 * (docs/research/2026-12-21/D29-counting-humans.md quotes them).
 */

const DAY = 24 * 3600 * 1000;
const leaf = (i: number): Uint8Array => hash(utf8ToBytes(`open-${i}`));

describe('H-29a — count by judge: a partition, no dedup', () => {
  it('the by-judge sum is the number of opens; the by-signer sum is k times it', () => {
    for (const [attesters, k] of [[2, 2], [5, 2], [40, 2], [40, 3]] as const) {
      const r = countingRules(100_000, attesters, k);
      expect(r.byJudge).toBe(100_000);
      expect(r.bySigner).toBe(100_000 * k);
      expect(r.perAttester.length).toBe(attesters);
    }
  });
});

describe('H-29b — the open log: a counter that can be checked', () => {
  it('MEASURED: proof and head bytes on real logs', () => {
    const rows = measureLogs([1, 2, 16, 1_000, 4_096, 10_000, 16_384]);
    console.log('\n  log size   proof hashes   proof bytes   signed head bytes');
    for (const r of rows) console.log(`  ${String(r.size).padStart(8)} ${String(r.proofHashes).padStart(14)} ${String(r.proofBytes).padStart(13)} ${String(r.headBytes).padStart(19)}`);
    for (const r of rows) {
      expect(r.verified).toBe(true);
      expect(r.proofHashes).toBeLessThanOrEqual(Math.ceil(Math.log2(Math.max(1, r.size))));
      expect(r.proofBytes).toBe(r.proofHashes * 32);
    }
    // A head does not grow with its log beyond the size varint: 1 B → 3 B from 1 to 16,384 leaves.
    expect(rows.at(-1)!.headBytes - rows[0]!.headBytes).toBe(2);
    expect(rows.at(-1)!.headBytes).toBeLessThan(150);
    expect(rows.find((r) => r.size === 16_384)!.proofHashes).toBe(14);
  });

  it('a wrong leaf, index or proof is refused', () => {
    const log = new OpenLog('testnet', generateKeyPair());
    for (let i = 0; i < 100; i++) log.append(leaf(i));
    const head = log.head(3), proof = log.prove(42);
    expect(inLog(head, leaf(42), 42, proof)).toBe(true);
    expect(inLog(head, leaf(43), 42, proof)).toBe(false);
    expect(inLog(head, leaf(42), 41, proof)).toBe(false);
    expect(inLog(head, leaf(42), 42, proof.slice(1))).toBe(false);
    // The SIZE is bound by the head's signature, not by the proof: an audit path for leaf 42 is the
    // same in a tree of 99 and of 100, so a verifier must check the head first.
    expect(inLog({ ...head, size: 99 }, leaf(42), 42, proof)).toBe(true);
    expect(headValid({ ...head, size: 99 }, 'testnet', new Set([head.attester]))).toBe(false);
    expect(headValid(head, 'testnet', new Set([head.attester]))).toBe(true);
  });

  it('the count is the sum of ONE valid head per trusted attester — forged, foreign, repeated or missing heads give no count', () => {
    const keys = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
    const trusted = new Set(keys.map((k) => k.pub));
    const logs = keys.map((k) => new OpenLog('testnet', k));
    [70, 20, 10].forEach((n, a) => { for (let i = 0; i < n; i++) logs[a]!.append(leaf(a * 1000 + i)); });
    const heads = logs.map((l) => l.head(5));
    expect(countFromHeads(heads, 'testnet', trusted, 5)).toBe(100);
    expect(countFromHeads(heads.slice(0, 2), 'testnet', trusted, 5)).toBeUndefined();          // one missing: no count, not 90
    expect(countFromHeads([...heads, heads[0]!], 'testnet', trusted, 5)).toBeUndefined();      // repeated
    expect(countFromHeads(heads, 'mainnet', trusted, 5)).toBeUndefined();                      // another network
    expect(countFromHeads(heads, 'testnet', trusted, 6)).toBeUndefined();                      // another period
    const inflated = { ...heads[2]!, size: 10_000_000 };                                       // a size its signature does not cover
    expect(headValid(inflated, 'testnet', trusted)).toBe(false);
    expect(countFromHeads([heads[0]!, heads[1]!, inflated], 'testnet', trusted, 5)).toBeUndefined();
    const stranger = new OpenLog('testnet', generateKeyPair()); stranger.append(leaf(1));
    expect(countFromHeads([heads[0]!, heads[1]!, stranger.head(5)], 'testnet', trusted, 5)).toBeUndefined();
  });

  it('two heads for one size with different roots convict their signer', () => {
    const key = generateKeyPair(), trusted = new Set([key.pub]);
    const a = new OpenLog('testnet', key), b = new OpenLog('testnet', key);
    for (let i = 0; i < 8; i++) { a.append(leaf(i)); b.append(leaf(i === 5 ? 500 : i)); }
    expect(headsEquivocate(a.head(1), b.head(1), 'testnet', trusted)).toBe(true);
    expect(headsEquivocate(a.head(1), a.head(1), 'testnet', trusted)).toBe(false);
  });

  it('MEASURED: verifying a head costs one P-256 check (machine-dependent)', () => {
    const ms = headVerifyMs(20);
    console.log(`\n  one signed head: ${ms.toFixed(2)} ms to verify on this machine`);
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThan(250);
  });
});

describe('H-29c — inflating a log, and the audit that catches it', () => {
  it('the measured catch rate matches 1 − (1 − f)^s', () => {
    console.log('\n  padded share   audits   caught (formula)   caught (measured, 4,000 audits)');
    for (const [f, s] of [[0.10, 10], [0.01, 100], [0.01, 500], [0.001, 1_000], [0.0001, 1_000]] as const) {
      const formula = auditCatchProbability(f, s), measured = auditCatchMeasured(f, s, 4_000);
      console.log(`  ${(f * 100).toFixed(2).padStart(10)} % ${String(s).padStart(8)} ${(formula * 100).toFixed(1).padStart(15)} % ${(measured * 100).toFixed(1).padStart(18)} %`);
      expect(Math.abs(measured - formula)).toBeLessThan(0.03);
    }
  });

  it('what one attester can hide from s audits (even odds)', () => {
    console.log('\n  audits → largest padding that survives with probability ½');
    for (const s of [100, 1_000, 10_000, 100_000]) console.log(`  ${String(s).padStart(7)} → ${(hideableShare(s) * 100).toFixed(4)} %`);
    expect(hideableShare(1_000)).toBeCloseTo(0.000693, 5);
    expect(hideableShare(100_000) * 1e10).toBeLessThan(70_000);            // < 70k invented humans of 10¹⁰
  });
});

describe('H-29d — sampling the ACTIVE share from the logs', () => {
  it('the Wilson interval covers the truth at its nominal rate', () => {
    console.log('\n  active share   sample    z      coverage   mean half-width');
    for (const [p, n, z, nominal] of [[0.3, 2_000, 1.96, 0.95], [0.3, 16_590, 2.576, 0.99], [0.05, 16_590, 2.576, 0.99], [0.6, 16_590, 2.576, 0.99]] as const) {
      const c = wilsonCoverage(p, n, z, 2_000);
      console.log(`  ${(p * 100).toFixed(0).padStart(10)} % ${String(n).padStart(8)} ${z.toFixed(3).padStart(7)} ${(c.coverage * 100).toFixed(1).padStart(9)} % ${(c.meanHalfWidth * 100).toFixed(2).padStart(12)} pts`);
      expect(c.coverage).toBeGreaterThan(nominal - 0.015);
    }
  });

  it('sample sizes: ± 1 point on a share needs 16,590 at 99 %; ± 1 % OF the active count needs more the rarer activity is', () => {
    expect(sampleForMargin(0.01, 2.576)).toBe(16_590);
    expect(sampleForMargin(0.01, 1.96)).toBe(9_604);
    expect(Math.abs(sampleForMargin(0.001, 2.576) - 1_658_944)).toBeLessThanOrEqual(1);   // ± 0.1 point: 100× the sample
    console.log('\n  to know the ACTIVE COUNT to ± 1 % (99 %): active share → sample');
    for (const p of [0.05, 0.1, 0.3, 0.6]) console.log(`  ${(p * 100).toFixed(0).padStart(4)} % → ${sampleForRelativeError(p, 0.01, 2.576).toLocaleString('en-US')}`);
    expect(sampleForRelativeError(0.3, 0.01, 2.576)).toBe(154_835);
    const w = wilson(300, 1_000, 1.96);
    expect(w.lo).toBeLessThan(0.3); expect(w.hi).toBeGreaterThan(0.3);
  });

  it('with no index: a random id-prefix slice estimates N to 1/√(accounts in the slice)', () => {
    const r = prefixDensityError(1_000_000, 7, 400);
    console.log(`\n  1,000,000 accounts, a 7-bit prefix (${r.expectedCount.toFixed(0)} in the slice): RMS error ${(r.rmsRelError * 100).toFixed(2)} % (predicted ${(r.predicted * 100).toFixed(2)} %)`);
    expect(Math.abs(r.rmsRelError - r.predicted) / r.predicted).toBeLessThan(0.15);
    console.log('  population → prefix bits → accounts in the slice → error');
    for (const n of [1e9, 1e10]) {
      const b = prefixBitsFor(n, 10_000);
      console.log(`  ${n.toExponential(0)} → ${b.bits} bits → ${Math.round(b.count).toLocaleString('en-US')} → ${(b.relError * 100).toFixed(2)} %`);
      expect(b.relError).toBeLessThanOrEqual(0.01);
    }
    expect(prefixBitsFor(1e10, 10_000).bits).toBe(19);
  });

  it('withholding: a sampled human disappears only if EVERY holder asked withholds it', () => {
    expect(withholdAll(1, 2)).toBe(1);                                      // today: two relays, one operator
    expect(withholdAll(0.3, 10)).toBeLessThan(1e-5);                        // ten independent holders, 30 % hostile
    expect(withholdAll(0.3, 2)).toBeCloseTo(0.09, 12);
  });
});

describe('H-29e — "active" needs a cosigner-dated record', () => {
  it('an account idle through the window can date an OWN-clock block into it afterwards; a cosigned record it cannot', () => {
    const from = 100 * DAY, to = 130 * DAY;                                 // a 30-day window
    const headTs = 10 * DAY;                                                // last wrote long before it
    const afterClose = to + 20 * DAY;
    expect(canCountAsActive('own', headTs, afterClose, from, to)).toBe(true);        // retroactive activity
    expect(canCountAsActive('cosigned', headTs, afterClose, from, to)).toBe(false);
    // Inside the window both work; one cosign window past the close is the slack.
    expect(canCountAsActive('cosigned', headTs, from + DAY, from, to)).toBe(true);
    expect(canCountAsActive('cosigned', headTs, to + ACTIVITY_RULES.cosignWindowMs - 1, from, to)).toBe(true);
    expect(canCountAsActive('cosigned', headTs, to + ACTIVITY_RULES.cosignWindowMs + 1, from, to)).toBe(false);
    // An account that already wrote AFTER the window cannot go back under either rule (T1).
    expect(canCountAsActive('own', to + DAY, afterClose, from, to)).toBe(false);
  });
});

describe('H-29f — a money sum cannot be sampled (the first statement was FALSIFIED; the corrected one is pinned)', () => {
  it('a 16,590-account sample of heavy-tailed charges misses the total by a few percent, with no bound', () => {
    const heavier = sampledSumError(1.2, 16_590, 300), heavy = sampledSumError(1.5, 16_590, 300), mild = sampledSumError(3, 16_590, 300);
    console.log('\n  sampled total of Pareto charges, n = 16,590, 300 trials:   α    median    90th pct    worst');
    for (const [a, r] of [[1.2, heavier], [1.5, heavy], [3, mild]] as const) console.log(`  ${''.padEnd(58)} ${a.toFixed(1)}  ${(r.medianAbsRelError * 100).toFixed(2).padStart(6)} %  ${(r.p90AbsRelError * 100).toFixed(2).padStart(7)} %  ${(r.maxAbsRelError * 100).toFixed(1).padStart(6)} %`);
    // The first hypothesis ("tens of percent"; falsified if the median is under 5 %) is false at α = 1.5:
    expect(heavy.medianAbsRelError).toBeLessThan(0.05);
    // What stands: ~10× a mild tail's error, and a worst case several times the median.
    expect(heavy.medianAbsRelError).toBeGreaterThan(mild.medianAbsRelError * 5);
    expect(heavy.maxAbsRelError).toBeGreaterThan(heavy.medianAbsRelError * 4);
    expect(heavier.medianAbsRelError).toBeGreaterThan(heavy.medianAbsRelError);
    // A head-count has no such tail: every human is worth exactly one.
    expect(wilsonCoverage(0.3, 16_590, 2.576, 300).meanHalfWidth).toBeLessThan(0.01);
  });
});

describe('the candidates at 10⁹ and 10¹⁰ (DERIVED from the labelled inputs)', () => {
  // MEASURED: a real attested open and a real 2-cosigner checkpoint, in the shipping binary codec.
  const chains = measureBlockSizes();
  const openBytes = sizeOf(chains.sizes, 'open').binary, checkpointBytes = measureBuiltCheckpoint(chains).block.binary;
  const base = (humans: number): ScaleInputs => {
    const log = new OpenLog('testnet', generateKeyPair()); log.append(leaf(0));
    return {
      humans, headBytes: headBytes(log.head(1)) + 4,                         // + the size varint at 10⁹–10¹⁰ per attester
      enrolYears: 10, judgeSecondsPerOpen: 45, workersPerAttester: 8,
      shards: 4_096, committeeSigs: 67, openBytes, checkpointBytes, activeShare: 0.3,
    };
  };

  it('MEASURED inputs: an open block and a checkpoint block', () => {
    console.log(`\n  open ${openBytes} B, checkpoint ${checkpointBytes} B (binary)`);
    expect([688, 689]).toContain(checkpointBytes);   // one byte less in 2 of 100 runs: a number in shortest form. 620 B in statement v3: + the genesis and the state hash (§4.6)
    expect(openBytes).toBe(566);
  });

  it('attesters follow the enrolment RATE, not the population', () => {
    const a9 = attestersNeeded(base(1e9)), a10 = attestersNeeded(base(1e10));
    console.log(`\n  10⁹ in 10 years: ${a9.opensPerSecond.toFixed(1)} opens/s → ${a9.attesters} attesters;  10¹⁰: ${a10.opensPerSecond.toFixed(1)} opens/s → ${a10.attesters} attesters (45 s a session, 8 workers each — ASSUMED)`);
    expect(a10.attesters).toBe(179);
    expect(a9.attesters).toBe(18);
    // Once everyone is enrolled only births enrol (~130 M a year, ASSUMED): 4/s.
    expect(attestersNeeded({ humans: 130e6, enrolYears: 1, judgeSecondsPerOpen: 45, workersPerAttester: 8 }).attesters).toBe(24);
  });

  it('the table', () => {
    for (const n of [1e9, 1e10]) {
      const rows = candidates(base(n), 55_300);
      console.log(`\n  N = ${n.toExponential(0)} — candidate / exact / light-client bytes / order / heaviest party / note`);
      for (const r of rows) console.log(`  ${r.candidate.padEnd(52)} ${r.exact ? 'exact   ' : 'estimate'} ${r.lightClientBytes.toLocaleString('en-US', { maximumFractionDigits: 0 }).padStart(13)} B  ${r.orderInN.padEnd(14)} ${r.heaviestParty}; ${r.note}`);
      const byLogs = rows.find((r) => r.candidate.startsWith('per-attester'))!;
      expect(byLogs.lightClientBytes).toBeLessThan(30_000);                 // ≤ 179 heads
      expect(rows.find((r) => r.candidate.startsWith('today'))!.orderInN).toBe('O(N)');
      expect(rows.find((r) => r.candidate.startsWith('per-shard'))!.lightClientBytes).toBeGreaterThan(20e6);
    }
    // The sample's bytes do not move with N beyond the proof depth: 55,300 × 30 % × (open + depth × 32 + checkpoint).
    const s9 = candidates(base(1e9), 55_300).find((r) => r.candidate.startsWith('sample'))!;
    const s10 = candidates(base(1e10), 55_300).find((r) => r.candidate.startsWith('sample'))!;
    expect(s10.lightClientBytes / s9.lightClientBytes).toBeLessThan(1.02);
    expect(s10.lightClientBytes).toBeLessThan(40e6);
  });

  it('a head signed for one size cannot be re-used for another', () => {
    const key = generateKeyPair();
    const log = new OpenLog('testnet', key); log.append(leaf(0));
    const head = log.head(1);
    expect(headValid({ ...head, sig: sign('other', key.priv) }, 'testnet', new Set([key.pub]))).toBe(false);
  });
});
