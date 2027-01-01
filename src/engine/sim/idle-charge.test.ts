import { describe, it, expect } from 'vitest';
import {
  THRESHOLD_MILLI, SUB_THRESHOLD_MILLI, UNIT_MILLI, DRAFT_RULE, CLOSED_RULE, DYN_DEFAULTS,
  chargeOnCredit, decayCharge, steadyIncomeExcess, RuleLedger, evasionTable, payoutThreshold, runDynamics, providerKeeps, gini,
  type RuleKind, type DynArgs,
} from './idle-charge.js';
import { MINT_AMOUNT } from '../core/block.js';
import { MAX_SUBS_PER_PARENT } from '../core/sub-accounts.js';
import { D21_DEFAULTS } from '../core/checkpoint.js';

/* eslint-disable no-console */

/**
 * D28 — the idle-balance charge. Hypotheses H-28a…h are stated in
 * idle-charge.ts; each block below is one of them. Run with
 * --reporter=verbose for the tables
 * (docs/research/2026-12-21/D28-idle-balance-charge.md quotes them).
 */

const M = MINT_AMOUNT;                     // one grant, in milli-UNIT
const unit = (milli: bigint): string => (Number(milli / UNIT_MILLI)).toLocaleString('en-US');
const DAY = 24 * 3600 * 1000;

describe('D28 denominations — independent of the code under test (DECISIONS D7)', () => {
  it('the line is 2,000,000 UNIT, twice the 1,000,000 UNIT grant, in milli-UNIT', () => {
    expect(M).toBe(1_000_000_000n);
    expect(THRESHOLD_MILLI).toBe(2_000_000_000n);
    expect(SUB_THRESHOLD_MILLI * BigInt(MAX_SUBS_PER_PARENT)).toBe(M);
    expect(D21_DEFAULTS.recallAfterMs).toBe(360 * DAY);
  });
});

describe('H-28a — `land` needs no clock and no step size', () => {
  it('a credit pays half of the part that lands above the line, and nothing below it', () => {
    expect(chargeOnCredit('land', M, M)).toBe(0n);                       // 1M → 2M: at the line
    expect(chargeOnCredit('land', 1_500_000_000n, 1_500_000_000n)).toBe(500_000_000n); // 1.5M + 1.5M: 1M lands above
    expect(chargeOnCredit('land', 3n * M, M)).toBe(M / 2n);              // already above: half of all of it
    expect(chargeOnCredit('land', 0n, 1n)).toBe(0n);
  });

  it('splitting one credit into n never changes the total by more than n milli', () => {
    let seed = 12345;
    const rnd = (): number => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let trial = 0; trial < 200; trial++) {
      const start = BigInt(Math.floor(rnd() * 4e9));
      const amount = BigInt(Math.floor(rnd() * 6e9) + 1);
      const n = 1 + Math.floor(rnd() * 40);
      const whole = chargeOnCredit('land', start, amount);
      let level = start, split = 0n, left = amount;
      for (let i = 0; i < n; i++) {
        const piece = i === n - 1 ? left : amount / BigInt(n);
        const c = chargeOnCredit('land', level, piece);
        split += c; level += piece - c; left -= piece;
      }
      // Once above the line the level stays above it (a charge is at most half of what landed above),
      // so every later piece is charged in full: only the floor of each piece differs.
      expect(split <= whole).toBe(true);
      expect(whole - split <= BigInt(n)).toBe(true);
    }
  });

  it('the charge is deterministic in (level, amount): the same on every holder and in a light claim', () => {
    expect(chargeOnCredit('land', 1_999_999_999n, 3n)).toBe(1n);          // 2 milli above → 1
    expect(chargeOnCredit('land', 1_999_999_999n, 2n)).toBe(0n);          // 1 milli above → floor(0.5) = 0
  });
});

describe('H-28b — `cross` is evaded by staying above; `level` depends on batching', () => {
  it('`cross` charges the crossing credit and nothing after it', () => {
    expect(chargeOnCredit('cross', M, M + 2n)).toBe(1n);                  // cross by 2 milli: pay 1
    expect(chargeOnCredit('cross', THRESHOLD_MILLI + 1n, 100n * M)).toBe(0n); // 100 grants land untaxed
  });

  it('`level` charges one credit of 12M less than the same 12M in twelve credits', () => {
    const one = steadyIncomeExcess('level', 12n * M, 1).at(-1)!;
    const twelve = steadyIncomeExcess('level', M, 12).at(-1)!;
    console.log(`\n  level: 12M in ONE credit keeps ${unit(one)} above the line; in TWELVE keeps ${unit(twelve)}`);
    expect(one).toBe(6n * M);
    expect(twelve < M + M / 100n).toBe(true);                              // → one step's income
    expect(one > 5n * twelve).toBe(true);
  });
});

describe('H-28c / H-28d / H-28e — evasion, attacked', () => {
  const show = (label: string, rule = DRAFT_RULE) => {
    const rows = evasionTable(rule);
    console.log(`\n  ${label}: grant 1M + ten payments of 1M (UNIT)`);
    console.log('  strategy                                     humans   controls     charged     in limbo   note');
    for (const r of rows) console.log(`  ${r.strategy.padEnd(44)} ${String(r.humans).padStart(5)} ${unit(r.controlledMilli).padStart(11)} ${unit(r.chargedMilli).padStart(11)} ${unit(r.limboMilli).padStart(12)}   ${r.note}`);
    return new Map(rows.map((r) => [r.strategy.split(' ')[0]!.replace(/[:,]/g, '') + (r.strategy.includes('friend who') ? '-friend' : r.strategy.includes('recall') ? '-recall' : ''), r]));
  };

  it('H-28c: the rule that reads the balance alone is evaded in full by limbo, for free', () => {
    const rows = show('DRAFT — the level is the balance');
    const honest = rows.get('honest')!, limbo = rows.get('limbo')!, friend = rows.get('limbo-friend')!;
    expect(honest.chargedMilli).toBe(4_500_000_000n);                     // 9M lands above → 4.5M
    expect(honest.controlledMilli).toBe(6_500_000_000n);
    expect(limbo.chargedMilli).toBe(0n);
    expect(limbo.controlledMilli).toBe(11n * M);                           // everything kept
    expect(limbo.humans).toBe(1);
    expect(friend.chargedMilli).toBe(0n);
  });

  it('H-28d: counting own unresolved sends closes limbo, and a recall is free', () => {
    const rows = show('CLOSED — the level is balance + own unresolved sends', CLOSED_RULE);
    const honest = rows.get('honest')!;
    for (const key of ['limbo', 'limbo-friend', 'limbo-recall', 'defer']) {
      expect(rows.get(key)!.chargedMilli, key).toBe(honest.chargedMilli);
      expect(rows.get(key)!.controlledMilli, key).toBe(honest.controlledMilli);
    }
    expect(rows.get('round')!.chargedMilli > honest.chargedMilli).toBe(true); // a round trip is charged twice
    expect(rows.get('spend')!.chargedMilli).toBe(0n);                      // circulation is never charged
    expect(rows.get('many')!.chargedMilli).toBe(0n);                       // 9 more humans, each under its own line
    expect(rows.get('many')!.humans).toBe(10);
  });

  it('H-28d: an honest recall — charged when the level is the balance, free when the send was counted', () => {
    const run = (rule: typeof DRAFT_RULE) => {
      const L = new RuleLedger(rule); L.open('A');
      L.income('A', 900_000_000n);                                         // 1.9M
      const id = L.send('A', 'typo', 500_000_000n, 0);                     // mis-sent; balance 1.4M
      const onCredit = L.income('A', 200_000_000n);                        // a 200k payment arrives
      const onRecall = L.recall(id, 360 * DAY);
      return { onCredit, onRecall, end: L.balanceOf('A') };
    };
    const draft = run(DRAFT_RULE), closed = run(CLOSED_RULE);
    console.log(`\n  a 500k payment to a dead address, recalled at day 360 (balance 1.9M before it, 200k received meanwhile):`);
    console.log(`    level = balance:               charged ${unit(draft.onCredit)} on the credit, ${unit(draft.onRecall)} on the recall, ends ${unit(draft.end)}`);
    console.log(`    level = balance + unresolved:  charged ${unit(closed.onCredit)} on the credit, ${unit(closed.onRecall)} on the recall, ends ${unit(closed.end)}`);
    expect(draft.onCredit).toBe(0n);
    expect(draft.onRecall).toBe(50_000_000n);                              // 1.6M + 0.5M → 100k above
    expect(closed.onCredit).toBe(50_000_000n);                             // level 1.9M + 0.2M → 100k above
    expect(closed.onRecall).toBe(0n);
    expect(draft.end).toBe(closed.end);                                    // the same 50k, at a different block
    expect(() => new RuleLedger(DRAFT_RULE).recall(0, 0)).toThrow();
  });

  it('H-28e: sub-account wallets shelter exactly 16 × the sub line, under either level', () => {
    for (const rule of [DRAFT_RULE, CLOSED_RULE]) {
      const rows = evasionTable(rule);
      const honest = rows.find((r) => r.strategy.startsWith('honest'))!, subs = rows.find((r) => r.strategy.startsWith('sub-account'))!;
      const sheltered = SUB_THRESHOLD_MILLI * BigInt(MAX_SUBS_PER_PARENT);
      expect(honest.chargedMilli - subs.chargedMilli).toBe(sheltered / 2n);
      expect(subs.controlledMilli - honest.controlledMilli).toBe(sheltered / 2n);
    }
  });

  it('without a sub line (each device has the main\'s 2M), one human shelters 34M', () => {
    const rule = { ...CLOSED_RULE, subThresholdMilli: THRESHOLD_MILLI };
    const L = new RuleLedger(rule); L.open('A');
    for (let i = 0; i < MAX_SUBS_PER_PARENT; i++) L.open(`A.d${i}`, 'A');
    let charged = 0n;
    for (let i = 0; i < 33; i++) {                                         // 33 payments of 1M
      charged += L.income('A', M);
      const dev = `A.d${i % MAX_SUBS_PER_PARENT}`;
      if (L.balanceOf(dev) < THRESHOLD_MILLI) { L.claim(L.send('A', dev, M, i)); L.checkpoint('A'); }
    }
    expect(charged).toBe(0n);
    expect(THRESHOLD_MILLI * BigInt(MAX_SUBS_PER_PARENT + 1)).toBe(34n * M);
  });
});

describe('H-28f — "≥ 1 UNIT per receiving account" is per head, not per network', () => {
  it('the pot needed grows with N; whether it is met does not', () => {
    console.log('\n  humans      pot for 1 UNIT each   = grants   excess credit needed   bytes if each payout were a block');
    for (const n of [1e9, 1e10]) {
      const r = payoutThreshold(n, 0.001, 100_000);
      console.log(`  ${n.toExponential(0).padStart(6)}   ${r.potNeededUnit.toExponential(1).padStart(18)} ${String(r.grantsEquivalent).padStart(9)} ${r.excessNeededUnit.toExponential(1).padStart(18)}     ${(r.perPayoutBlockBytes / 1e12).toFixed(2)} TB`);
      expect(r.potNeededUnit).toBe(n);
      expect(r.shareOfGrantedSupply).toBe(1e-6);                           // one millionth of what was granted
    }
    console.log('\n  share crossing × excess each (UNIT/yr) → UNIT per human per year → first payout');
    for (const [share, excess] of [[0.00001, 10_000], [0.0001, 100_000], [0.001, 100_000], [0.01, 1_000_000]] as const) {
      const a = payoutThreshold(1e9, share, excess), b = payoutThreshold(1e10, share, excess);
      console.log(`  ${(share * 100).toFixed(3).padStart(7)} % × ${String(excess).padStart(9)} → ${a.payoutsPerYear.toFixed(2).padStart(9)} → ${a.yearsToFirstPayout < 1 ? `${(a.yearsToFirstPayout * 365).toFixed(1)} days` : `${a.yearsToFirstPayout.toFixed(1)} years`}`);
      expect(a.yearsToFirstPayout).toBe(b.yearsToFirstPayout);             // H-28f
    }
    // The bar is met within a year iff crossers × excess ≥ 2 UNIT per human per year.
    expect(payoutThreshold(1e10, 0.0001, 20_000).yearsToFirstPayout).toBeCloseTo(1, 9);
    // One payout as a block on every chain at 10¹⁰: 2.58 TB (258 B each) — folded into the yearly checkpoint it is 4–5 B.
    expect(payoutThreshold(1e10, 0.001, 100_000).perPayoutBlockBytes).toBe(2.58e12);
  });
});

describe('H-28g — does "halving the distance" converge, for one account?', () => {
  it('`land` grows at half speed for ever; `level` and `decay` settle', () => {
    const income = M / 10n;                                                // 100,000 UNIT a month above the line
    console.log('\n  excess above 2M after n monthly credits of 100,000 UNIT (UNIT):');
    console.log('  rule     12 mo        60 mo       120 mo       600 mo');
    const at = (k: RuleKind, n: number): bigint => steadyIncomeExcess(k, income, n).at(-1)!;
    for (const k of ['none', 'cross', 'land', 'level', 'decay'] as const) {
      console.log(`  ${k.padEnd(6)} ${[12, 60, 120, 600].map((n) => unit(at(k, n)).padStart(11)).join('  ')}`);
    }
    expect(at('land', 600)).toBe(300n * income);                           // exactly half of 600 × 100k
    expect(at('land', 600) > at('land', 120)).toBe(true);
    expect(at('level', 600)).toBe(at('level', 120));                       // settled…
    expect(at('level', 600) <= income && at('level', 600) > income - 10n).toBe(true); // …at one step's income
    const d = Number(at('decay', 600)) / Number(income);
    expect(d).toBeGreaterThan(17.5); expect(d).toBeLessThan(18.5);         // 1 / (1 − 2^(−30/365)) = 18.06 steps of income
    expect(Number(at('decay', 600) - at('decay', 590)) / Number(income)).toBeLessThan(0.001);
    expect(at('cross', 600)).toBe(income / 2n + 599n * income);            // one charge, ever
  });

  it('`decay` reads the account\'s own clock: a clock that does not advance pays nothing', () => {
    expect(decayCharge(3n * M, 0, 365 * DAY)).toBe(0n);
    expect(decayCharge(3n * M, 365 * DAY, 365 * DAY)).toBe(M / 2n);
  });

  it('what a provider keeps under `land`', () => {
    console.log('\n  provider income (UNIT/yr) from a 1M balance, over 10 years: kept, charged, effective rate');
    for (const y of [50_000, 100_000, 304_000, 1_000_000, 10_000_000, 25_000_000]) {
      const r = providerKeeps(1_000_000, y, 10);
      console.log(`  ${y.toLocaleString('en-US').padStart(12)} → kept ${Math.round(r.keptUnit).toLocaleString('en-US').padStart(13)}, charged ${Math.round(r.chargedUnit).toLocaleString('en-US').padStart(13)}, ${(r.effectiveRate * 100).toFixed(1)} %`);
    }
    expect(providerKeeps(1_000_000, 100_000, 10).chargedUnit).toBe(0);     // 1M of room: never reaches the line
    expect(providerKeeps(1_000_000, 25_000_000, 10).effectiveRate).toBeCloseTo(0.498, 3);
    expect(providerKeeps(1_000_000, 304_000, 10).effectiveRate).toBeGreaterThan(0.33);
  });
});

describe('H-28h — balance distributions over 50 years (ASSUMED commerce)', () => {
  const run = (p: Partial<DynArgs>) => runDynamics({ agents: 5_000, ...p });
  const line = (label: string, r: ReturnType<typeof runDynamics>): void => {
    for (const y of [10, 30, 50]) {
      const row = r.years[y - 1]!;
      console.log(`  ${(y === 10 ? label : '').padEnd(34)} ${String(y).padStart(3)}  ${row.gini.toFixed(3)}  ${(row.top1Share * 100).toFixed(1).padStart(5)} %  ${(row.aboveShare * 100).toFixed(2).padStart(6)} %  ${Math.round(row.maxUnit).toLocaleString('en-US').padStart(13)}  ${Math.round(row.medianUnit).toLocaleString('en-US').padStart(10)}  ${row.chargedPerHuman.toFixed(0).padStart(8)}  ${row.ubiPerHuman.toFixed(0).padStart(7)}  ${Math.round(row.supplyPerHuman).toLocaleString('en-US').padStart(10)}`);
    }
  };
  const HEAD = '  variant                            year  Gini   top 1 %   above 2M        largest      median   charged      UBI   supply/human';

  it('the variants side by side (α = 1.5, 10 % of a balance spent a year)', () => {
    console.log(`\n${HEAD}`);
    const none = run({});
    const landBurn = run({ rule: 'land', sink: 'burn' });
    const landPot = run({ rule: 'land', sink: 'pot' });
    const landLeaky = run({ rule: 'land', sink: 'burn', evasion: 1 });
    const levelPot = run({ rule: 'level', sink: 'pot' });
    const decayPot = run({ rule: 'decay', sink: 'pot' });
    const landPotFee = run({ rule: 'land', sink: 'pot', feeToHolders: 0.9 });
    const noneFee = run({ feeToHolders: 0.9 });
    const landBurnGrowth = run({ rule: 'land', sink: 'burn', growthPerYear: 0.05, years: 50 });
    line('no rule', none);
    line('land, burned', landBurn);
    line('land, pot shared yearly', landPot);
    line('land, burned, fully evaded', landLeaky);
    line('level (monthly step), pot', levelPot);
    line('decay (1-year half-life), pot', decayPot);
    line('no rule + D22 fee 90 % to holders', noneFee);
    line('land, pot + D22 fee 90 % to holders', landPotFee);
    line('land, burned, +5 % humans a year', landBurnGrowth);

    const end = (r: ReturnType<typeof runDynamics>) => r.years.at(-1)!;
    // The rule halves the top share; evaded, it does nothing.
    expect(end(landPot).top1Share).toBeLessThan(end(none).top1Share * 0.6);
    // FINDING (the first guess, "fewer accounts above the line", was falsified): shared out, the
    // charge lifts accounts sitting just under 2M over it — the COUNT above the line does not fall.
    expect(end(landPot).aboveShare).toBeGreaterThanOrEqual(end(none).aboveShare);
    // Burned, the count does fall — because the supply under everyone falls.
    expect(end(landBurn).aboveShare).toBeLessThan(end(none).aboveShare);
    expect(end(landLeaky).gini).toBeCloseTo(end(none).gini, 6);
    // Burned: supply per human falls below the no-rule run and keeps falling.
    expect(end(landBurn).supplyPerHuman).toBeLessThan(end(none).supplyPerHuman * 0.9);
    expect(landBurn.years[49]!.supplyPerHuman).toBeLessThan(landBurn.years[29]!.supplyPerHuman);
    // Pot: nothing is created or destroyed by the rule — held = created − destroyed.
    for (const r of [none, landBurn, landPot, levelPot, decayPot, landPotFee, landBurnGrowth]) {
      expect(Math.abs(r.heldUnit - (r.createdUnit - r.destroyedUnit)) / r.createdUnit).toBeLessThan(1e-9);
    }
    expect(end(landPot).supplyPerHuman).toBeGreaterThan(end(landBurn).supplyPerHuman);
    // The 1 UNIT bar never binds at these flows: the pot pays every year.
    expect(landPot.years.every((y) => y.paid)).toBe(true);
    // `level` and `decay` cap harder than `land`.
    expect(end(levelPot).maxUnit).toBeLessThan(end(landPot).maxUnit);
    expect(end(decayPot).maxUnit).toBeLessThan(end(landPot).maxUnit);
  });

  it('sensitivity: who sells how much (α) and how fast money turns over decide the result, not the rule', () => {
    console.log('\n  year 50, land + pot vs no rule:   α    spend/yr   above 2M (none → rule)    top 1 % (none → rule)    charged/human/yr');
    for (const alpha of [1.2, 1.5, 2, 3]) {
      for (const spend of [0.02, 0.1, 0.5]) {
        const none = run({ paretoAlpha: alpha, spendPerYear: spend }).years.at(-1)!;
        const rule = run({ paretoAlpha: alpha, spendPerYear: spend, rule: 'land', sink: 'pot' }).years.at(-1)!;
        console.log(`  ${''.padEnd(32)} ${alpha.toFixed(1)}   ${(spend * 100).toFixed(0).padStart(4)} %     ${(none.aboveShare * 100).toFixed(2).padStart(6)} % → ${(rule.aboveShare * 100).toFixed(2).padStart(5)} %        ${(none.top1Share * 100).toFixed(1).padStart(5)} % → ${(rule.top1Share * 100).toFixed(1).padStart(5)} %      ${rule.chargedPerHuman.toFixed(0).padStart(8)}`);
        expect(rule.top1Share).toBeLessThanOrEqual(none.top1Share + 1e-9);
      }
    }
    // With an even economy (α = 3) and slow turnover the line is barely touched.
    const even = run({ paretoAlpha: 3, spendPerYear: 0.02, rule: 'land', sink: 'pot' }).years.at(-1)!;
    expect(even.aboveShare).toBeLessThan(0.02);
  });

  it('earning rates are NOT settled (storage/reward deferred): the result under ×0, ×1, ×10 rates', () => {
    // Storage price and read mint are parameters: D22/D23/D26 and the read mint are open, and more
    // copies for high-demand files could change both. The rule's effect on the top must not hinge on them.
    console.log('\n  year 50, land + pot vs no rule:   store UNIT/GiB·mo   mint UNIT/GiB   above 2M (none → rule)   top 1 % (none → rule)   charged/human/yr   supply/human (rule)');
    for (const [store, mint] of [[0, 0], [10, 1], [10, 10], [100, 1], [100, 10]] as const) {
      const none = run({ storeUnitPerGiBMonth: store, mintUnitPerGiB: mint }).years.at(-1)!;
      const rule = run({ storeUnitPerGiBMonth: store, mintUnitPerGiB: mint, rule: 'land', sink: 'pot' }).years.at(-1)!;
      console.log(`  ${''.padEnd(32)} ${String(store).padStart(10)} ${String(mint).padStart(15)}      ${(none.aboveShare * 100).toFixed(2).padStart(6)} % → ${(rule.aboveShare * 100).toFixed(2).padStart(5)} %      ${(none.top1Share * 100).toFixed(1).padStart(5)} % → ${(rule.top1Share * 100).toFixed(1).padStart(5)} %   ${rule.chargedPerHuman.toFixed(0).padStart(10)}   ${Math.round(rule.supplyPerHuman).toLocaleString('en-US').padStart(12)}`);
      expect(rule.top1Share).toBeLessThan(none.top1Share * 0.7);
    }
    // The defaults are today's code values.
    expect(runDynamics({ agents: 500, years: 2 }).years.at(-1)!.supplyPerHuman)
      .toBeCloseTo(runDynamics({ agents: 500, years: 2, storeUnitPerGiBMonth: 10, mintUnitPerGiB: 1 }).years.at(-1)!.supplyPerHuman, 9);
  });

  it('under the rates in force since 2026-12-29 (the fee goes to those who keep the files, reads create nothing): burned, the charge can empty the network; shared out, it cannot', () => {
    // What a commit burns, three days of what it adds, is left out: under 1 % of a fee paid for a year and more (ASSUMED).
    const live = { feeToHolders: 1, mintUnitPerGiB: 0 }, n = (x: number): string => Math.round(x).toLocaleString('en-US');
    console.log('\n  live rates, year 50                      top 1 %                   median UNIT                 UNIT per human\n  α    spent/yr  humans +/yr    none  burned  shared       none    burned    shared     none    burned    shared    (burned, year 10)');
    const left: number[] = [];
    for (const [alpha, spend, grow] of [[3, 0.02, 0], [3, 0.1, 0], [1.5, 0.1, 0], [1.5, 0.1, 0.05], [1.5, 0.5, 0], [1.5, 0.5, 0.05], [1.2, 0.5, 0]] as const) {
      const of = { ...live, paretoAlpha: alpha, spendPerYear: spend, growthPerYear: grow };
      const none = run(of).years.at(-1)!, b = run({ ...of, rule: 'land' }).years, burned = b.at(-1)!, shared = run({ ...of, rule: 'land', sink: 'pot' }).years.at(-1)!, all = [none, burned, shared];
      console.log(`  ${alpha}  ${spend}  ${grow}   ${all.map(y => `${(y.top1Share * 100).toFixed(1)} %`).join('  ')}   ${all.map(y => n(y.medianUnit)).join('  ')}   ${all.map(y => n(y.supplyPerHuman)).join('  ')}   (${n(b[9]!.supplyPerHuman)})`);
      expect(shared.top1Share).toBeLessThan(none.top1Share * 0.8);
      expect(shared.supplyPerHuman).toBeCloseTo(none.supplyPerHuman, 0);   // nothing is destroyed
      left.push(burned.supplyPerHuman / none.supplyPerHuman);
    }
    expect(Math.max(...left)).toBeGreaterThan(0.8);    // an even, slow economy hardly notices
    expect(Math.min(...left)).toBeLessThan(0.05);      // FOUND 2027-01-01: a fast, uneven one loses 19 of 20 UNIT
  });

  it('a pot with no rule (D21 alone): the 10-year pool pays from year 11', () => {
    const r = run({});
    expect(r.years[9]!.ubiPerHuman).toBe(0);
    expect(r.years[10]!.ubiPerHuman).toBeGreaterThan(0);
    console.log(`\n  D21 pot alone (1 % of payments unclaimed, half recalled — ASSUMED): UBI ${r.years[10]!.ubiPerHuman.toFixed(0)} UNIT per human in year 11, ${r.years[49]!.ubiPerHuman.toFixed(0)} in year 50`);
  });

  it('gini() is 0 for equal balances and → 1 for one holder', () => {
    expect(gini(Float64Array.from([5, 5, 5, 5]))).toBeCloseTo(0, 12);
    expect(gini(Float64Array.from([0, 0, 0, 100]))).toBeCloseTo(0.75, 12);
    expect(DYN_DEFAULTS.minShareUnit).toBe(1);
  });
});
