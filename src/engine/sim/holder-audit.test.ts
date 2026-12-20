import { describe, it, expect } from 'vitest';
import {
  MiB, GiB, AUDIT_DEADLINE_MS, CO_HOLDERS, DEVICE_CLASSES, FILE_MIXES, FAILURES_BEFORE_EVICTION,
  challengeWireBytes, measureHashThroughput, auditLoad, distinctPeers, passProbability, sourceAvailability,
  daysToFirstFailure, expectedChallengesToEviction, simulateEviction, borrowBytesPerDay, borrowBreakEven,
  proxyCapacityGiB, answerMs, sourceReadPattern, mergeStats, runHollowScenario,
} from './holder-audit.js';

/* eslint-disable no-console */

/**
 * D22 — co-holder audits and hollow copies. Hypotheses H-22g…l are stated in
 * holder-audit.ts. Run with --reporter=verbose for the tables
 * (docs/research/2026-12-21/D22-paying-for-holding.md quotes them).
 */

const hashRate = measureHashThroughput();
const fmtB = (b: number): string => (b >= GiB ? `${(b / GiB).toFixed(1)} GiB` : b >= MiB ? `${(b / MiB).toFixed(1)} MiB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KiB` : `${Math.round(b)} B`);
const FLEET = 1_000_000;

describe('the challenge — MEASURED sizes and hash speed', () => {
  it('a one-piece challenge is under 100 B each way and the answer does not grow', () => {
    const one = challengeWireBytes(1);
    const eight = challengeWireBytes(8);
    console.log(`\n  challenge: ${one.request} B request (1 piece), ${eight.request} B (8 pieces); ${one.response} B answer`);
    console.log(`  SHA-256 on this machine (engine hash, MEASURED): ${(hashRate / MiB).toFixed(0)} MiB/s`);
    expect(one.request).toBeLessThan(100);
    expect(one.response).toBe(32);
    expect(eight.response).toBe(32);
    expect(hashRate).toBeGreaterThan(1 * MiB);
  });
});

describe('H-22j — audit load per node', () => {
  const base = { fleet: FLEET, pieces: 1, pieceBytes: 1 * MiB };

  it('"every co-holder of every file, daily" is thousands of dials a day for a phone of small files', () => {
    const phone = DEVICE_CLASSES[1]!;
    const l = auditLoad({ ...base, heldBytes: 10 * GiB, meanFileBytes: FILE_MIXES.photos, cadence: { kind: 'every-pair-daily' }, hashBytesPerSec: hashRate * phone.hashFactor });
    expect(l.files).toBe(3413);
    expect(l.pairs).toBe(3413 * CO_HOLDERS);
    expect(l.dialsPerDay).toBeGreaterThan(1_000);
    // …and it grows with what is held, not with the network: O(own + held).
    const big = auditLoad({ ...base, fleet: FLEET * 1000, heldBytes: 10 * GiB, meanFileBytes: FILE_MIXES.photos, cadence: { kind: 'every-pair-daily' }, hashBytesPerSec: hashRate });
    expect(big.challengesPerDay).toBe(l.challengesPerDay);
    expect(big.stateEntries).toBeLessThanOrEqual(l.pairs);
  });

  it('a daily budget makes the load constant, whatever is held', () => {
    const a = auditLoad({ ...base, heldBytes: 10 * GiB, meanFileBytes: FILE_MIXES.photos, cadence: { kind: 'budget', perDay: 48 }, hashBytesPerSec: hashRate });
    const b = auditLoad({ ...base, heldBytes: 10_000 * GiB, meanFileBytes: FILE_MIXES.photos, cadence: { kind: 'budget', perDay: 48 }, hashBytesPerSec: hashRate });
    expect(a.challengesPerDay).toBe(48);
    expect(b.challengesPerDay).toBe(48);
    expect(b.wireBytesPerDay).toBe(a.wireBytesPerDay);
    // The price: one copy of one file is looked at less often the more files there are.
    expect(b.slotIntervalDays).toBeGreaterThan(a.slotIntervalDays * 900);
  });

  it('prints the load table by device class and file mix', () => {
    console.log(`\n  fleet ${FLEET.toLocaleString('en')} providers, 1 piece of ≤ 1 MiB per challenge. Per node per day:`);
    console.log('  device                  holds     files of    cadence            challenges   dials    wire       hashed     CPU s   one copy audited every');
    for (const d of DEVICE_CLASSES) {
      for (const [mix, mean] of Object.entries(FILE_MIXES)) {
        for (const cadence of [{ kind: 'every-pair-daily' } as const, { kind: 'budget', perDay: 48 } as const]) {
          const l = auditLoad({ ...base, heldBytes: d.offeredGiB * GiB, meanFileBytes: mean, cadence, hashBytesPerSec: hashRate * d.hashFactor });
          const every = l.slotIntervalDays < 1 ? `${(l.slotIntervalDays * 24).toFixed(1)} h` : `${l.slotIntervalDays.toFixed(1)} d`;
          console.log(`  ${d.name.padEnd(22)} ${(String(d.offeredGiB) + ' GiB').padStart(10)}  ${mix.padEnd(8)}  ${(cadence.kind === 'budget' ? 'budget 48/day' : 'every pair daily').padEnd(17)} ${String(l.challengesPerDay).padStart(11)} ${String(Math.round(l.dialsPerDay)).padStart(8)} ${fmtB(l.wireBytesPerDay).padStart(10)} ${fmtB(l.hashedBytesPerDay).padStart(10)} ${l.cpuSecondsPerDay.toFixed(1).padStart(8)}   ${every}`);
        }
      }
    }
    expect(distinctPeers(100, 11)).toBeLessThanOrEqual(10);
  });
});

describe('H-22g — detection: fast without a source, never with a reliable one', () => {
  it('the eviction formula matches a seeded simulation', () => {
    for (const pass of [0, 0.5, 0.9]) {
      const formula = expectedChallengesToEviction(pass);
      const sim = simulateEviction({ pass, trials: 20_000, seed: 7 });
      expect(Math.abs(sim - formula) / formula).toBeLessThan(0.05);
    }
    expect(FAILURES_BEFORE_EVICTION).toBe(2);
    expect(expectedChallengesToEviction(0)).toBe(2);
  });

  it('prints days to eviction of one copy, by pieces sampled, share really held and the source', () => {
    console.log('\n  one copy challenged 9× a day (each co-holder once). Mean days until 2 consecutive failures:');
    console.log('  held    source                         s=1        s=4       s=16');
    const sources: Array<[string, number]> = [
      ['none', 0],
      ['one phone accomplice (60 % up)', 0.6],
      ['one desktop accomplice (95 %)', 0.95],
      ['one server accomplice (99.9 %)', 0.999],
      ['open reads: 9 phones (any up)', sourceAvailability(0.6, 9)],
    ];
    for (const held of [0, 0.5, 0.9]) {
      for (const [name, a] of sources) {
        const cells = [1, 4, 16].map((s) => {
          const days = expectedChallengesToEviction(passProbability(held, a, s)) / CO_HOLDERS;
          return (days > 36_500 ? '> 100 y' : days >= 1 ? `${days.toFixed(1)} d` : `${(days * 24).toFixed(1)} h`).padStart(10);
        });
        console.log(`  ${String(held * 100).padStart(3)} %   ${name.padEnd(30)} ${cells.join(' ')}`);
      }
    }
    // No bytes, no source: gone in hours at any sampling rate.
    expect(expectedChallengesToEviction(passProbability(0, 0, 1)) / CO_HOLDERS).toBeLessThan(1);
    // 90 % held, no source: s decides — one piece a challenge takes ~12 days, sixteen under 1.
    expect(expectedChallengesToEviction(passProbability(0.9, 0, 1)) / CO_HOLDERS).toBeGreaterThan(7);
    expect(expectedChallengesToEviction(passProbability(0.9, 0, 16)) / CO_HOLDERS).toBeLessThan(1);
    // No bytes at all, a 99.9 % source, one piece: centuries.
    expect(expectedChallengesToEviction(passProbability(0, 0.999, 1)) / CO_HOLDERS).toBeGreaterThan(365 * 100);
    // Open reads make every other holder a source: nine phones are as good as a server.
    expect(sourceAvailability(0.6, 9)).toBeGreaterThan(0.999);
    expect(daysToFirstFailure({ pass: 1, challengesPerDay: 9, confidence: 0.95 })).toBe(Infinity);
  });
});

describe('H-22h — the deadline only chooses how fast the source must be', () => {
  const SBC_DISK = 20 * MiB, FAST_DISK = 200 * MiB;
  const sbc = { hashBytesPerSec: hashRate * 0.1, diskBytesPerSec: SBC_DISK, rttMs: 150 };
  const borrower = { hashBytesPerSec: hashRate, diskBytesPerSec: FAST_DISK, rttMs: 150, sourceRttMs: 50 };

  it('prints answer times: an honest single-board computer against a borrower, by challenge size and source uplink', () => {
    console.log(`\n  deadline ${AUDIT_DEADLINE_MS} ms (CODE). ASSUMED: SBC disk 20 MiB/s and hash at 0.1× this machine; RTT 150 ms.`);
    console.log('  challenge    honest SBC    borrower ← 10 Mbit/s    ← 20 Mbit/s    ← 100 Mbit/s    ← 1 Gbit/s');
    for (const bytes of [256 * 1024, 1 * MiB, 8 * MiB, 32 * MiB, 64 * MiB]) {
      const h = answerMs({ bytes, ...sbc });
      const cells = [10, 20, 100, 1000].map((u) => `${Math.round(answerMs({ bytes, ...borrower, sourceUplinkMbps: u }))} ms`.padStart(14));
      console.log(`  ${fmtB(bytes).padStart(9)} ${(Math.round(h) + ' ms').padStart(13)} ${cells.join(' ')}`);
    }
    // Up to a whole 8 MiB chunk, a borrower on an ordinary home uplink is inside the deadline.
    expect(answerMs({ bytes: 8 * MiB, ...borrower, sourceUplinkMbps: 20 })).toBeLessThan(AUDIT_DEADLINE_MS);
    // 32 MiB: the honest SBC still answers in time, the borrower with a 20 Mbit/s source no longer does…
    expect(answerMs({ bytes: 32 * MiB, ...sbc })).toBeLessThan(AUDIT_DEADLINE_MS);
    expect(answerMs({ bytes: 32 * MiB, ...borrower, sourceUplinkMbps: 20 })).toBeGreaterThan(AUDIT_DEADLINE_MS);
    // …but a datacentre source beats the honest device at every size: no deadline removes it.
    for (const bytes of [1 * MiB, 8 * MiB, 32 * MiB, 64 * MiB, 512 * MiB]) {
      expect(answerMs({ bytes, ...borrower, sourceUplinkMbps: 1000 })).toBeLessThan(answerMs({ bytes, ...sbc }));
    }
    // And a disk that has to spin up (ASSUMED 8 s) fails the same deadline while holding everything.
    expect(answerMs({ bytes: 1 * MiB, hashBytesPerSec: hashRate, diskBytesPerSec: 100 * MiB, rttMs: 50, wakeMs: 8_000 })).toBeGreaterThan(AUDIT_DEADLINE_MS);
  });
});

describe('H-22i — borrowing costs bandwidth, not money, on a flat-rate link', () => {
  const audit = { challengesOnFilePerDay: CO_HOLDERS, pieces: 1, pieceBytes: 1 * MiB };

  it('prints hold vs borrow per file per month, by device class (ASSUMED prices)', () => {
    console.log('\n  9 challenges a day per file, 1 piece of ≤ 1 MiB. USD per month, and borrowed bytes ÷ file size:');
    console.log('  device                   file        hold $      borrow $    cheaper   borrowed/file   files above … are cheaper to borrow');
    for (const d of DEVICE_CLASSES) {
      for (const fileBytes of [3 * MiB, 64 * MiB, 1 * GiB, 16 * GiB]) {
        const b = borrowBreakEven(d, { fileBytes, ...audit });
        console.log(`  ${d.name.padEnd(22)} ${fmtB(fileBytes).padStart(9)}  ${b.holdUsdPerMonth.toFixed(6).padStart(10)}  ${b.borrowUsdPerMonth.toFixed(6).padStart(10)}  ${b.cheaper.padEnd(8)} ${b.borrowedPerMonthOverFile.toFixed(2).padStart(10)}×     ${b.breakEvenFileBytes === 0 ? 'every file' : fmtB(b.breakEvenFileBytes)}`);
      }
    }
    const flat = DEVICE_CLASSES.filter((d) => d.fetchUsdPerGiB === 0);
    expect(flat.length).toBe(5);
    for (const d of flat) {
      expect(borrowBreakEven(d, { fileBytes: 3 * MiB, ...audit }).breakEvenFileBytes).toBe(0);
      expect(borrowBreakEven(d, { fileBytes: 1 * GiB, ...audit }).cheaper).toBe('borrow');
    }
    // Metered mobile data: holding wins for every file the network can carry (≤ 16 GiB).
    const mobile = DEVICE_CLASSES[0]!;
    expect(borrowBreakEven(mobile, { fileBytes: 16 * GiB, ...audit }).cheaper).toBe('hold');
    // A 3 MiB file gives up 1 MiB nine times a day: 90× its size a month.
    expect(borrowBreakEven(mobile, { fileBytes: 3 * MiB, ...audit }).borrowedPerMonthOverFile).toBe(90);
    // A cloud SOURCE pays egress to be borrowed from: about 1.3 US cents a month per file, whatever its size above 1 MiB.
    const cloud = DEVICE_CLASSES[5]!;
    expect(borrowBreakEven(cloud, { fileBytes: 1 * GiB, ...audit }).sourceUsdPerMonth).toBeCloseTo(0.0132, 3);
    expect(borrowBreakEven(cloud, { fileBytes: 1 * GiB, ...audit }).cheaper).toBe('borrow');
    expect(borrowBytesPerDay({ fileBytes: 1 * GiB, ...audit })).toBe(9 * MiB);
  });

  it('what bounds a hollow holder is its downlink: GiB it can answer for without holding any', () => {
    console.log('\n  share of claimed bytes challenged per day → GiB a 100 Mbit/s downlink can answer for with no disk');
    for (const f of [0.0001, 0.001, 0.01, 0.035, 0.1]) console.log(`  ${(f * 100).toFixed(2).padStart(6)} % / day   ${Math.round(proxyCapacityGiB(100, f)).toLocaleString('en').padStart(12)} GiB`);
    // 1 MiB per GiB-file per co-holder per day is 0.9 % a day: ~114 TiB of claimed copies per 100 Mbit/s.
    expect(proxyCapacityGiB(100, 9 * MiB / GiB)).toBeGreaterThan(100_000);
  });

  it('the source cannot tell: with open reads the fetches spread over nine holders', () => {
    const open = sourceReadPattern({ challengesOnFilePerDay: CO_HOLDERS, pieces: 1, sources: 9, organicReadsPerDay: 0 });
    const hot = sourceReadPattern({ challengesOnFilePerDay: CO_HOLDERS, pieces: 1, sources: 9, organicReadsPerDay: 100 });
    const accomplice = sourceReadPattern({ challengesOnFilePerDay: CO_HOLDERS, pieces: 1, sources: 1, organicReadsPerDay: 0 });
    console.log(`\n  per real holder per shared file per day: ${open.borrowReadsPerSourcePerDay} extra ranged read (cold file: ${(open.shareOfReads * 100).toFixed(0)} % of its reads; a file read 100×/day: ${(hot.shareOfReads * 100).toFixed(1)} %)`);
    console.log(`  authenticated reads + no-serve rule: one accomplice serves all ${accomplice.borrowReadsPerSourcePerDay} a day, seen by nobody else`);
    expect(open.borrowReadsPerSourcePerDay).toBe(1);
    expect(hot.shareOfReads).toBeLessThan(0.01);
    expect(accomplice.borrowReadsPerSourcePerDay).toBe(9);
  });
});

describe('H-22k — co-failure merges a hollow holder with a flaky accomplice, not with a server', () => {
  it('drives the shipping FailureCorrelation (7-day window, 3 joint failures, phi ≥ 0.8)', () => {
    const rows: Array<[string, number]> = [['phone (60 % up)', 0.6], ['laptop (80 %)', 0.8], ['desktop (95 %)', 0.95], ['server (99.9 %)', 0.999]];
    console.log('\n  accomplice         merged within 90 days   median days   │ control: two honest holders, same uptimes');
    const out = new Map<string, { merged: number; medianDays: number }>();
    for (const [name, up] of rows) {
      const m = mergeStats({ accompliceUptime: up, hollowUptime: 0.95, maxDays: 90, trials: 30 });
      const c = mergeStats({ accompliceUptime: up, hollowUptime: up, independent: true, maxDays: 90, trials: 30 });
      out.set(name, m);
      console.log(`  ${name.padEnd(18)} ${(m.merged * 100).toFixed(0).padStart(12)} %  ${(Number.isFinite(m.medianDays) ? m.medianDays.toFixed(1) : '—').padStart(16)}     │ ${(c.merged * 100).toFixed(0)} % merged`);
    }
    expect(out.get('phone (60 % up)')!.merged).toBe(1);
    expect(out.get('phone (60 % up)')!.medianDays).toBeLessThan(7);
    expect(out.get('server (99.9 %)')!.merged).toBe(0);
  });
});

describe('H-22l — durability follows the share of hollow holders', () => {
  it('prints real copies behind a counted 10, by hollow share (shipping planRepair + lease)', () => {
    console.log('\n  150 objects, 300 nodes, 30 days, churn 2 %/h, return 10 %/h, repair ample:');
    console.log('  hollow share   counted (owner sees)   real copies (mean)   min   hours < 5 real   hours < 2 real   objects ever at 0 real');
    const rows = [0, 0.1, 0.3, 0.5, 0.7, 0.9].map((x) => {
      const r = runHollowScenario({ objects: 150, fleet: 300, hollowShare: x, churnPerTick: 0.02, rejoinPerTick: 0.10, repairPerTick: 200, ticks: 720, seed: 5 });
      console.log(`  ${(x * 100).toFixed(0).padStart(8)} %   ${r.meanCounted.toFixed(1).padStart(14)}   ${r.meanReal.toFixed(1).padStart(18)}   ${String(r.minReal).padStart(8)}   ${(r.belowRelease * 100).toFixed(1).padStart(10)} %   ${(r.belowMin * 100).toFixed(1).padStart(11)} %   ${String(r.everZeroReal).padStart(12)}`);
      return { x, r };
    });
    const at = (x: number) => rows.find((r) => r.x === x)!.r;
    // No hollow holders: the shipping repair keeps ten real copies and loses nothing.
    expect(at(0).meanReal).toBeGreaterThan(9.5);
    expect(at(0).everZeroReal).toBe(0);
    // Half hollow: the owner still counts ~10, about half are real.
    expect(at(0.5).meanCounted).toBeGreaterThan(9);
    expect(at(0.5).meanReal).toBeLessThan(6);
    // Real copies fall with the share, monotonically.
    for (let i = 1; i < rows.length; i++) expect(rows[i]!.r.meanReal).toBeLessThan(rows[i - 1]!.r.meanReal);
    // At 90 % some objects have no real copy left at some hour.
    expect(at(0.9).everZeroReal).toBeGreaterThan(0);
  }, 120_000);
});
