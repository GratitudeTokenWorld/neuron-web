/**
 * The idle-balance charge ("the 2M rule") — D28 research. NOTHING HERE IS
 * DECIDED and no production path is changed. (Lucian, 2026-12-21: "a 50% tax
 * starting with accounts that have more than 2M units … only the part above 2M
 * is taxed … halving the distance with every new step"; then: "needs more
 * work, for 1B or 10B users this might be problematic".) Write-up:
 * docs/research/2026-12-21/D28-idle-balance-charge.md.
 *
 * Four parts: (1) the candidate rules as exact integer functions; (2) a small
 * exact ledger with D21's unclaimed sends ("limbo") and sub-accounts, to run
 * each evasion against each rule; (3) the "≥ 1 UNIT per receiving account"
 * arithmetic; (4) balance distributions over decades under ASSUMED commerce.
 *
 * ## Hypotheses and falsifiers
 *
 * - **H-28a** — "charge half of what LANDS above the line" (`land`) is the one
 *   reading of the draft that needs no clock and no step size: the total
 *   charged is the same however a credit is split. *Falsified if* splitting
 *   one credit into n changes the total by more than n milli (floor dust).
 * - **H-28b** — "charged once each time it crosses" (`cross`) is evaded by
 *   staying above, and "halve the whole excess at each step" (`level`) depends
 *   on how the holder batches its credits. *Falsified if* `cross` charges a
 *   credit that lands on a balance already above the line, or `level` charges
 *   the same for one credit as for the same amount in twelve.
 * - **H-28c** — under D21 an unclaimed send is on nobody's balance, so every
 *   balance-threshold rule is evaded for free by sending to a device
 *   sub-account that never claims. *Falsified if* the limbo strategy is
 *   charged anything while the rule reads the balance alone.
 * - **H-28d** — counting an account's own unresolved sends toward its level
 *   (`countOutstanding`, reset by a cosigned checkpoint) closes limbo and makes
 *   a recall free. *Falsified if* the limbo strategy then keeps more than the
 *   honest one, or an honest recall is charged.
 * - **H-28e** — one human's shelter through sub-accounts is bounded by
 *   `threshold + MAX_SUBS × subThreshold`. *Falsified if* the sub-wallet
 *   strategy keeps more untaxed.
 * - **H-28f** — the "≥ 1 UNIT per receiving account" bar is per head: whether
 *   it is met depends on the charge collected PER HUMAN per year, not on N.
 *   *Falsified if* the years-to-first-payout differ between 10⁹ and 10¹⁰ at
 *   the same per-human inflow.
 * - **H-28g** — for one account with a steady income above the line, `land`
 *   never converges (it grows at half speed), `level` converges to line + one
 *   step's income, `decay` to a level set by the half-life. *Falsified if*
 *   `land`'s excess stops growing, or the other two keep growing.
 * - **H-28h** — burned, the charge drains supply; pooled and shared, supply is
 *   conserved and the top share falls. *Falsified if* the burn variant ends
 *   with more supply per human than the no-rule run, or the pot variant's held
 *   total differs from created − destroyed. (A first guess — "the rule lowers
 *   the NUMBER of accounts above the line" — WAS falsified for the pot: the
 *   share lifts accounts sitting just under 2M over it. Pinned as a finding.)
 *
 * ## Inputs
 *
 * CODE — the grant (`MINT_AMOUNT`), `MAX_SUBS_PER_PARENT`, D21's 360-day
 * recall and 10-year pool, the storage price and read mint, `SUPPLY_MIX` /
 * `HOLDER_MIX` (themselves ASSUMED). ASSUMED — the whole commerce model of
 * part 4 (who sells how much: a Pareto weight; how fast balances turn over),
 * the unclaimed and recalled shares, the sub-account threshold. DERIVED —
 * every table. Nothing here is MEASURED on a network: no population exists.
 */

import { MINT_AMOUNT } from '../core/block.js';
import { MAX_SUBS_PER_PARENT } from '../core/sub-accounts.js';
import { D21_DEFAULTS } from '../core/checkpoint.js';
import { GB_BYTES } from '../content/storage-price.js';

/**
 * ASSUMED population (no testnet population exists to measure): what share of
 * humans stores how much, and how much reading each credits to providers per
 * period. Every output that uses it inherits the label: a projection.
 */
const SUPPLY_MIX: ReadonlyArray<{ share: number; storedBytes: number; creditedPerPeriod: number }> = [
  { share: 0.60, storedBytes: 0.5 * GB_BYTES, creditedPerPeriod: 5 * GB_BYTES },
  { share: 0.25, storedBytes: 5 * GB_BYTES, creditedPerPeriod: 10 * GB_BYTES },
  { share: 0.10, storedBytes: 50 * GB_BYTES, creditedPerPeriod: 20 * GB_BYTES },
  { share: 0.04, storedBytes: 200 * GB_BYTES, creditedPerPeriod: 50 * GB_BYTES },
  { share: 0.01, storedBytes: 2048 * GB_BYTES, creditedPerPeriod: 100 * GB_BYTES },
];

/**
 * ASSUMED: who offers how much disk. No population exists to measure. Chosen
 * so the fleet (382.8 GiB per human) covers `SUPPLY_MIX`'s demand at ten
 * copies (350.3 GiB per human); every output inherits the label.
 */
const HOLDER_MIX: ReadonlyArray<{ name: string; share: number; offeredGiB: number }> = [
  { name: 'none', share: 0.50, offeredGiB: 0 },
  { name: 'phone', share: 0.30, offeredGiB: 16 },
  { name: 'laptop', share: 0.14, offeredGiB: 200 },
  { name: 'desktop', share: 0.05, offeredGiB: 2_000 },
  { name: 'server', share: 0.01, offeredGiB: 25_000 },
];

export const UNIT_MILLI = 1000n;
/** Lucian's line: twice the signup grant. */
export const THRESHOLD_MILLI = 2n * MINT_AMOUNT;
/** ASSUMED: each sub-account's own line, so that 16 of them add at most one grant. */
export const SUB_THRESHOLD_MILLI = MINT_AMOUNT / BigInt(MAX_SUBS_PER_PARENT);
const DAY_MS = 24 * 3600 * 1000;

// ── 1. The candidate rules, exact ──────────────────────────────────────────────

/**
 * - `cross`: half of the excess, only on a credit that takes the level from at
 *   or below the line to above it (the literal "one time every time it reaches").
 * - `land`: half of the part of each credit that lands above the line.
 * - `level`: on each credit, half of the WHOLE excess after it ("halving the distance").
 * - `decay`: no charge on credits; the excess halves every `halfLifeMs` of the
 *   account's own clock (lazy, like the storage charge).
 */
export type RuleKind = 'none' | 'cross' | 'land' | 'level' | 'decay';

const max0 = (x: bigint): bigint => (x > 0n ? x : 0n);

/** What a credit of `amount` landing on `level` pays (milli-UNIT, rounded DOWN). */
export function chargeOnCredit(kind: RuleKind, level: bigint, amount: bigint, threshold = THRESHOLD_MILLI, permille = 500): bigint {
  if (amount <= 0n) return 0n;
  const after = level + amount;
  switch (kind) {
    case 'land': return ((max0(after - threshold) - max0(level - threshold)) * BigInt(permille)) / 1000n;
    case 'level': return (max0(after - threshold) * BigInt(permille)) / 1000n;
    case 'cross': return level <= threshold && after > threshold ? ((after - threshold) * BigInt(permille)) / 1000n : 0n;
    default: return 0n;
  }
}

/**
 * `decay`: what the excess above the line loses over `dtMs`. A float factor is
 * fine for a sim; a consensus rule would need an integer table (not designed).
 */
export function decayCharge(level: bigint, dtMs: number, halfLifeMs: number, threshold = THRESHOLD_MILLI): bigint {
  const excess = max0(level - threshold);
  if (excess === 0n || dtMs <= 0) return 0n;
  const lost = 1 - Math.pow(2, -dtMs / halfLifeMs);
  return (excess * BigInt(Math.round(lost * 1e9))) / 1_000_000_000n;
}

/** One account, `steps` equal credits of `income` each (spaced `stepMs`): the excess above the line after each. */
export function steadyIncomeExcess(kind: RuleKind, income: bigint, steps: number, stepMs = 30 * DAY_MS, halfLifeMs = 365 * DAY_MS): bigint[] {
  let level = THRESHOLD_MILLI;
  const out: bigint[] = [];
  for (let i = 0; i < steps; i++) {
    if (kind === 'decay') level -= decayCharge(level, stepMs, halfLifeMs);
    level += income - chargeOnCredit(kind, level, income);
    out.push(level - THRESHOLD_MILLI);
  }
  return out;
}

// ── 2. An exact ledger with limbo and sub-accounts ─────────────────────────────

export interface LedgerRule {
  kind: RuleKind;
  thresholdMilli: bigint;
  subThresholdMilli: bigint;
  permille: number;
  /**
   * The level a credit lands on is balance + the account's own unresolved
   * sends, as its chain knows them: every send since the last checkpoint plus
   * what that checkpoint's cosigners stated was still unresolved.
   */
  countOutstanding: boolean;
}

export const DRAFT_RULE: LedgerRule = {
  kind: 'land', thresholdMilli: THRESHOLD_MILLI, subThresholdMilli: SUB_THRESHOLD_MILLI, permille: 500, countOutstanding: false,
};
export const CLOSED_RULE: LedgerRule = { ...DRAFT_RULE, countOutstanding: true };

interface Acct { id: string; root: string; balance: bigint; outstanding: bigint; charged: bigint }
interface Send { id: number; from: string; to: string; amount: bigint; ts: number; state: 'limbo' | 'claimed' | 'recalled' }

/** A model of the candidate rule over D21's send / claim / recall — NOT the shipping ledger. */
export class RuleLedger {
  readonly accounts = new Map<string, Acct>();
  readonly sends: Send[] = [];
  burned = 0n;
  blocks = 0;
  constructor(readonly rule: LedgerRule) {}

  open(id: string, parent?: string): void {
    this.accounts.set(id, { id, root: parent ?? id, balance: parent ? 0n : MINT_AMOUNT, outstanding: 0n, charged: 0n });
    this.blocks++;
  }
  private a(id: string): Acct {
    const x = this.accounts.get(id);
    if (!x) throw new Error(`no account ${id}`);
    return x;
  }
  levelOf(id: string): bigint {
    const x = this.a(id);
    return x.balance + (this.rule.countOutstanding ? x.outstanding : 0n);
  }
  private credit(id: string, amount: bigint): bigint {
    const x = this.a(id);
    const threshold = x.root === x.id ? this.rule.thresholdMilli : this.rule.subThresholdMilli;
    const charge = chargeOnCredit(this.rule.kind, this.levelOf(id), amount, threshold, this.rule.permille);
    x.balance += amount - charge;
    x.charged += charge;
    this.burned += charge;
    this.blocks++;
    return charge;
  }
  /** A credit from outside the model (a customer's claimed payment, pay). */
  income(id: string, amount: bigint): bigint { return this.credit(id, amount); }
  send(from: string, to: string, amount: bigint, ts: number): number {
    const x = this.a(from);
    if (x.balance < amount) throw new Error(`${from} cannot send ${amount}`);
    x.balance -= amount;
    x.outstanding += amount;
    this.sends.push({ id: this.sends.length, from, to, amount, ts, state: 'limbo' });
    this.blocks++;
    return this.sends.length - 1;
  }
  claim(sendId: number): bigint {
    const s = this.sends[sendId]!;
    if (s.state !== 'limbo') throw new Error('send already resolved');
    s.state = 'claimed';
    return this.credit(s.to, s.amount);
  }
  /** D21: from 360 days, by the sender's own clock. Free when the level already counted the send. */
  recall(sendId: number, ts: number): bigint {
    const s = this.sends[sendId]!;
    if (s.state !== 'limbo') throw new Error('send already resolved');
    if (ts < s.ts + D21_DEFAULTS.recallAfterMs) throw new Error('before the recall horizon');
    s.state = 'recalled';
    const x = this.a(s.from);
    x.outstanding -= s.amount;
    if (this.rule.countOutstanding) { x.balance += s.amount; this.blocks++; return 0n; }
    return this.credit(s.from, s.amount);
  }
  /** A cosigned checkpoint restates `outstanding` as what the referees still hold unresolved. */
  checkpoint(id: string): void {
    this.a(id).outstanding = this.sends.filter((s) => s.from === id && s.state === 'limbo').reduce((t, s) => t + s.amount, 0n);
    this.blocks++;
  }
  balanceOf(id: string): bigint { return this.a(id).balance; }
  /** Unclaimed sends FROM any of `ids` — money on nobody's balance. */
  limboFrom(ids: readonly string[]): bigint {
    return this.sends.filter((s) => s.state === 'limbo' && ids.includes(s.from)).reduce((t, s) => t + s.amount, 0n);
  }
  chargedTo(ids: readonly string[]): bigint { return ids.reduce((t, id) => t + this.a(id).charged, 0n); }
}

export interface EvasionRow {
  strategy: string;
  /** Humans the strategy needs, the earner included. */
  humans: number;
  /** milli-UNIT the earner ends up controlling: balances, own limbo, own subs, straws' balances. */
  controlledMilli: bigint;
  chargedMilli: bigint;
  /** Of the controlled amount, what sits on no balance. */
  limboMilli: bigint;
  note: string;
}

/**
 * Every strategy earns the same thing: `payments` customer payments of
 * `each` milli-UNIT on top of the grant, and spends nothing (except
 * `spend-first`). What differs is where the money is when a credit lands.
 */
export function evasionTable(rule: LedgerRule, payments = 10, each = MINT_AMOUNT): EvasionRow[] {
  const rows: EvasionRow[] = [];
  const YEAR = 365 * DAY_MS;

  { // 1. Honest: claim everything as it arrives.
    const L = new RuleLedger(rule); L.open('A');
    for (let i = 0; i < payments; i++) L.income('A', each);
    rows.push({ strategy: 'honest (claim as paid)', humans: 1, controlledMilli: L.balanceOf('A'), chargedMilli: L.chargedTo(['A']), limboMilli: 0n, note: 'the reference' });
  }
  { // 2. Limbo to a device sub-account that never claims.
    const L = new RuleLedger(rule); L.open('A'); L.open('A.dev', 'A');
    for (let i = 0; i < payments; i++) {
      L.income('A', each);
      const spare = L.balanceOf('A') - MINT_AMOUNT;          // keep one grant on the balance
      if (spare > 0n) L.send('A', 'A.dev', spare, i * DAY_MS);
      L.checkpoint('A');
    }
    const limbo = L.limboFrom(['A']);
    rows.push({ strategy: 'limbo: send to own device, never claim', humans: 1, controlledMilli: L.balanceOf('A') + limbo, chargedMilli: L.chargedTo(['A', 'A.dev']), limboMilli: limbo, note: 'claimable by the device, or recallable from day 360, for 10 years' });
  }
  { // 3. Limbo to a friend who never claims.
    const L = new RuleLedger(rule); L.open('A'); L.open('B');
    for (let i = 0; i < payments; i++) {
      L.income('A', each);
      const spare = L.balanceOf('A') - MINT_AMOUNT;
      if (spare > 0n) L.send('A', 'B', spare, i * DAY_MS);
      L.checkpoint('A');
    }
    const limbo = L.limboFrom(['A']);
    rows.push({ strategy: 'limbo: send to a friend who never claims', humans: 2, controlledMilli: L.balanceOf('A') + limbo, chargedMilli: L.chargedTo(['A', 'B']), limboMilli: limbo, note: 'the friend can take it' });
  }
  { // 4. Limbo, then recalled after the horizon (what a recall costs).
    const L = new RuleLedger(rule); L.open('A'); L.open('A.dev', 'A');
    const ids: number[] = [];
    for (let i = 0; i < payments; i++) {
      L.income('A', each);
      const spare = L.balanceOf('A') - MINT_AMOUNT;
      if (spare > 0n) ids.push(L.send('A', 'A.dev', spare, 0));
    }
    for (const id of ids) L.recall(id, YEAR);
    rows.push({ strategy: 'limbo, then recall everything at day 365', humans: 1, controlledMilli: L.balanceOf('A'), chargedMilli: L.chargedTo(['A']), limboMilli: 0n, note: 'the money is back on the balance' });
  }
  { // 5. Round trip: a friend claims the excess and sends it back.
    const L = new RuleLedger(rule); L.open('A'); L.open('B');
    for (let i = 0; i < payments; i++) {
      L.income('A', each);
      const spare = L.balanceOf('A') - MINT_AMOUNT;
      if (spare > 0n) { L.claim(L.send('A', 'B', spare, i * DAY_MS)); L.checkpoint('A'); }
    }
    const back = L.balanceOf('B') - MINT_AMOUNT;
    if (back > 0n) { L.claim(L.send('B', 'A', back, YEAR)); L.checkpoint('B'); }
    rows.push({ strategy: 'round trip through a friend', humans: 2, controlledMilli: L.balanceOf('A') + L.balanceOf('B') - MINT_AMOUNT, chargedMilli: L.chargedTo(['A', 'B']), limboMilli: 0n, note: 'the friend\'s own grant excluded' });
  }
  { // 6. Many humans: each payment goes to a straw with room under its own line.
    const L = new RuleLedger(rule); L.open('A');
    const room = rule.thresholdMilli - MINT_AMOUNT;
    let straws = 0, held = 0n;
    for (let i = 0; i < payments; i++) {
      if (L.balanceOf('A') + each <= rule.thresholdMilli) { L.income('A', each); continue; }
      let left = each;
      while (left > 0n) {
        const id = `S${straws++}`; L.open(id);
        const take = left < room ? left : room;
        L.income(id, take); held += take; left -= take;
      }
    }
    rows.push({ strategy: 'many humans (each holds up to its own line)', humans: 1 + straws, controlledMilli: L.balanceOf('A') + held, chargedMilli: L.burned, limboMilli: 0n, note: 'each straw holds the key to its share' });
  }
  { // 7. Sub-account wallets: every device claims up to its own line.
    const L = new RuleLedger(rule); L.open('A');
    const subs = Array.from({ length: MAX_SUBS_PER_PARENT }, (_, i) => `A.d${i}`);
    for (const s of subs) L.open(s, 'A');
    let filled = false;
    for (let i = 0; i < payments; i++) {
      L.income('A', each);
      if (!filled) {
        for (const s of subs) L.claim(L.send('A', s, rule.subThresholdMilli, i * DAY_MS));
        L.checkpoint('A');
        filled = true;
      }
    }
    const inSubs = subs.reduce((t, s) => t + L.balanceOf(s), 0n);
    rows.push({ strategy: `sub-account wallets (${MAX_SUBS_PER_PARENT} devices)`, humans: 1, controlledMilli: L.balanceOf('A') + inSubs, chargedMilli: L.chargedTo(['A', ...subs]), limboMilli: 0n, note: `each device's line is ${SUB_THRESHOLD_MILLI / UNIT_MILLI} UNIT (ASSUMED)` });
  }
  { // 8. Never writing a block: leave the customers' sends unclaimed, then claim them all.
    const L = new RuleLedger(rule); L.open('A');
    for (let i = 0; i < payments; i++) L.income('A', each);     // the same credits, 359 days later
    rows.push({ strategy: 'defer: claim nothing for 359 days, then all', humans: 1, controlledMilli: L.balanceOf('A'), chargedMilli: L.chargedTo(['A']), limboMilli: 0n, note: 'a deferral; past day 360 each customer may recall' });
  }
  { // 9. Spend first: each payment is spent before the next is claimed.
    const L = new RuleLedger(rule); L.open('A'); L.open('shop');
    for (let i = 0; i < payments; i++) {
      L.income('A', each);
      L.claim(L.send('A', 'shop', each, i * DAY_MS));
      L.checkpoint('A');
    }
    rows.push({ strategy: 'spend first (circulation)', humans: 1, controlledMilli: L.balanceOf('A'), chargedMilli: L.chargedTo(['A']), limboMilli: 0n, note: 'not an evasion: the money moved on (the shop pays on its own level)' });
  }
  return rows;
}

// ── 3. "Paid only once a share is ≥ 1 UNIT per receiving account" ──────────────

export interface PayoutRow {
  humans: number;
  /** UNIT the pot must hold before one payout of 1 UNIT each. */
  potNeededUnit: number;
  /** The same in whole signup grants. */
  grantsEquivalent: number;
  /** Share of the granted supply (humans × 1M UNIT). */
  shareOfGrantedSupply: number;
  /** Excess credit (above the line, before the 50 %) that fills it once. */
  excessNeededUnit: number;
  /** Years to the first payout at this per-human inflow. */
  yearsToFirstPayout: number;
  /** Payouts of exactly 1 UNIT per year, if paid at every crossing of the bar. */
  payoutsPerYear: number;
  /** Bytes written if each payout were its own block on every chain (vs folded into the yearly checkpoint). */
  perPayoutBlockBytes: number;
}

/**
 * `crossingShare` of humans land `excessPerCrosserUnit` above the line per
 * year (both ASSUMED); half of it reaches the pot. `blockBytes` = a binary
 * send-sized block (258 B, MEASURED in sim/chain-retention.ts).
 */
export function payoutThreshold(humans: number, crossingShare: number, excessPerCrosserUnit: number, permille = 500, blockBytes = 258): PayoutRow {
  const inflowPerHumanPerYear = crossingShare * excessPerCrosserUnit * (permille / 1000);
  return {
    humans,
    potNeededUnit: humans,
    grantsEquivalent: humans / 1_000_000,
    shareOfGrantedSupply: 1 / 1_000_000,
    excessNeededUnit: humans / (permille / 1000),
    yearsToFirstPayout: inflowPerHumanPerYear > 0 ? 1 / inflowPerHumanPerYear : Infinity,
    payoutsPerYear: inflowPerHumanPerYear,
    perPayoutBlockBytes: humans * blockBytes,
  };
}

// ── 4. Balance distributions over decades (ASSUMED commerce) ───────────────────

export interface DynArgs {
  agents: number;
  years: number;
  rule: RuleKind;
  /** Where the charge goes: destroyed, or a pot shared equally per human at each year's end. */
  sink: 'burn' | 'pot';
  /** A pot share below this (UNIT) is not paid; the pot rolls over. Lucian's draft: 1. */
  minShareUnit: number;
  /** ASSUMED: Pareto tail index of who sells how much (lower = more concentrated). */
  paretoAlpha: number;
  /** ASSUMED: share of a balance spent on other humans per year. */
  spendPerYear: number;
  /** ASSUMED: share of payments never claimed; of those, the share recalled at 360 days (the rest pooled at 10 years, D21). */
  unclaimedShare: number;
  recallShare: number;
  /** D22 option: share of the storage fee transferred to holders instead of burned. */
  feeToHolders: number;
  /** `decay` only. */
  halfLifeYears: number;
  /** Share of the charge that evades (1 = the rule reads the balance alone and everyone above uses limbo). */
  evasion: number;
  /** New humans per year as a share of the population (each minted one grant). */
  growthPerYear: number;
  /**
   * Earning and paying rates — NOT SETTLED: storage and reward rates (D22, D23,
   * D26, read mint) are deferred to the end and may change with how many copies
   * high-demand files need. Defaults are today's code values.
   */
  storeUnitPerGiBMonth: number;
  mintUnitPerGiB: number;
}

export const DYN_DEFAULTS: DynArgs = {
  agents: 20_000, years: 50, rule: 'none', sink: 'burn', minShareUnit: 1, paretoAlpha: 1.5, spendPerYear: 0.1,
  unclaimedShare: 0.01, recallShare: 0.5, feeToHolders: 0, halfLifeYears: 1, evasion: 0, growthPerYear: 0,
  storeUnitPerGiBMonth: 10, mintUnitPerGiB: 1,
};

export interface DynYear {
  year: number;
  humans: number;
  gini: number;
  top1Share: number;
  top01Share: number;
  /** Share of humans above the 2M line. */
  aboveShare: number;
  maxUnit: number;
  medianUnit: number;
  /** UNIT per human this year. */
  chargedPerHuman: number;
  ubiPerHuman: number;
  mintedPerHuman: number;
  burnedPerHuman: number;
  /** Circulating UNIT per human at the year's end (balances + pot + limbo). */
  supplyPerHuman: number;
  /** True if the pot's share met the bar and was paid this year. */
  paid: boolean;
}

export interface DynResult { years: DynYear[]; createdUnit: number; destroyedUnit: number; heldUnit: number }

const T_UNIT = Number(THRESHOLD_MILLI / UNIT_MILLI);
const GRANT_UNIT = Number(MINT_AMOUNT / UNIT_MILLI);
const GB = 1024 ** 3;
// CODE defaults (DYN_DEFAULTS): 10 UNIT per GiB per 30 days beyond 1 GiB; 1 UNIT minted per GiB served
// (storage-charge.ts, storage-price.ts). Parameters, because those rates are not settled.

function pickClass<T extends { share: number }>(mix: readonly T[], u: number): T {
  let acc = 0;
  for (const c of mix) { acc += c.share; if (u < acc) return c; }
  return mix[mix.length - 1]!;
}

export function gini(sorted: Float64Array): number {
  const n = sorted.length;
  let sum = 0, weighted = 0;
  for (let i = 0; i < n; i++) { sum += sorted[i]!; weighted += (i + 1) * sorted[i]!; }
  return sum > 0 ? (2 * weighted) / (n * sum) - (n + 1) / n : 0;
}

/**
 * Monthly steps. Each human pays its storage fee, is minted its read credit,
 * spends `spendPerYear / 12` of its balance on other humans — received in
 * proportion to a fixed Pareto "selling weight" — and the rule is applied to
 * what it received that month. Deterministic: weights are Pareto QUANTILES and
 * classes are assigned by index stride, so there is no random draw to seed.
 * Balances are floats (UNIT): a distribution study, not a ledger.
 */
export function runDynamics(partial: Partial<DynArgs>): DynResult {
  const a: DynArgs = { ...DYN_DEFAULTS, ...partial };
  const cap = Math.ceil(a.agents * Math.pow(1 + a.growthPerYear, a.years)) + 1;
  const bal = new Float64Array(cap), w = new Float64Array(cap), stored = new Float64Array(cap);
  const reads = new Float64Array(cap), offered = new Float64Array(cap), credit = new Float64Array(cap);
  let n = 0;
  const add = (count: number): void => {
    const xmin = (a.paretoAlpha - 1) / a.paretoAlpha;          // mean weight 1
    for (let j = 0; j < count; j++, n++) {
      bal[n] = GRANT_UNIT;
      w[n] = xmin * Math.pow(1 - (j + 0.5) / count, -1 / a.paretoAlpha);
      const s = pickClass(SUPPLY_MIX, ((n * 7919) % 10_007) / 10_007);
      stored[n] = s.storedBytes / GB; reads[n] = s.creditedPerPeriod / GB;
      offered[n] = pickClass(HOLDER_MIX, ((n * 104_729) % 10_009) / 10_009).offeredGiB;
    }
  };
  add(a.agents);

  let created = n * GRANT_UNIT, destroyed = 0, pot = 0;
  const recallRing: Float64Array[] = Array.from({ length: 12 }, () => new Float64Array(cap));
  const poolRing = new Float64Array(120);
  let limbo = 0;
  const out: DynYear[] = [];
  const monthlyDecayLost = 1 - Math.pow(2, -1 / (12 * a.halfLifeYears));

  for (let m = 0; m < a.years * 12; m++) {
    let charged = 0, minted = 0, burned = 0, toHolders = 0, spendTotal = 0, wTotal = 0, offeredTotal = 0, readTotal = 0;
    const ring = recallRing[m % 12]!;
    // The cohort of unclaimed sends written 12 months ago: part recalled (uncharged — H-28d), the rest waits for year 10.
    let ringSum = 0;
    for (let i = 0; i < n; i++) { const back = ring[i]! * a.recallShare; ringSum += ring[i]!; bal[i]! += back; limbo -= back; ring[i] = 0; }
    // Pooled 10 years after the send (D21): 108 months after its recall date.
    const toPoolNow = poolRing[m % 120]!;
    pot += toPoolNow; limbo -= toPoolNow;
    poolRing[m % 120] = 0;
    poolRing[(m + 108) % 120]! += ringSum * (1 - a.recallShare);

    for (let i = 0; i < n; i++) {
      const fee = Math.min(bal[i]!, a.storeUnitPerGiBMonth * Math.max(0, stored[i]! - 1));
      bal[i]! -= fee; toHolders += fee * a.feeToHolders; burned += fee * (1 - a.feeToHolders);
      readTotal += reads[i]! * a.mintUnitPerGiB;
      const spend = bal[i]! * (a.spendPerYear / 12);
      bal[i]! -= spend; spendTotal += spend;
      ring[i] = spend * a.unclaimedShare; limbo += ring[i]!;
      wTotal += w[i]!; offeredTotal += offered[i]!;
    }
    minted += readTotal;
    const claimed = spendTotal * (1 - a.unclaimedShare);
    const providerPool = toHolders + readTotal;
    for (let i = 0; i < n; i++) {
      credit[i] = claimed * (w[i]! / wTotal) + (offeredTotal > 0 ? providerPool * (offered[i]! / offeredTotal) : 0);
    }
    if (offeredTotal === 0) { burned += toHolders; minted -= readTotal; }
    for (let i = 0; i < n; i++) {
      let take = 0;
      const before = bal[i]!, after = before + credit[i]!;
      if (a.rule === 'land') take = 0.5 * (Math.max(0, after - T_UNIT) - Math.max(0, before - T_UNIT));
      else if (a.rule === 'level') take = 0.5 * Math.max(0, after - T_UNIT);
      else if (a.rule === 'cross') take = before <= T_UNIT && after > T_UNIT ? 0.5 * (after - T_UNIT) : 0;
      else if (a.rule === 'decay') take = Math.max(0, after - T_UNIT) * monthlyDecayLost;
      take *= 1 - a.evasion;
      bal[i] = after - take; charged += take;
    }
    if (a.sink === 'burn') burned += charged; else pot += charged;
    created += minted; destroyed += burned;

    const y = Math.floor(m / 12);
    let row = out[y];
    if (!row) {
      row = { year: y + 1, humans: n, gini: 0, top1Share: 0, top01Share: 0, aboveShare: 0, maxUnit: 0, medianUnit: 0, chargedPerHuman: 0, ubiPerHuman: 0, mintedPerHuman: 0, burnedPerHuman: 0, supplyPerHuman: 0, paid: false };
      out.push(row);
    }
    row.chargedPerHuman += charged / n; row.mintedPerHuman += minted / n; row.burnedPerHuman += burned / n;

    if (m % 12 === 11) {
      const share = pot / n;
      if (share >= a.minShareUnit && pot > 0) {
        for (let i = 0; i < n; i++) bal[i]! += share;     // "that includes the donating account"
        row.ubiPerHuman = share; row.paid = true; pot = 0;
      }
      const sorted = bal.slice(0, n).sort();
      let total = 0, above = 0;
      for (let i = 0; i < n; i++) { total += sorted[i]!; if (sorted[i]! > T_UNIT) above++; }
      const topSum = (share: number): number => { let s = 0; for (let i = n - Math.max(1, Math.round(n * share)); i < n; i++) s += sorted[i]!; return s; };
      row.humans = n; row.gini = gini(sorted); row.top1Share = topSum(0.01) / total; row.top01Share = topSum(0.001) / total;
      row.aboveShare = above / n; row.maxUnit = sorted[n - 1]!; row.medianUnit = sorted[Math.floor(n / 2)]!;
      row.supplyPerHuman = (total + pot + limbo) / n;
      const joiners = Math.floor(n * a.growthPerYear);
      if (joiners > 0) { add(joiners); created += joiners * GRANT_UNIT; }
    }
  }
  let held = pot + limbo;
  for (let i = 0; i < n; i++) held += bal[i]!;
  return { years: out, createdUnit: created, destroyedUnit: destroyed, heldUnit: held };
}

/**
 * What a provider keeps of a yearly income under `land` (UNIT, floats): the
 * first credits fill the room under the line, half of the rest is kept.
 */
export function providerKeeps(startUnit: number, incomePerYearUnit: number, years: number): { keptUnit: number; chargedUnit: number; effectiveRate: number } {
  const total = incomePerYearUnit * years;
  const above = Math.max(0, startUnit + total - T_UNIT) - Math.max(0, startUnit - T_UNIT);
  const charged = 0.5 * above;
  return { keptUnit: total - charged, chargedUnit: charged, effectiveRate: total > 0 ? charged / total : 0 };
}
