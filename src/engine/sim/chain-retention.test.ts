import { describe, it, expect } from 'vitest';
import {
  measureBuiltCheckpoint, freshNodeBytes,
  measureBlockSizes, measureCheckpoint, measureCodecTiming, sizeOf, yearlyCost, BINARY_ENVELOPE, heldBytes, deviceYearsFit, mixPerYear,
  projectArchive, measuredArchiveBalance, shardSubscriptionBytesPerYear, measureAccumulator,
  secondsPerBlockAt, probePruning, measurePruning, prunedSteadyState, settlePruningYield,
  PROFILES, WINDOWS, FOREVER_HORIZON_YEARS, DEVICE_BUDGETS, MIXES, KB, MB, GB, TB,
  type YearlyCost,
} from './chain-retention.js';

/* eslint-disable no-console */

/**
 * Chain retention (Lucian, 2026-12-19): keep financial history 1 year per
 * account — or can we keep 10+? Hypotheses H-R1..H-R5 in chain-retention.ts;
 * write-up docs/research/2026-12-19/chain-retention.md.
 */

const fmt = (b: number): string => {
  if (!Number.isFinite(b)) return '∞';
  const a = Math.abs(b);
  if (a >= 1024 * TB) return `${(b / (1024 * TB)).toFixed(1)} PB`;
  if (a >= TB) return `${(b / TB).toFixed(1)} TB`;
  if (a >= GB) return `${(b / GB).toFixed(1)} GB`;
  if (a >= MB) return `${(b / MB).toFixed(1)} MB`;
  if (a >= KB) return `${(b / KB).toFixed(1)} KB`;
  return `${Math.round(b)} B`;
};
const wname = (w: number) => (Number.isFinite(w) ? `${w}y` : `forever@${FOREVER_HORIZON_YEARS}y`);

describe('chain retention — what 1 / 10 / 25 years / forever of history costs', () => {
  const m = measureBlockSizes();
  const cp = measureCheckpoint(m);
  const open = sizeOf(m.sizes, 'open');
  const costs = {
    idle: yearlyCost(PROFILES.idle, m.sizes),
    typical: yearlyCost(PROFILES.typical, m.sizes),
    heavy: yearlyCost(PROFILES.heavy, m.sizes),
    machine: yearlyCost(PROFILES.machine, m.sizes),
    provider: yearlyCost(PROFILES.provider, m.sizes),
  };

  it('MEASURED: bytes per block, as stored and as gossiped (real signed engine blocks)', () => {
    console.log('\n  block                          canonical  binary  idb-row  gossip  relay-rec │ before: idb-row  gossip  relay-row');
    for (const s of m.sizes) {
      console.log(`  ${s.label.padEnd(30)} ${String(s.canonical).padStart(9)} ${String(s.binary).padStart(7)} ${String(s.idbRow).padStart(8)} ${String(s.gossip).padStart(7)} ${String(s.relayRow).padStart(10)} │ ${String(s.idbRowJson).padStart(15)} ${String(s.gossipJson).padStart(7)} ${String(s.relayRowJson).padStart(10)}`);
    }
    console.log(`  checkpoint candidate: ${cp.checkpointBytes} B canonical, ~${cp.checkpointBinaryDerived} B binary (DERIVED); committee vote ${cp.voteBytes} B × ${cp.quorumVotes} = certified ${cp.certifiedBytes} B`);

    // Every measured block is one the engine accepts (signature, linkage, accumulator root).
    expect(m.allValid).toBe(true);
    for (const s of m.sizes) {
      // The binary form is what is stored and sent; it is under half the hashed JSON …
      expect(s.binary).toBeLessThan(s.canonical / 2);
      // … the wire and the relay file shrank more than 4× (hex-in-JSON doubled the JSON); the
      // IndexedDB row more than 3×, since it keeps hash and accountId as hex index keys.
      expect(s.idbRow).toBeLessThan(s.idbRowJson / 3);
      expect(s.gossip).toBeLessThan(s.gossipJson / 4);
      expect(s.relayRow).toBeLessThan(s.relayRowJson / 4);
      expect(s.envelope).toBe(BINARY_ENVELOPE);
    }
    // A send is under 270 B: the ~265 B the 2026-12-19 estimate promised is real.
    expect(sizeOf(m.sizes, 'send').binary).toBeLessThan(270);
    // A settle at the receipt cap is the largest block the protocol allows by orders of magnitude.
    expect(sizeOf(m.sizes, 'storage-settle (256 receipts)').binary).toBeGreaterThan(50 * sizeOf(m.sizes, 'send').binary);
  });

  it('MEASURED: the built checkpoint (step 2) — block, record, and what a fresh node downloads (DERIVED at 10^10)', () => {
    const built = measureBuiltCheckpoint(m);
    const ck = built.block;
    console.log(`\n  checkpoint block (2 cosigs): canonical ${ck.canonical} B, binary ${ck.binary} B, idb-row ${ck.idbRow} B, gossip ${ck.gossip} B, relay-rec ${ck.relayRow} B; record ${built.recordBytes} B`);
    console.log(`  G2 packet anchored on a checkpoint just before the send: + ${built.packetAnchorBytes} B (checkpoint + its parent)`);
    const rows: [string, number][] = [];
    for (const [name, c] of Object.entries(costs)) {
      const one = freshNodeBytes({ openBytes: open.relayRow, checkpointBytes: ck.relayRow, perYear: c.relayRow, ageYears: 10 });
      rows.push([name, one]);
      console.log(`  fresh node, one ${name.padEnd(8)} account aged 10 y: ${(one / KB).toFixed(1)} KB  (10^10 such accounts: ${(one * 1e10 / TB / 1024).toFixed(2)} PB)`);
    }
    // MEASURED shape: the record is ~250 B of statement + 2 × ~109 B cosignatures, the block 684 B binary.
    expect(built.recordBytes).toBeLessThan(480);   // 467 since v4: + 64 B of genesis and state hash (403 in v3)
    expect(ck.binary).toBeLessThan(700);
    // The decided "~1 KB per account per year" for the kept-forever record holds with the real encoding.
    expect(ck.relayRow).toBeLessThan(1024);
    // A fresh node's bytes for a typical account are dominated by its last year, not its 10 checkpoints.
    const typical = rows.find(r => r[0] === 'typical')![1];
    expect(10 * ck.relayRow).toBeLessThan(typical / 20);
  });

  it('MEASURED: codec time per block on this machine', () => {
    const t = measureCodecTiming(m.blocks);
    console.log('\n  block                          encode µs  decode µs  content-hash µs');
    for (const r of t) console.log(`  ${r.label.padEnd(30)} ${r.encodeUs.toFixed(1).padStart(9)} ${r.decodeUs.toFixed(1).padStart(10)} ${r.hashUs.toFixed(1).padStart(16)}`);
    // Sanity only (timings are this machine's, and the suite runs under load):
    // decoding a send is cheaper than re-hashing it, which every verify does anyway.
    const send = t.find((r) => r.label === 'send')!;
    expect(send.decodeUs).toBeLessThan(send.hashUs * 3);
  }, 60_000);

  it('DERIVED: bytes per account per year, per ASSUMED activity profile', () => {
    console.log('\n  profile                               blocks/yr   canonical      binary   relay-rec   device(idb)  │ before: device   relay-row   leaves-only');
    for (const c of Object.values(costs) as YearlyCost[]) {
      console.log(`  ${c.profile.name.padEnd(37)} ${String(c.blocksPerYear).padStart(9)} ${fmt(c.canonical).padStart(11)} ${fmt(c.binary).padStart(11)} ${fmt(c.relayRow).padStart(11)} ${fmt(c.device).padStart(13)}  │ ${fmt(c.deviceJson).padStart(14)} ${fmt(c.relayRowJson).padStart(11)} ${fmt(c.leaves).padStart(13)}`);
    }
    // Linear in activity: the machine profile is 1440/3 the typical one.
    expect(costs.machine.binary / costs.typical.binary).toBeCloseTo(480, 0);
  });

  it('H-R1 / H-R2: what one device holds per window, and what fits on what', () => {
    const permanent = { open: open.idbRow, checkpoint: cp.checkpointBytes };
    const age = FOREVER_HORIZON_YEARS;
    console.log(`\n  ONE DEVICE, own history (IndexedDB rows), account age ${age}y`);
    console.log(`  profile                               ${WINDOWS.map((w) => wname(w).padStart(13)).join('')}`);
    for (const c of [costs.idle, costs.typical, costs.heavy, costs.machine, costs.provider]) {
      console.log(`  ${c.profile.name.padEnd(37)} ${WINDOWS.map((w) => fmt(heldBytes(c.device, w, age, permanent)).padStart(13)).join('')}`);
    }
    console.log('\n  YEARS OF OWN HISTORY THAT FIT (after open + 50 checkpoints)');
    console.log(`  profile                               ${Object.values(DEVICE_BUDGETS).map((b) => b.name.slice(0, 22).padStart(24)).join('')}`);
    const perm = open.idbRow + age * cp.checkpointBytes;
    for (const c of [costs.idle, costs.typical, costs.heavy, costs.machine, costs.provider]) {
      console.log(`  ${c.profile.name.padEnd(37)} ${Object.values(DEVICE_BUDGETS).map((b) => deviceYearsFit(c, b.bytes, perm).toFixed(c === costs.machine ? 3 : 1).padStart(24)).join('')}`);
    }

    // H-R1: ten years of a typical human's own history fit a phone budget.
    expect(deviceYearsFit(costs.typical, DEVICE_BUDGETS.phone.bytes, perm)).toBeGreaterThan(10);
    // A heavy human (100 tx/day) fits ten years on a 32 GB Pi, not on the phone budget.
    expect(deviceYearsFit(costs.heavy, DEVICE_BUDGETS.pi32.bytes, perm)).toBeGreaterThan(10);
    // H-R2: a 1 tx/min machine cannot hold one year on an IoT budget, under ANY window.
    expect(deviceYearsFit(costs.machine, DEVICE_BUDGETS.iot.bytes, perm)).toBeLessThan(1);
    // Binary changed the phone verdict: a machine now keeps a few years on a phone budget
    // (it kept under one in hex-in-JSON), not ten; a 32 GB Pi holds far more than ten.
    expect(deviceYearsFit(costs.machine, DEVICE_BUDGETS.phone.bytes, perm)).toBeGreaterThan(1);
    expect(deviceYearsFit(costs.machine, DEVICE_BUDGETS.phone.bytes, perm)).toBeLessThan(10);
    expect(deviceYearsFit(costs.machine, DEVICE_BUDGETS.pi32.bytes, perm)).toBeGreaterThan(10);
    // And the typical human now keeps 10 years in under 10 MB.
    expect(heldBytes(costs.typical.device, 10, 10, permanent)).toBeLessThan(10 * MB);
  });

  it('H-R3: archive tier — fleet ∝ window; per node fixed by capacity; full mirror per window', () => {
    const K = 4; // ASSUMED, as archival.test.ts
    const balance = measuredArchiveBalance(K);
    const capacity = 100 * GB; // ASSUMED: one Raspberry Pi archive node (128 GB card)
    const perm = open.relayRow; // + checkpoints, added per window below
    console.log(`\n  ARCHIVE (relay archive records, binary; K=${K}; HRW max/avg MEASURED ${balance.toFixed(2)}; node capacity ${fmt(capacity)})`);
    for (const [mixName, mix] of Object.entries(MIXES)) {
      const perYear = mixPerYear(mix, costs, (c) => c.relayRow);
      console.log(`  mix '${mixName}': ${fmt(perYear)} per account-year (avg)`);
      console.log(`  N        ${WINDOWS.map((w) => wname(w).padStart(26)).join('')}`);
      for (const N of [1e6, 1e8, 1e10]) {
        const cells = WINDOWS.map((w) => {
          const p = projectArchive({
            accounts: N, perAccountPerYear: perYear, window: w, horizonYears: FOREVER_HORIZON_YEARS,
            permanentPerAccount: perm + (Number.isFinite(w) ? FOREVER_HORIZON_YEARS * cp.checkpointBytes : 0),
            redundancy: K, capacity, balance,
          });
          return `${fmt(p.fullMirrorBytes)} / ${p.fleetNodes.toExponential(1)}`.padStart(26);
        });
        console.log(`  ${N.toExponential(0).padEnd(8)} ${cells.join('')}`);
      }
      console.log('           (full mirror / Pi-class archive nodes needed)');
    }

    // H-R3: at fixed N the fleet scales linearly with the window (permanent part aside).
    const perYear = mixPerYear(MIXES.humans, costs, (c) => c.relayRow);
    const at = (w: number) => projectArchive({
      accounts: 1e8, perAccountPerYear: perYear, window: w, horizonYears: FOREVER_HORIZON_YEARS,
      permanentPerAccount: 0, redundancy: K, capacity, balance,
    });
    expect(at(10).fleetNodes / at(1).fleetNodes).toBeCloseTo(10, 0);
    expect(balance).toBeLessThan(2);
  }, 120_000);   // runs the real HRW assignment (8,000 accounts × 128 nodes); ~30 s under full-suite load

  it('the shipping client persists whole subscribed shards — the term retention does not fix', () => {
    const perYear = mixPerYear(MIXES.humans, costs, (c) => c.device);
    console.log('\n  ONE DEVICE, per subscribed shard (shipping: every accepted block on own + senders\' shards is saved)');
    for (const N of [1e6, 1e8, 1e10]) {
      console.log(`  N=${N.toExponential(0).padEnd(6)} ${fmt(shardSubscriptionBytesPerYear(N, perYear))}/yr per shard`);
    }
    // At 10¹⁰ one shard's traffic dwarfs any own-history window.
    expect(shardSubscriptionBytesPerYear(1e10, perYear)).toBeGreaterThan(100 * GB);
  });

  it('H-R4: the reference accumulator costs O(chain) per block — forever is a CPU leak too', () => {
    const t = measureAccumulator([1_024, 16_384]);
    const us = t[1]!.usPerHash;
    console.log('\n  leaves    ms per block check   µs/hash (MEASURED, this machine)');
    for (const r of t) console.log(`  ${String(r.leaves).padEnd(9)} ${r.msPerAppendCheck.toFixed(2).padStart(18)} ${r.usPerHash.toFixed(3).padStart(10)}`);
    console.log('  DERIVED seconds of hashing per new block, by chain length (one root recompute):');
    for (const c of [costs.typical, costs.heavy, costs.machine]) {
      const row = [1, 10, 25, 50].map((y) => `${y}y ${secondsPerBlockAt(c.blocksPerYear * y, us).toFixed(3)} s`).join('  ');
      console.log(`  ${c.profile.name.padEnd(22)} ${row}`);
    }
    // 16× the leaves costs several-fold more per block: linear, not logarithmic.
    expect(t[1]!.msPerAppendCheck).toBeGreaterThan(4 * t[0]!.msPerAppendCheck);
  }, 60_000);

  it('H-R5: pruning bodies with no permanent checkpoint breaks G2 head proofs and delta sync; keeping leaves saves G2 only', () => {
    const p = probePruning(256, 200, 220);
    console.log(`\n  pruned to the last 56 of 256 blocks: packet ${p.prunedPacketOk ? 'OK' : `REFUSED (${p.prunedPacketReason})`}; ` +
      `leaves kept: ${p.leavesKeptPacketOk ? 'OK' : 'REFUSED'}; fresh store takes the tail: ${p.tailApplyOk ? 'yes' : `no (${p.tailApplyReason})`}`);
    expect(p.fullPacketOk).toBe(true);
    // Open block kept, prefix bodies + leaves dropped: no path to the head's root can be built.
    expect(p.prunedPacketOk).toBe(false);
    // Open block + every 32-byte leaf kept: G2 still verifies without the bodies.
    expect(p.leavesKeptPacketOk).toBe(true);
    // A node that never saw the genesis cannot take a chain tail (delta sync, snapshot-less bootstrap).
    expect(p.tailApplyOk).toBe(false);
  }, 60_000);
  it('step 3: the decided pruning rule on a real chain, and per account at 10^10 (DERIVED)', () => {
    // MEASURED: a real 25-period account, 24 payments a period, every block AccountStore-valid.
    const r = measurePruning(25, 24);
    const pct = (a: number, b: number) => `${(100 * (1 - a / b)).toFixed(0)} %`;
    console.log(`\n  real chain, 25 periods × 24 payments (${r.blocks} blocks): dropped ${r.dropped}, permanent checkpoints ${r.permanentCheckpoints}`);
    console.log(`    binary ${fmt(r.before.binary)} → ${fmt(r.after.binary)} (−${pct(r.after.binary, r.before.binary)}); ` +
      `relay ${fmt(r.before.relayRow)} → ${fmt(r.after.relayRow)}; IndexedDB ${fmt(r.before.idbRow)} → ${fmt(r.after.idbRow)}; ` +
      `+ ${fmt(r.leafBytes)} of leaves while the accumulator is one tree`);
    expect(r.allValid).toBe(true);
    // 24 checkpoints (periods 1..24), all first-of-period, all kept.
    expect(r.permanentCheckpoints).toBe(24);
    // The period-24 checkpoint is the latest; a period-p payment is first followed by the period-(p+1) one,
    // so periods 0..13 go (24 − (p + 1) ≥ 10) and 14..24 stay — 11 periods held.
    expect(r.dropped).toBe(14 * 24);
    expect(r.after.binary).toBeLessThan(r.before.binary * 0.5);

    // DERIVED per profile, relay records (what an archive holds per copy), at 20 and 50 years.
    const ck = measureBuiltCheckpoint(m).block.relayRow;
    const rows: string[] = [];
    let mixBefore = 0; let mixAfter = 0; let mixLeaves = 0;
    for (const [name, c] of Object.entries(costs)) {
      for (const age of [20, 50]) {
        const settles = c.profile.settlesPerYear;
        const s = prunedSteadyState({
          perYear: c.relayRow, blocksPerYear: c.blocksPerYear, ageYears: age, open: open.relayRow, checkpoint: ck,
          keptPerYear: settles * sizeOf(m.sizes, 'storage-settle (256 receipts)').relayRow, keptBlocksPerYear: settles,
        });
        rows.push(`  ${name.padEnd(8)} age ${age}: ${fmt(s.before)} → ${fmt(s.after)} (with leaves ${fmt(s.afterWithLeaves)})`);
        if (age === 50 && name in MIXES.humans) {
          const w = MIXES.humans[name as keyof typeof MIXES.humans];
          mixBefore += w * s.before; mixAfter += w * s.after; mixLeaves += w * s.afterWithLeaves;
        }
      }
    }
    console.log(rows.join('\n'));
    console.log(`  human mix at 50 y, ×10^10 accounts, one copy: ${fmt(mixBefore * 1e10)} → ${fmt(mixAfter * 1e10)} ` +
      `(with leaves ${fmt(mixLeaves * 1e10)}); per account ${fmt(mixBefore)} → ${fmt(mixAfter)}`);
    // The pruned account stops growing but for one checkpoint a period.
    const t = costs.typical;
    const at = (age: number) => prunedSteadyState({ perYear: t.relayRow, blocksPerYear: t.blocksPerYear, ageYears: age, open: open.relayRow, checkpoint: ck }).after;
    expect(at(50) - at(20)).toBe(30 * ck);
    expect(mixAfter).toBeLessThan(mixBefore / 4);
  }, 120_000);

  it('H-S1: settles are pruned too — how many the sound rule actually lets go (ASSUMED reader mix)', () => {
    // 40 years × 12 settles; a returning pool 4× the receipts per settle; the shipping prunePlan decides.
    const rows: string[] = [];
    const share = (receipts: number, oneTime: number) => {
      const r = settlePruningYield({ years: 40, settlesPerYear: 12, receipts, pool: receipts * 4, oneTime, seed: receipts + 1 });
      rows.push(`  ${String(receipts).padStart(3)} receipts, ${(oneTime * 100).toFixed(0).padStart(2)} % one-time readers: ` +
        `${r.dropped} of ${r.oldEnough} old settles go (${(100 * r.dropped / r.oldEnough).toFixed(1)} %; (1−q)^n = ${(100 * r.expectedShare).toFixed(1)} %)`);
      return { share: r.dropped / r.oldEnough, expected: r.expectedShare, n: r.oldEnough };
    };
    const stable = share(256, 0);
    const one = share(256, 0.01);
    const ten = share(256, 0.1);
    const small = share(8, 0.1);
    console.log('\n' + rows.join('\n'));
    expect(stable.n).toBeGreaterThan(300);
    // Every reader keeps returning: every old settle is carried forward and goes.
    expect(stable.share).toBe(1);
    // One visitor in a hundred already pins most settles; one in ten pins all of them at the 256 cap.
    expect(one.share).toBeLessThan(0.2);
    expect(ten.share).toBe(0);
    // The share tracks (1 − q)^n: it is the one-time readers, not the rule's bookkeeping, that keep a settle.
    expect(Math.abs(small.share - small.expected)).toBeLessThan(0.1);
  }, 120_000);
});
