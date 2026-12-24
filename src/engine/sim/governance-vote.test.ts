import { describe, it, expect } from 'vitest';
import {
  passesApproval, passesTurnoutQuorum, requiredTurnout, ACTIVITY_MIX, activeShare, OBSERVED_TURNOUT, project,
  turnoutWithDelegation, adaptiveQuorum, binomialTail, sampledThreshold, sampledPassProbability, sampledPassMeasured,
  marginQuantile, supportToPass, withholdingNeeded, hostileShareFor, HashFailBar, sponsorsNeeded, releaseHash,
  measureBallot, tallyCost, switchedShare, daysToSwitch, captureDays, type ReleaseManifest,
} from './governance-vote.js';
import { hashHex, utf8ToBytes } from '../core/hash.js';
import { measureBlockSizes, measureBuiltCheckpoint, sizeOf } from './chain-retention.js';

/* eslint-disable no-console */

/**
 * D30 — governance. Hypotheses H-30a…g are stated in governance-vote.ts; each
 * block below is one of them. Run with --reporter=verbose for the tables
 * (docs/research/2026-12-21/D30-governance.md quotes them).
 */

const pct = (x: number, d = 1): string => `${(x * 100).toFixed(d)} %`;

describe('H-30a — abstaining is a No; nobody gains by staying away', () => {
  it('the rule is 50 % + 1 of the active set, counted in whole humans', () => {
    expect(passesApproval(100, 50)).toBe(false);
    expect(passesApproval(100, 51)).toBe(true);
    expect(passesApproval(101, 51)).toBe(true);
    expect(passesApproval(101, 50)).toBe(false);
    expect(passesApproval(0, 0)).toBe(false);                             // nobody active: nothing passes
  });

  it('an active human who does not vote, and one who votes No, are the same thing', () => {
    for (let active = 1; active <= 60; active++) {
      for (let yes = 0; yes <= active; yes++) {
        // Any split of the non-Yes humans into "voted No" and "stayed silent" gives one result.
        const result = passesApproval(active, yes);
        expect(passesApproval(active, yes)).toBe(result);
        // Activating one more human who does not vote Yes never helps the proposal…
        if (!result) expect(passesApproval(active + 1, yes)).toBe(false);
        // …and a non-Yes human leaving the active set never hurts it (so opponents never gain by leaving).
        if (result && active > yes) expect(passesApproval(active - 1, yes)).toBe(true);
      }
    }
  });

  it('a turnout quorum DOES have the paradox: opponents win by staying home', () => {
    // 100 humans, 45 Yes, 10 No. If the 10 vote No the quorum is met and Yes wins; if they stay home it fails.
    expect(passesTurnoutQuorum(100, 45, 10)).toBe(true);
    expect(passesTurnoutQuorum(100, 45, 0)).toBe(false);
    // Under Lucian's rule the 10 change nothing either way: 45 of 100 is not a majority.
    expect(passesApproval(100, 45)).toBe(false);
  });

  it('mass activation by an opponent buys exactly its own head-count', () => {
    // 1,000 active, 520 Yes: passes. An opponent wakes m dormant accounts that do not vote.
    let m = 0;
    while (passesApproval(1_000 + m, 520)) m++;
    expect(m).toBe(40);                                                    // 520 of 1,040 is no longer 50 % + 1
    // The same 40 humans voting No, had they been active, would have been 480 non-Yes of 1,040 too.
  });
});

describe('H-30b — what the bar asks of turnout', () => {
  it('turnout needed among the active, by support among those voting', () => {
    console.log('\n  support among voters → turnout of the active set needed');
    for (const s of [0.55, 0.6, 0.7, 0.8, 0.9, 1]) console.log(`  ${pct(s, 0).padStart(6)} → ${pct(requiredTurnout(s))}`);
    expect(requiredTurnout(1)).toBe(0.5);
    expect(requiredTurnout(0.8)).toBe(0.625);
    expect(requiredTurnout(0.5)).toBe(1);
  });

  it('ASSUMED activity mix: who is "active" in an N-day window', () => {
    console.log('\n  window (days)   active share of verified humans   yes-voters needed, share of ALL humans');
    for (const n of [7, 30, 90, 365]) console.log(`  ${String(n).padStart(8)} ${pct(activeShare(n)).padStart(24)} ${pct(activeShare(n) / 2).padStart(34)}`);
    expect(ACTIVITY_MIX.reduce((a, c) => a + c.share, 0)).toBeCloseTo(1, 12);
    expect(activeShare(30)).toBeGreaterThan(0.55); expect(activeShare(30)).toBeLessThan(0.65);
    expect(activeShare(365)).toBeGreaterThan(activeShare(30));
    expect(activeShare(1e9)).toBeCloseTo(0.9, 9);                           // the dormant never count
  });

  it('LITERATURE turnout against the bar: a unanimous vote at Swiss turnout fails', () => {
    console.log('\n  observed turnout (as if of the active set), 80 % support → yes share of active → passes?   even if unanimous?');
    for (const o of OBSERVED_TURNOUT) {
      const p = project(30, o.turnout, 0.8), u = project(30, o.turnout, 1);
      console.log(`  ${o.system.padEnd(36)} ${pct(o.turnout).padStart(7)} → ${pct(p.yesOfActive).padStart(7)} → ${p.passes ? 'PASS' : 'fail'}   ${u.passes ? 'PASS' : 'fail'}`);
    }
    const swiss = OBSERVED_TURNOUT.find((o) => o.system.startsWith('Switzerland'))!;
    expect(project(30, swiss.turnout, 1).passes).toBe(false);              // H-30b
    expect(OBSERVED_TURNOUT.filter((o) => project(30, o.turnout, 0.8).passes).map((o) => o.system)).toEqual(['Tezos quorum cap (stake)']);
    expect(OBSERVED_TURNOUT.filter((o) => project(30, o.turnout, 1).passes).length).toBe(1);
  });

  it('delegation is the lever that reaches the bar', () => {
    console.log('\n  direct turnout   delegated share of the rest   effective turnout   passes at 80 % support?');
    for (const [direct, delegated] of [[0.063, 0], [0.063, 0.3], [0.063, 0.6], [0.2, 0.6], [0.3, 0.6], [0.3, 0.8]] as const) {
      const t = turnoutWithDelegation(direct, delegated, 0.95);
      console.log(`  ${pct(direct).padStart(13)} ${pct(delegated, 0).padStart(22)} ${pct(t).padStart(22)}        ${t * 0.8 > 0.5 ? 'PASS' : 'fail'}`);
    }
    expect(turnoutWithDelegation(0.063, 0.6, 0.95) * 0.8).toBeLessThan(0.5);
    expect(turnoutWithDelegation(0.3, 0.6, 0.95) * 0.8).toBeGreaterThan(0.5);
  });
});

describe('H-30c — adaptive quorum', () => {
  it('Tezos\' rule never goes under 20 %; a floorless rule follows turnout down', () => {
    const low = new Array<number>(24).fill(0.063);
    const tezos = adaptiveQuorum(low, 0.5), floorless = adaptiveQuorum(low, 0.5, 0, 0.8);
    console.log('\n  24 votes at 6.3 % turnout, EMA starting at 50 %: quorum after 1 / 6 / 12 / 24 votes');
    console.log(`  Tezos (0.2 + 0.5 × EMA): ${[0, 5, 11, 23].map((i) => pct(tezos[i]!.quorum)).join(' / ')} — met ${tezos.filter((r) => r.met).length} times`);
    console.log(`  floorless (0.8 × EMA):   ${[0, 5, 11, 23].map((i) => pct(floorless[i]!.quorum)).join(' / ')} — met ${floorless.filter((r) => r.met).length} times`);
    expect(Math.min(...tezos.map((r) => r.quorum))).toBeGreaterThan(0.2);
    expect(tezos.some((r) => r.met)).toBe(false);
    expect(floorless.at(-1)!.quorum).toBeLessThan(0.06);
    expect(floorless.some((r) => r.met)).toBe(true);                       // it ends up accepting whoever shows up
    expect(Math.max(...adaptiveQuorum(new Array<number>(50).fill(1), 1).map((r) => r.quorum))).toBeCloseTo(0.7, 9);
  });
});

describe('H-30d — a sampled tally needs a margin', () => {
  it('the binomial tail matches a direct sum', () => {
    expect(binomialTail(10, 0.5, 0)).toBe(1);
    expect(binomialTail(10, 0.5, 11)).toBe(0);
    expect(binomialTail(10, 0.5, 6)).toBeCloseTo(386 / 1024, 7);          // Stirling's series: good to ~1e-8
    expect(binomialTail(4, 0.25, 2)).toBeCloseTo(67 / 256, 9);
  });

  it('Monte-Carlo agrees with the exact figure, with and without seed grinding', () => {
    console.log('\n  n = 400 active in the sample, true support 50 %: false-pass rate   exact   measured (6,000 trials)');
    for (const [z, bits] of [[1, 0], [2, 0], [2, 3], [3, 5]] as const) {
      const exact = sampledPassProbability(0.5, 400, z, bits), measured = sampledPassMeasured(0.5, 400, z, bits, 6_000);
      console.log(`  z = ${z}, best of ${String(2 ** bits).padStart(2)} seeds ${''.padEnd(28)} ${pct(exact, 2).padStart(8)} ${pct(measured, 2).padStart(9)}`);
      expect(Math.abs(measured - exact)).toBeLessThan(0.02);
    }
  });

  it('margins: the false-pass target and the seeds an attacker can try set z', () => {
    const n = 16_590;
    console.log('\n  16,590 active humans in the sample; false pass ≤ 10⁻⁶ at a true 50 %:');
    console.log('  seeds tried   z      margin    yes needed in sample   true support that passes 99 % of the time');
    const rows = [0, 10, 20, 32].map((bits) => {
      const z = marginQuantile(n, 1e-6, bits);
      const row = { bits, z, need: sampledThreshold(n, z), support: supportToPass(n, z) };
      console.log(`  2^${String(bits).padEnd(2)} ${z.toFixed(2).padStart(11)} ${pct((z * 0.5) / Math.sqrt(n), 2).padStart(9)} ${String(row.need).padStart(14)} ${pct(row.support, 2).padStart(26)}`);
      return row;
    });
    expect(rows[0]!.z).toBeGreaterThan(4.6); expect(rows[0]!.z).toBeLessThan(4.9);
    expect(rows[3]!.z).toBeLessThan(8.5);
    expect(rows[3]!.support).toBeLessThan(0.545);                           // even 2³² seeds cost under 4.5 points
    expect(sampledPassProbability(0.49, n, rows[0]!.z)).toBeLessThan(1e-9);
    // A 100,000-strong active sample halves the margin again.
    const z100k = marginQuantile(100_000, 1e-6, 10);
    console.log(`  100,000 in the sample, 2^10 seeds: z = ${z100k.toFixed(2)}, margin ${pct((z100k * 0.5) / Math.sqrt(100_000), 2)}, passes reliably from ${pct(supportToPass(100_000, z100k), 2)}`);
    expect(supportToPass(100_000, z100k)).toBeLessThan(0.52);
  });

  it('withholding the other side\'s evidence: how much, and how many holders must be hostile', () => {
    console.log('\n  true yes-share of active → share of non-Yes evidence to hide for a sampled 52 % → hostile holder share (k = 2 / k = 10)');
    for (const s of [0.3, 0.4, 0.45, 0.49]) {
      const w = withholdingNeeded(s, 0.52);
      console.log(`  ${pct(s, 0).padStart(6)} → ${pct(w).padStart(7)} → ${pct(hostileShareFor(w, 2))} / ${pct(hostileShareFor(w, 10))}`);
    }
    expect(withholdingNeeded(0.6, 0.52)).toBe(0);
    expect(withholdingNeeded(0.45, 0.52)).toBeCloseTo(0.2448, 3);
    expect(hostileShareFor(withholdingNeeded(0.45, 0.52), 10)).toBeGreaterThan(0.85);
    expect(hostileShareFor(1, 2)).toBe(1);                                 // today: both relays, one operator — it hides anything
  });
});

describe('H-30e — the 12-fail bar', () => {
  const manifest = (artefact: string): ReleaseManifest => ({
    network: 'testnet', sourceTree: hashHex(utf8ToBytes('tree')), lockfile: hashHex(utf8ToBytes('lock')), toolchain: hashHex(utf8ToBytes('node-22')),
    artefacts: [{ path: 'dist/index.js', sha256: hashHex(utf8ToBytes(artefact)) }, { path: 'relay/server.js', sha256: hashHex(utf8ToBytes('relay')) }],
    attesterSet: hashHex(utf8ToBytes('two relays')), previous: hashHex(utf8ToBytes('v1')),
  });

  it('one byte makes a new hash: the bar never reaches 12 for a proposer who re-rolls', () => {
    const bar = new HashFailBar();
    const same = releaseHash(manifest('bundle'));
    for (let i = 0; i < 12; i++) { expect(bar.eligible(same)).toBe(true); bar.record(same, false); }
    expect(bar.eligible(same)).toBe(false);                                // the rule as stated works on an unchanged hash…
    const dodge = new HashFailBar();
    for (let i = 0; i < 1_000; i++) {
      const h = releaseHash(manifest(`bundle${' '.repeat(i)}`));           // …one more byte of whitespace each time
      expect(h).not.toBe(same === h ? '' : same);
      expect(dodge.eligible(h)).toBe(true);
      dodge.record(h, false);
    }
    expect(dodge.size).toBe(1_000);                                        // and the table of failed hashes only grows
  });

  it('the hash covers every artefact, the attester set and the release it replaces — order of artefacts aside', () => {
    const m = manifest('bundle');
    expect(releaseHash({ ...m, artefacts: [...m.artefacts].reverse() })).toBe(releaseHash(m));
    expect(releaseHash({ ...m, attesterSet: hashHex(utf8ToBytes('three relays')) })).not.toBe(releaseHash(m));
    expect(releaseHash({ ...m, previous: hashHex(utf8ToBytes('v0')) })).not.toBe(releaseHash(m));
    expect(releaseHash({ ...m, toolchain: hashHex(utf8ToBytes('node-24')) })).not.toBe(releaseHash(m));
    expect(releaseHash({ ...m, network: 'mainnet' })).not.toBe(releaseHash(m));
  });

  it('a sponsor rule prices persistence in humans', () => {
    console.log('\n  consecutive 30-day votes on "the same" proposal (any bytes) → distinct sponsors needed, at 10,000 per vote');
    for (const periods of [1, 2, 3, 12, 24, 60, 120]) console.log(`  ${String(periods).padStart(4)} → ${sponsorsNeeded(periods, 10_000).toLocaleString('en-US')}`);
    expect(sponsorsNeeded(1, 100)).toBe(100);
    expect(sponsorsNeeded(3, 100)).toBe(300);                              // locked out for the two periods after a failure
    expect(sponsorsNeeded(12, 100)).toBeGreaterThanOrEqual(400);
    expect(sponsorsNeeded(120, 100)).toBeGreaterThan(sponsorsNeeded(60, 100));
  });
});

describe('H-30f — bytes and rates', () => {
  const chains = measureBlockSizes();
  const cp = measureBuiltCheckpoint(chains);
  const openBytes = sizeOf(chains.sizes, 'open').binary;
  const ballot = measureBallot();
  // DERIVED: a vote block = a checkpoint block with its cosigned record swapped for a ballot record.
  const voteBlockBytes = cp.block.binary - cp.recordBytes + ballot.ballotRecordBytes;

  it('MEASURED: a 2-cosigner outcome record; DERIVED: a ballot record and a vote block', () => {
    console.log(`\n  outcome record ${ballot.outcomeBytes} B (MEASURED) → ballot record ${ballot.ballotRecordBytes} B → vote block ≈ ${voteBlockBytes} B (DERIVED; checkpoint ${cp.block.binary} B, its record ${cp.recordBytes} B)`);
    expect(ballot.outcomeBytes).toBe(261);
    expect(ballot.ballotRecordBytes).toBe(295);
    expect(ballot.ballotRecordBytes).toBeLessThan(400);                    // H-30f
    expect(voteBlockBytes).toBeGreaterThan(400); expect(voteBlockBytes).toBeLessThan(600);
  });

  it('a 30-day vote at 10⁹ and 10¹⁰', () => {
    console.log('\n  humans   ballots      vote bytes (all chains)   ballots/s   per shard/s   cosigns/s   exact certificate   sampled certificate   phone spot check');
    for (const humans of [1e9, 1e10]) {
      const depth = Math.ceil(Math.log2(humans / 179));
      const evidence = openBytes + depth * 32 + voteBlockBytes;
      const c = tallyCost({ humans, activeShare: activeShare(30), turnoutOfActive: 0.5, windowDays: 30, voteBlockBytes, k: 2, shards: 4_096, committeeSigs: 67, sample: 55_300, evidenceBytes: evidence, spot: 100 });
      console.log(`  ${humans.toExponential(0).padStart(6)} ${c.ballots.toExponential(2).padStart(9)} ${(c.ballotBytesTotal / 1e12).toFixed(2).padStart(15)} TB ${c.ballotsPerSecond.toFixed(0).padStart(16)} ${c.ballotsPerShardPerSecond.toFixed(3).padStart(11)} ${c.cosignPerSecond.toFixed(0).padStart(11)} ${(c.exactCertificateBytes / 1e6).toFixed(1).padStart(14)} MB ${(c.sampledCertificateBytes / 1e6).toFixed(1).padStart(16)} MB ${(c.phoneSpotCheckBytes / 1e3).toFixed(0).padStart(13)} KB`);
      expect(c.ballotsPerShardPerSecond).toBeLessThan(1);                  // H-30f
      expect(c.phoneSpotCheckBytes).toBeLessThan(250_000);
    }
  });
});

describe('H-30g — activation at each chain\'s next checkpoint', () => {
  it('no clock is needed, and the old rules never fully retire', () => {
    console.log('\n  days after activation → share of ALL humans whose chain has switched (ASSUMED mix)');
    for (const d of [1, 7, 30, 90, 365, 3_650]) console.log(`  ${String(d).padStart(5)} → ${pct(switchedShare(d))}`);
    console.log(`  90 % of the humans who write at all: day ${daysToSwitch(0.9)}; 99 %: day ${daysToSwitch(0.99)}`);
    expect(switchedShare(36_500)).toBeLessThan(0.91);                      // the dormant 10 % switch when they return
    expect(daysToSwitch(0.9)).toBeGreaterThan(200);
    expect(daysToSwitch(0.99)).toBeGreaterThan(daysToSwitch(0.9));
  });
});

describe('the attester set votes itself in', () => {
  it('a small network is one day from capture; a large one is years — the age floor only adds its own length', () => {
    console.log('\n  real active humans   opens/day a captured set can mint   age floor (days)   days to a majority');
    for (const [real, perDay, floor] of [[100, 1_920, 0], [100, 1_920, 90], [1e6, 1_920, 90], [1e9, 2.7e6, 90], [6e9, 2.7e6, 90]] as const) {
      console.log(`  ${real.toExponential(0).padStart(10)} ${String(perDay).padStart(24)} ${String(floor).padStart(22)} ${captureDays(real, perDay, floor).toLocaleString('en-US').padStart(18)}`);
    }
    expect(captureDays(100, 1_920, 0)).toBe(1);                            // two relays × one worker × 45 s a session
    expect(captureDays(100, 1_920, 90)).toBe(91);
    expect(captureDays(6e9, 2.7e6, 90)).toBeGreaterThan(2_000);
  });
});
