import { describe, it, expect } from 'vitest';
import {
  GiB, MiB, PROJECTION, measureClaimSizes, measureVerifyCost, maxClaimable, payeeTree, shareOf, depthFor,
  holderYear, ownerYear, projectNetwork, type ClaimOption,
} from './holding-chain-weight.js';
import { verifySumProof } from '../content/publish-commitment.js';
import { measureBlockSizes, yearlyCost, mixPerYear, PROFILES, MIXES } from './chain-retention.js';

/* eslint-disable no-console */

/**
 * D22 — chain weight of paying holders. Hypotheses H-22m…o are stated in
 * holding-chain-weight.ts. Run with --reporter=verbose for the tables
 * (docs/research/2026-12-21/D22-paying-for-holding.md §6 quotes them).
 */

const sizes = measureClaimSizes();
const fmt = (b: number): string => {
  const a = Math.abs(b);
  if (a >= 1024 ** 5) return `${(b / 1024 ** 5).toFixed(2)} PB`;
  if (a >= 1024 ** 4) return `${(b / 1024 ** 4).toFixed(1)} TB`;
  if (a >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`;
  if (a >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  if (a >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${Math.round(b)} B`;
};
const OPTIONS: ClaimOption[] = ['a-payroll-proof', 'a-inline-list', 'b-attested', 'c-optimistic', 'push-send-receive'];
const common = { payeesPerOwner: 10, transferPermille: 1000, payrollsPerYear: 12, minClaimMilli: 100 };

describe('claim and payroll sizes — MEASURED through the shipping codec', () => {
  it('prints them, and every proof used verifies', () => {
    expect(sizes.proofsVerify).toBe(true);
    console.log(`\n  owner: storage-commit ${sizes.commit.binary} B (relay record ${sizes.commit.relayRow}, device row ${sizes.commit.idbRow}); a payroll adds ${sizes.payrollExtra} B (DERIVED)`);
    console.log('  holder, option (a):   payees   depth   one claim alone   per claim in a batch   claims per block (4,096 B blob cap of the mock)');
    for (const payees of [10, 30, 1000]) {
      const d = depthFor(payees);
      console.log(`  ${''.padEnd(21)} ${String(payees).padStart(6)} ${String(d).padStart(7)} ${(sizes.singleClaim.get(d)!.binary + ' B').padStart(17)} ${(sizes.perClaim.get(d)!.toFixed(0) + ' B').padStart(22)} ${String(sizes.batch.get(d)!.claims).padStart(18)}`);
    }
    console.log(`  option (a′), inline list: ${sizes.inlinePayee} B per payee on the owner's payroll; ${sizes.inlineClaim} B per claim in a batch; ${sizes.inlineSingle.binary} B for one claim alone`);
    console.log(`  claim block before any claim: ${sizes.claimBlockOverhead} B; one co-holder attestation (b): ${sizes.attestation} B; optimistic claim block (c): ${sizes.optimistic.binary} B + ${sizes.optimisticListEntry} B per owner off chain`);
    console.log(`  for scale: send ${sizes.send.binary} B, receive ${sizes.receive.binary} B`);
    const v = measureVerifyCost(4);
    const v10 = measureVerifyCost(10);
    console.log(`  verify (this machine, MEASURED): payee proof depth 4 ${v.proofUs.toFixed(0)} µs, depth 10 ${v10.proofUs.toFixed(0)} µs; one P-256 signature ${v.signatureUs.toFixed(0)} µs`);
    // A claim costs more than a receive: it carries the path.
    expect(sizes.singleClaim.get(4)!.binary).toBeGreaterThan(sizes.receive.binary);
    // Each level adds a sibling hash and its sum.
    const perLevel = (sizes.perClaim.get(10)! - sizes.perClaim.get(4)!) / 6;
    expect(perLevel).toBeGreaterThan(32);
    expect(perLevel).toBeLessThan(45);
    expect(sizes.attestation).toBeGreaterThanOrEqual(33 + 64);
    expect(sizes.payrollExtra).toBeLessThan(50);
    // Listing the payees in the owner's block makes a claim about a sixth of a proof-carrying one.
    expect(sizes.inlineClaim).toBeLessThan(sizes.perClaim.get(4)! / 5);
    expect(sizes.inlinePayee + sizes.inlineClaim).toBeLessThan(sizes.perClaim.get(4)! / 2);
  });
});

describe('H-22o — the sum tree bounds what holders can claim, whoever writes the leaves', () => {
  it('a hostile owner cannot make verifying leaves sum past the payout', () => {
    const payout = 1_000_000n;
    const honest = Array.from({ length: 10 }, (_, i) => ({ holder: `h${i}`, weight: 5 * GiB }));
    expect(maxClaimable(honest, payout)).toBe(payout);
    // The same holder listed three times, a giant leaf, a zero leaf, uneven weights that leave dust.
    const hostile = [
      { holder: 'friend', weight: 5 * GiB }, { holder: 'friend', weight: 5 * GiB }, { holder: 'friend', weight: 7 },
      { holder: 'whale', weight: 4096 * GiB }, { holder: 'nobody', weight: 0 }, { holder: 'h1', weight: 3 * MiB + 1 },
    ];
    expect(maxClaimable(hostile, payout) <= payout).toBe(true);
    for (let seed = 1; seed <= 50; seed++) {
      const leaves = Array.from({ length: 1 + (seed * 7) % 40 }, (_, i) => ({ holder: `x${(i * seed) % 9}`, weight: ((i + 1) * seed * 7919) % (64 * GiB) }));
      expect(maxClaimable(leaves, payout) <= payout).toBe(true);
    }
  });

  it('a claim with a weight the owner did not commit fails', () => {
    const list = Array.from({ length: 10 }, (_, i) => ({ holder: `h${i}`, weight: GiB }));
    const tree = payeeTree(list);
    const proof = tree.proof(2);
    expect(verifySumProof({ root: tree.root.hash, total: tree.root.sum, leaf: { cid: 'h2', sizeBytes: GiB }, proof })).not.toBeNull();
    expect(verifySumProof({ root: tree.root.hash, total: tree.root.sum, leaf: { cid: 'h2', sizeBytes: 2 * GiB }, proof })).toBeNull();
    expect(verifySumProof({ root: tree.root.hash, total: tree.root.sum, leaf: { cid: 'h3', sizeBytes: GiB }, proof })).toBeNull();
    expect(shareOf(1_000n, GiB, 10 * GiB)).toBe(100n);
  });
});

describe('H-22m / H-22n — bytes per holder per year', () => {
  it('prints the table: what is held × how much of one owner sits on one holder × option', () => {
    console.log('\n  transfer 100 %, price 10 UNIT/GiB/30 d, monthly payroll, shares under 0.1 UNIT ride to the next payroll, 10 payees per owner.');
    console.log('  holds       of one owner   owners   earns/yr     │ (a) payroll+proof        (a′) inline list         (b) + 2 attestations     (c) optimistic            (push) receive each');
    for (const held of [10, 100, 1000]) {
      for (const per of [3 * MiB, 64 * MiB, 1 * GiB, 10 * GiB]) {
        if (per > held * GiB) continue;
        const cells = OPTIONS.map((option) => {
          const y = holderYear({ ...common, option, heldBytes: held * GiB, bytesPerOwner: per }, sizes);
          return `${fmt(y.chainBytesPerYear).padStart(9)} ${String(Math.round(y.claimsPerYear)).padStart(6)} cl${y.offChainBytes ? ' +' + fmt(y.offChainBytes) + ' off' : ''}`.padEnd(26);
        });
        const y = holderYear({ ...common, option: 'a-payroll-proof', heldBytes: held * GiB, bytesPerOwner: per }, sizes);
        console.log(`  ${(held + ' GiB').padStart(9)} ${fmt(per).padStart(11)} ${String(y.owners).padStart(10)} ${(held * 12).toFixed(0).padStart(7)} UNIT  │ ${cells.join('')}`);
      }
    }
    const small = holderYear({ ...common, option: 'a-payroll-proof', heldBytes: 100 * GiB, bytesPerOwner: 3 * MiB }, sizes);
    const big = holderYear({ ...common, option: 'a-payroll-proof', heldBytes: 100 * GiB, bytesPerOwner: 1 * GiB }, sizes);
    expect(small.owners).toBe(34133);
    expect(big.owners).toBe(100);
    // 1 GiB of one owner pays 1 UNIT a month: twelve claims a year each.
    expect(big.claimsPerYear).toBe(1200);
    expect(big.earnedPerOwnerMilli).toBe(12_000);
    // H-22m: the threshold bounds the claims at earned ÷ T whatever the layout (1,200 UNIT ÷ 0.1)…
    for (const per of [3 * MiB, 64 * MiB, 1 * GiB, 10 * GiB]) {
      const y = holderYear({ ...common, option: 'a-payroll-proof', heldBytes: 100 * GiB, bytesPerOwner: per }, sizes);
      expect(y.claimsPerYear).toBeLessThanOrEqual(Math.min(12 * y.owners, 1_200_000 / common.minClaimMilli) + 1);
    }
    // …and the layout decides the wait: a 3 MiB share earns 35 milli-UNIT a year, one claim in ~2.8 years.
    expect(small.earnedPerOwnerMilli).toBeCloseTo(35.16, 1);
    expect(small.yearsBetweenClaims).toBeGreaterThan(2.5);
    expect(big.yearsBetweenClaims).toBeCloseTo(1 / 12, 9);
  });

  it('H-22n: attestations at least double a claim; the optimistic claim does not grow with owners', () => {
    const args = { ...common, heldBytes: 100 * GiB, bytesPerOwner: 1 * GiB };
    const a = holderYear({ ...args, option: 'a-payroll-proof' }, sizes);
    const b = holderYear({ ...args, option: 'b-attested', attestationsPerClaim: 2 }, sizes);
    expect(b.chainBytesPerYear).toBeGreaterThan(a.chainBytesPerYear * 1.8);
    const c1 = holderYear({ ...args, option: 'c-optimistic' }, sizes);
    const c2 = holderYear({ ...args, option: 'c-optimistic', bytesPerOwner: 3 * MiB }, sizes);
    expect(c2.chainBytesPerYear).toBe(c1.chainBytesPerYear);
    expect(c2.offChainBytes).toBeGreaterThan(c1.offChainBytes * 100);
    // Pushing is two blocks per holder per payroll: heavier than a batched claim on both chains.
    const push = holderYear({ ...args, option: 'push-send-receive' }, sizes);
    expect(push.chainBytesPerYear).toBeGreaterThan(a.chainBytesPerYear);
    expect(ownerYear('push-send-receive', sizes, 12, 10)).toBeGreaterThan(ownerYear('a-payroll-proof', sizes, 12, 10) * 5);
  });

  it('the claim threshold is the lever: bytes of chain per UNIT collected', () => {
    console.log('\n  100 GiB held, 3 MiB of each owner (34,133 owners), option (a): threshold → claims/yr, chain bytes/yr, bytes per UNIT');
    let prev = Infinity;
    for (const min of [0, 10, 100, 1000, 10_000]) {
      const y = holderYear({ ...common, minClaimMilli: min, option: 'a-payroll-proof', heldBytes: 100 * GiB, bytesPerOwner: 3 * MiB }, sizes);
      const i = holderYear({ ...common, minClaimMilli: min, option: 'a-inline-list', heldBytes: 100 * GiB, bytesPerOwner: 3 * MiB }, sizes);
      console.log(`  ${(min / 1000).toFixed(3).padStart(7)} UNIT   ${String(Math.round(y.claimsPerYear)).padStart(8)}   (a) ${fmt(y.chainBytesPerYear).padStart(9)} ${y.bytesPerUnit.toFixed(0).padStart(6)} B/UNIT   (a′) ${fmt(i.chainBytesPerYear).padStart(9)} ${i.bytesPerUnit.toFixed(0).padStart(6)} B/UNIT   a 3 MiB share waits ${y.yearsBetweenClaims.toFixed(1)} y`);
      expect(y.chainBytesPerYear).toBeLessThanOrEqual(prev);
      prev = y.chainBytesPerYear;
    }
  });
});

describe('the 10^10 projection (ASSUMED shares)', () => {
  it('prints network bytes per year against the measured archive year', () => {
    const m = measureBlockSizes();
    const costs = {
      idle: yearlyCost(PROFILES.idle, m.sizes), typical: yearlyCost(PROFILES.typical, m.sizes),
      heavy: yearlyCost(PROFILES.heavy, m.sizes), machine: yearlyCost(PROFILES.machine, m.sizes),
    };
    const baseline = mixPerYear(MIXES.humans, costs, (c) => c.binary) * PROJECTION.accounts;
    console.log(`\n  10^10 accounts; ${PROJECTION.payingOwnerShare * 100} % pay for storage, ${PROJECTION.holderShare * 100} % hold, mean ${(PROJECTION.meanHeldBytes / GiB).toFixed(0)} GiB held (all ASSUMED).`);
    console.log(`  today's chain, one copy, per year (chain-retention human mix, binary): ${fmt(baseline)}`);
    console.log('  threshold   of one owner per holder   (a) payroll+proof      (a′) inline list       (b) + 2 attestations   (c) optimistic         (push)');
    const total = (o: ClaimOption, per: number, min: number) => projectNetwork(o, sizes, { ...common, minClaimMilli: min, bytesPerOwner: per }).total;
    for (const min of [100, 1_000, 10_000]) {
      for (const per of [3 * MiB, 1 * GiB, 10 * GiB]) {
        const cells = OPTIONS.map((o) => `${fmt(total(o, per, min)).padStart(9)} (+${(100 * total(o, per, min) / baseline).toFixed(0)} %)`.padEnd(23));
        console.log(`  ${(min / 1000 + ' UNIT').padStart(9)}   ${fmt(per).padStart(12)}              ${cells.join('')}`);
      }
    }
    // At a 0.1 UNIT threshold a proof-carrying claim per share outweighs the whole chain of today…
    expect(total('a-payroll-proof', 3 * MiB, 100)).toBeGreaterThan(baseline * 10);
    // …an inline list at a 1 UNIT threshold is a fraction of it…
    expect(total('a-inline-list', 1 * GiB, 1_000)).toBeLessThan(baseline * 0.5);
    // …and the optimistic claim is negligible on chain at any layout.
    expect(total('c-optimistic', 3 * MiB, 100)).toBeLessThan(baseline * 0.05);
  });
});
