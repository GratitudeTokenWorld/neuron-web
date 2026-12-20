/**
 * The storage burn: what storing bytes costs, who pays it, and when.
 *
 * Research stream A, 2026-09-26 — Lucian's questions Q1 (the burn is not
 * checked at consensus), Q2 (uploaders who never serve may never pay) and Q7
 * (negative settlements floor at zero). The report that reads these numbers is
 * `research/A-report.md` in the session scratchpad; this module is the part a
 * doubter can re-run.
 *
 * ## Hypotheses, and what would disprove them
 *
 * - **H-A1 (Q2).** Under the rules that SHIPPED UNTIL D2 (2026-12-20: the burn
 *   lived in a provider's settle block) the burn is collected almost never:
 *   only from a registered provider, only in a period it settles, only up to
 *   what it minted, and only once however many periods it skipped.
 *   *Disproved by:* any account collecting more than `min(1, served/burn)` of
 *   its intended burn while settling every period, or a non-provider paying
 *   anything at all. (Measured: it is a step BELOW that — `1/k`, where k is the
 *   fewest periods whose credit strictly exceeds one burn.) `simulateToday` drives the shipping `settlementOutcome`
 *   and `settlementDue` to find out (the
 *   burn half of that rule is restated here, `preD2SettleBurnMilli`, since the
 *   settle only mints now).
 *
 * - **H-A2 (Q2).** At today's signup grant the burn is not economically
 *   binding for any plausible personal storage. *Disproved by:* the grant
 *   covering fewer than ~10 years of 100 GB. `grantCoverage`.
 *
 * - **H-A3 (Q1).** No placement of the stored figure is checkable at consensus
 *   UNLESS custody is conditioned on it: a declaration nobody's behaviour
 *   depends on is a declaration nobody has a reason to make honestly. A
 *   Merkle-SUM commitment makes the declared total binding on holders: no set
 *   of valid inclusion proofs can sum to more than the committed total.
 *   *Disproved by:* a forged tree whose proofs verify while their leaves sum
 *   past the total. `MerkleSumTree` + tests try exactly that.
 *
 * - **H-A4 (Q7).** A continuous, lazily-materialised charge, capped at the
 *   balance and paired with custody withdrawal above the free prefix, charges
 *   the same as a per-period charge while writing ZERO blocks for the passage
 *   of time, and never produces a state that grows with time alone.
 *   *Disproved by:* the lazy charge disagreeing with `settlementOutcome`'s
 *   per-period burn by more than rounding, or any story where a balance or a
 *   record grows with offline time. `accruedChargeMilli`, `runStory`.
 *
 * - **H-A5 (D2 as built).** The shipping consensus rule (`chainStepError` →
 *   `storageChargeAt`) collects the full burn from every account above the free
 *   tier — provider or not, however rarely it writes blocks — to within one
 *   milli-UNIT per block, and never more than its balance. *Disproved by:* any
 *   account in `simulateBuilt` paying less than the continuous accrual while
 *   its balance covers it, or a chain the rule refuses. `simulateBuilt`.
 *
 * - **H-A6 (supply).** Created (grants + read mints) and destroyed (storage
 *   charge) are both visible per period, and the burn is a sink that never
 *   exceeds what accounts hold. *Disproved by:* destroyed > created + supply.
 *   `supplyFlow`; the population is ASSUMED (below), so the RATIO is a
 *   projection, never a measurement.
 *
 * ## Inputs
 *
 * | input | value | kind |
 * |---|---|---|
 * | mint rate | 1,000 milli/GB served | MEASURED — `MINT_MILLI_PER_GB_SERVED` |
 * | store:serve ratio | 10 | MEASURED — `STORE_SERVE_RATIO` |
 * | free tier | 1 GiB | MEASURED — `FREE_TIER_BYTES` |
 * | settle threshold | 64 MiB | MEASURED — `MIN_SETTLE_BYTES` |
 * | settlement period | 30 × 24 h | MEASURED — `settlementPeriodMs(STORAGE_EPOCH_MS)` |
 * | signup grant (app) | 1,000,000,000 milli = 1M UNIT | MEASURED — ledger/engine/types.ts `MINT = VERIFICATION_MINT_AMOUNT` |
 * | signup grant (engine const) | 1,000,000,000 milli = 1M UNIT | MEASURED — block.ts `MINT_AMOUNT` (aligned 2026-12-19, D5; was 1,000 UNIT) |
 * | per-user stored / served | scenario values | ASSUMED — illustrative, sensitivity shown |
 * | file counts per account | 10 … 100,000 | ASSUMED — nothing measures this yet |
 * | storage charge | 10,000 milli/GiB/period over the free tier | MEASURED — `STORAGE_CHARGE_MILLI_PER_GB_PERIOD` |
 * | stored-bytes mix, reads per human (`SUPPLY_MIX`) | see the table | ASSUMED — no testnet population yet |
 *
 * ## Findings (pinned in storage-burn.test.ts)
 *
 * 1. (Pre-D2 rule.) A non-provider pays **0%** of its intended burn, for ever. An honest
 *    provider pays `1/k` (k = periods for credit to exceed one burn); one that settles every K periods pays
 *    `1/K`; one that writes `storedBytes: 0` pays 0%.
 * 2. The app grant (1M UNIT) covers ~1,010 periods (84 years) of 100 GB. The
 *    burn does not bind below ~1 TB. (Until 2026-12-19 the engine constant
 *    `MINT_AMOUNT` was 1,000× smaller; D5 aligned it, and `STAKE_CAP` with it.)
 * 3. Every Q1 option except a Merkle-sum commitment either needs a fetch at
 *    validation or grows with file count (~77 B/file inline, measured), and NONE binds
 *    the declaration unless custody depends on it.
 * 4. The lazy charge equals the per-period burn to the milli, and writes no
 *    block for time passing; a per-period charge block costs every account over
 *    the free tier 12 blocks a year whether or not it does anything.
 * 5. (D2 as built.) Alice, Carol, Evan and the declare-0 provider all pay
 *    100% of the continuous accrual (± ceil dust ≤ 1 milli per block), on the
 *    shipping consensus rule.
 */

import {
  settlementOutcome, settlementDue, settlementPeriodMs,
  FREE_TIER_BYTES, GB_BYTES, MINT_MILLI_PER_GB_SERVED,
} from '../content/storage-settlement.js';
import { STORAGE_TIMING_PROFILES } from '../content/provider-ledger.js';
import { MINT_AMOUNT, type BlockContent } from '../core/block.js';
import { hashHex, utf8ToBytes, canonicalJson } from '../core/hash.js';
import { verifyManifest, type Manifest } from '../content/chunking.js';
import { accruedStorageCharge, storageChargeAt, coveredUntil, STORAGE_CHARGE_MILLI_PER_GB_PERIOD } from '../content/storage-charge.js';
import { chainStepError } from '../core/chain-step.js';
import { MerkleSumTree, verifySumProof, type FileLeaf, type SumProofStep } from '../content/publish-commitment.js';

export { MerkleSumTree, verifySumProof, type FileLeaf };
export type ProofStep = SumProofStep;

export const GB = GB_BYTES;
/** Production settlement period: 30 × the 24 h storage epoch. */
export const PERIOD_MS = settlementPeriodMs(STORAGE_TIMING_PROFILES.normal!.epochMs);

/**
 * The signup grant the ledger ENFORCES: ledger/engine/types.ts
 * `MINT = BigInt(VERIFICATION_MINT_AMOUNT)` = `1_000_000 * UNIT_FACTOR` milli.
 * Restated (src/core is outside the engine typecheck); the test pins it
 * against the engine constant so a change to either is noticed.
 */
export const APP_GRANT_MILLI = 1_000_000n * 1_000n;
/** The engine's own constant — equal to the above since D5. */
export const ENGINE_MINT_AMOUNT_MILLI = MINT_AMOUNT;

// ── Q2: the shipping rules, driven over many periods ────────────────────────

/**
 * Burn the design intends for one period of `storedBytes`: one period of the
 * shipping charge (`accruedStorageCharge`), 10 UNIT per GiB over the free tier.
 */
export function intendedBurnPerPeriodMilli(storedBytes: number): number {
  return Number(accruedStorageCharge({ storedBytes, fromTs: 0, toTs: PERIOD_MS, periodMs: PERIOD_MS }));
}

/**
 * The settle block's burn as it shipped until D2 (restated: the settle only
 * mints now) — `ceil(chargeable × 10,000 / GiB)` once per SETTLEMENT, whatever
 * time had passed.
 */
export function preD2SettleBurnMilli(storedBytes: number): number {
  const chargeable = Math.max(0, storedBytes - FREE_TIER_BYTES);
  return Math.ceil((chargeable * STORAGE_CHARGE_MILLI_PER_GB_PERIOD) / GB_BYTES);
}

export interface TodayAccount {
  /** Logical bytes the account has published. */
  storedBytes: number;
  /** Reader-credited bytes it serves per period (after taper; ≥3 readers assumed). */
  creditedPerPeriod: number;
  /** Registered as a storage provider? Only providers ever settle. */
  provider: boolean;
  /** What it writes into `storedBytes` on the settle block. Default: the truth. */
  declaredStoredBytes?: number;
  /** A modified client may settle only every K periods. Default 1. */
  settleEvery?: number;
}

export interface TodayResult {
  intendedBurnMilli: number;
  collectedBurnMilli: number;
  mintedMilli: number;
  settlements: number;
  refusals: number;
  /** collected / intended; 1 when nothing was intended. */
  collectedFraction: number;
}

/**
 * Replays the PRE-D2 `settleIfDue` → `createStorageSettle` period by period.
 *
 * Receipts are cumulative and baselines move only on a settlement, so credit
 * that was not settled simply carries forward (read-receipts.ts). A net ≤ 0
 * settlement was REFUSED — no block, no burn, baselines unmoved. Nothing else
 * ever burned. Kept as the baseline D2 is measured against.
 */
export function simulatePreD2(a: TodayAccount, periods: number): TodayResult {
  const base = 1_000;                                  // any period index; slot arithmetic only
  const every = Math.max(1, a.settleEvery ?? 1);
  const declared = a.declaredStoredBytes ?? a.storedBytes;
  let pending = 0;
  let last = -1;
  let intended = 0, collected = 0, minted = 0, settlements = 0, refusals = 0;

  for (let p = 0; p < periods; p++) {
    pending += a.creditedPerPeriod;
    intended += intendedBurnPerPeriodMilli(a.storedBytes);
    if (!a.provider) continue;                          // non-providers never settle
    if ((p + 1) % every !== 0) continue;
    const idx = base + p;
    const due = settlementDue({
      accountId: 'acct', now: idx * PERIOD_MS + PERIOD_MS - 1, periodMs: PERIOD_MS,
      lastSettledPeriod: last, pendingBytes: pending,
    });
    if (!due.due) continue;
    const mint = settlementOutcome({ claim: { creditedBytes: pending, distinctReaders: 3, periodIndex: idx } }).minted;
    const burn = preD2SettleBurnMilli(declared);
    if (mint - burn <= 0) { refusals++; continue; }     // refused: nothing written
    minted += mint;
    collected += burn;
    settlements++;
    pending = 0;
    last = idx;
  }
  return {
    intendedBurnMilli: intended, collectedBurnMilli: collected, mintedMilli: minted,
    settlements, refusals, collectedFraction: intended === 0 ? 1 : collected / intended,
  };
}

/** How many periods of `storedBytes` the grant pays for, at the shipping rate. */
export function grantCoverage(grantMilli: bigint, storedBytes: number): { periods: number; years: number } {
  const perPeriod = intendedBurnPerPeriodMilli(storedBytes);
  if (perPeriod === 0) return { periods: Infinity, years: Infinity };
  const periods = Number(grantMilli) / perPeriod;
  return { periods, years: (periods * PERIOD_MS) / (365 * 24 * 3600_000) };
}

// ── Q1: where the stored figure could live, and what it costs ────────────────

/** A 64-hex CID, deterministic from `i` so sizes are reproducible. */
export function syntheticCid(i: number): string {
  return hashHex(utf8ToBytes(`cid-${i}`));
}

/**
 * Option (b): the whole publish record inline. Same shape
 * `publishRecordRoot` hashes, so this is the size of the thing the root
 * already commits to.
 */
export function inlineRecordBytes(fileCount: number, meanSize = 3 * 1024 * 1024): number {
  const files: Array<[string, number]> = [];
  for (let i = 0; i < fileCount; i++) files.push([syntheticCid(i), meanSize + (i % 997)]);
  return utf8ToBytes(canonicalJson({ v: 1, files, totalBytes: fileCount * meanSize })).length;
}

// ── The Merkle-SUM commitment (option c′) ────────────────────────────────────

/** Bytes of one inclusion proof on the wire: 32 B hash + 8 B sum + 1 B side per level. */
export function proofWireBytes(fileCount: number): number {
  return Math.ceil(Math.log2(Math.max(2, fileCount))) * 41;
}

/**
 * The holder's size check: the leaf must name the manifest the holder is
 * being asked to keep, at the size that manifest's CID commits to. This is what
 * stops an owner committing a 40 GB file as 1 byte.
 */
export function admitLeaf(leaf: FileLeaf, manifest: Manifest): boolean {
  return verifyManifest(manifest) && manifest.cid === leaf.cid && manifest.size === leaf.sizeBytes;
}

/** Is a leaf at `offset` inside the owner's free prefix? */
export function inFreePrefix(offset: number, sizeBytes: number, freeBytes = FREE_TIER_BYTES): boolean {
  return offset + sizeBytes <= freeBytes;
}

// ── Q7 / the recommendation: continuous charge, capped, custody-coupled ─────

/**
 * Milli-UNIT accrued for holding `storedBytes` from `fromTs` to `toTs`.
 *
 * The per-period burn spread over time: 10 UNIT per GiB beyond the free tier
 * per 30 days, rounded UP (dust must never resolve in the payer's favour, the
 * same rule `settlementOutcome` applies). BigInt because
 * bytes × rate × milliseconds overflows 2^53 at a few terabytes.
 */
export function accruedChargeMilli(args: {
  storedBytes: number; freeBytes?: number; fromTs: number; toTs: number; periodMs?: number;
}): bigint {
  // The shipping function (D2), at the production period unless told otherwise.
  return accruedStorageCharge({ ...args, periodMs: args.periodMs ?? PERIOD_MS });
}

export interface ChainState {
  balance: bigint;
  /** Timestamp of the latest block — the account is charged through here. */
  ts: number;
  /** Committed stored bytes (latest storage-commit). */
  storedBytes: number;
  freeBytes?: number;
}

/**
 * The `storageCharge` a block at `ts` must carry: accrual since the previous
 * block, CAPPED at the balance. The uncapped remainder is not debt — it is
 * service the network stops giving (see `coverageEnd`).
 */
export function blockCharge(prev: ChainState, ts: number): { charge: bigint; lapsed: boolean } {
  const accrued = accruedChargeMilli({
    storedBytes: prev.storedBytes, freeBytes: prev.freeBytes, fromTs: prev.ts, toTs: ts,
  });
  // The shipping consensus rule, when the free tier is the network's.
  const charge = prev.freeBytes === undefined
    ? storageChargeAt({ type: 'update', timestamp: prev.ts, balance: prev.balance, storedBytes: prev.storedBytes }, ts)
    : (accrued < prev.balance ? accrued : prev.balance);
  return { charge, lapsed: charge < accrued };
}

/**
 * When the owner's balance, as last written, stops paying for the bytes above
 * its free prefix. Computed by any holder from the owner's head alone.
 *
 * Invariant worth knowing: a block that only CHARGES leaves this unchanged
 * (it moves `ts` forward and `balance` down by exactly the accrual), so
 * back-dating a charge-only block buys no coverage.
 */
export function coverageEnd(s: ChainState): number {
  // The shipping function (exact integer arithmetic); null = never charged.
  return coveredUntil({ balance: s.balance, ts: s.ts, storedBytes: s.storedBytes, freeBytes: s.freeBytes }) ?? Infinity;
}

/** Bytes the network keeps at full replica target for this owner right now. */
export function coveredBytes(s: ChainState, now: number): number {
  const free = s.freeBytes ?? FREE_TIER_BYTES;
  return now < coverageEnd(s) ? s.storedBytes : Math.min(s.storedBytes, free);
}

/** Spendable now = written balance minus unmaterialised accrual, floored at 0. */
export function effectiveBalance(s: ChainState, now: number): bigint {
  return s.balance - blockCharge(s, now).charge;
}

// ── User stories under the five Q7 options ───────────────────────────────────

export type Q7Option = 'i-pre-d2' | 'ii-debt' | 'iii-cap-drop' | 'iv-cap-withdraw' | 'v-lazy';

export interface StoryUser {
  grantMilli: bigint;
  storedBytes: number;
  /** Credited bytes served per period (a provider's settle mints it). */
  servedPerPeriod: number;
  /** Months the user is offline (writes no blocks). */
  offline?: (month: number) => boolean;
}

export interface StoryRow {
  month: number;
  balanceMilli: bigint;
  coveredBytes: number;
  canSend: boolean;
  /** Blocks the network had to carry that month because time passed. */
  timeDrivenBlocks: number;
}

/**
 * Month-by-month outcome for one user under one option. Mint is the shipping
 * floor(credited × rate / GB); burn is the shipping per-period figure (or its
 * continuous equivalent for option v).
 */
export function runStory(u: StoryUser, option: Q7Option, months: number): StoryRow[] {
  const rows: StoryRow[] = [];
  const mint = BigInt(Math.floor((u.servedPerPeriod * MINT_MILLI_PER_GB_SERVED) / GB_BYTES));
  const burn = BigInt(intendedBurnPerPeriodMilli(u.storedBytes));
  const free = Math.min(u.storedBytes, FREE_TIER_BYTES);
  let bal = u.grantMilli;
  let pendingMint = 0n;
  // option v: the chain state as last written
  let chain: ChainState = { balance: u.grantMilli, ts: 0, storedBytes: u.storedBytes };

  for (let m = 1; m <= months; m++) {
    const online = !(u.offline?.(m) ?? false);
    const now = m * PERIOD_MS;
    let timeDriven = 0;
    let covered = u.storedBytes;
    switch (option) {
      case 'i-pre-d2': {
        // Only a provider's positive settlement moves anything. Offline: nothing.
        if (online) pendingMint += mint;
        if (online && mint > 0n && pendingMint > burn) { bal += pendingMint - burn; pendingMint = 0n; }
        break;
      }
      case 'ii-debt': {
        // A per-period charge someone must write, balance may go negative.
        bal += (online ? mint : 0n) - burn;
        timeDriven = burn > 0n ? 1 : 0;
        break;
      }
      case 'iii-cap-drop': {
        bal += online ? mint : 0n;
        bal = bal > burn ? bal - burn : 0n;
        timeDriven = burn > 0n ? 1 : 0;
        break;
      }
      case 'iv-cap-withdraw': {
        bal += online ? mint : 0n;
        if (bal >= burn) bal -= burn;
        else { bal = 0n; covered = free; }
        timeDriven = burn > 0n ? 1 : 0;
        break;
      }
      case 'v-lazy': {
        // Blocks exist only when the user acts: a monthly settle while online
        // if it serves, nothing at all while offline. Time writes nothing.
        if (online && mint > 0n) {
          const { charge } = blockCharge(chain, now);
          chain = { ...chain, balance: chain.balance - charge + mint, ts: now };
        }
        bal = effectiveBalance(chain, now);
        covered = coveredBytes(chain, now);
        break;
      }
    }
    rows.push({ month: m, balanceMilli: bal, coveredBytes: covered, canSend: bal > 0n, timeDrivenBlocks: timeDriven });
  }
  return rows;
}

// ── Identity: the free tier per human, not per key ───────────────────────────

/**
 * Free storage a human can reach with `children` sub-account keys.
 * `perKey` is what happens if the free tier is granted per chain; `allocated`
 * is the recommendation: the root's delegations split ONE free tier.
 */
export function freeTierReach(children: number, rule: 'perKey' | 'allocated'): number {
  return rule === 'perKey' ? (children + 1) * FREE_TIER_BYTES : FREE_TIER_BYTES;
}

/** Blocks per year the network carries for time alone, per account over the free tier. */
export function timeDrivenBlocksPerYear(rule: 'per-period-charge' | 'lazy'): number {
  return rule === 'lazy' ? 0 : Math.round((365 * 24 * 3600_000) / PERIOD_MS);
}

// ── H-A5: D2 as built — the shipping consensus rule, block by block ─────────

export interface BuiltAccount {
  grantMilli: bigint;
  storedBytes: number;
  /** Own blocks written per period while online (sends, receives, settles…); ≥ 0. */
  blocksPerPeriod: number;
  /** Credited bytes served per period, minted into its settle blocks (0 = not a provider). */
  servedPerPeriod?: number;
  /** Periods (1-based) the account is offline and writes nothing. */
  offline?: (period: number) => boolean;
}

export interface BuiltResult {
  /** Milli-UNIT the chain's `storageCharge` fields burned. */
  burnedMilli: bigint;
  /** Continuous accrual over the same span from the first block to the last, uncapped. */
  continuousMilli: bigint;
  mintedMilli: bigint;
  blocks: number;
  /** First consensus refusal, if any — a built chain must have none. */
  refusal?: string;
  finalBalance: bigint;
}

/**
 * Write the account's chain with the SHIPPING rule: each block carries
 * `storageChargeAt(parent, ts)` and is checked by `chainStepError` (what every
 * holder and light claim runs). Blocks are `update`s, or `storage-settle`
 * balance moves when it serves (the provider rules are not the subject here).
 */
export function simulateBuilt(a: BuiltAccount, periods: number): BuiltResult {
  let parent: BlockContent = {
    accountId: 'acct', index: 0, type: 'open', previousHash: '0', shard: 0, timestamp: 0, balance: a.grantMilli,
  };
  // The account's storage is declared at t = 0 by a commit (charging nothing yet).
  const commit: BlockContent = {
    ...parent, index: 1, type: 'storage-commit', previousHash: 'h0', storedBytes: a.storedBytes,
    storage: { publishRoot: '0'.repeat(64), fileCount: a.storedBytes > 0 ? 1 : 0 },
  };
  let refusal = chainStepError(commit, parent);
  parent = commit;
  let burned = 0n, minted = 0n, blocks = 1;
  const mintPerBlock = (a.servedPerPeriod ?? 0) > 0 && a.blocksPerPeriod > 0
    ? BigInt(settlementOutcome({ claim: { creditedBytes: a.servedPerPeriod!, distinctReaders: 3, periodIndex: 0 } }).minted)
      / BigInt(a.blocksPerPeriod)
    : 0n;
  for (let p = 1; p <= periods && !refusal; p++) {
    if (a.offline?.(p) || a.blocksPerPeriod <= 0) continue;
    for (let k = 1; k <= a.blocksPerPeriod && !refusal; k++) {
      const ts = Math.floor((p - 1) * PERIOD_MS + (k * PERIOD_MS) / a.blocksPerPeriod);
      const charge = storageChargeAt(parent, ts);
      const block: BlockContent = {
        accountId: 'acct', index: parent.index + 1, type: 'update', previousHash: `h${parent.index}`, shard: 0,
        timestamp: ts, balance: parent.balance - charge + mintPerBlock, storedBytes: a.storedBytes,
        ...(charge > 0n ? { storageCharge: charge } : {}),
      };
      // An update keeps its base; a mint rides a settle, which adds its amount.
      if (mintPerBlock > 0n) { block.type = 'storage-settle'; block.amount = mintPerBlock; }
      refusal = chainStepError(block, parent);
      burned += charge;
      minted += mintPerBlock;
      parent = block;
      blocks++;
    }
  }
  return {
    burnedMilli: burned, mintedMilli: minted, blocks, refusal, finalBalance: parent.balance,
    continuousMilli: accruedChargeMilli({ storedBytes: a.storedBytes, fromTs: 0, toTs: parent.timestamp }),
  };
}

// ── H-A6: supply — created vs destroyed ──────────────────────────────────────

/**
 * ASSUMED population (no testnet population exists to measure): what share of
 * humans stores how much, and how much reading each credits to providers per
 * period. Every output of `supplyFlow` inherits these labels — a projection.
 */
export const SUPPLY_MIX: ReadonlyArray<{ share: number; storedBytes: number; creditedPerPeriod: number }> = [
  { share: 0.60, storedBytes: 0.5 * GB_BYTES, creditedPerPeriod: 5 * GB_BYTES },
  { share: 0.25, storedBytes: 5 * GB_BYTES, creditedPerPeriod: 10 * GB_BYTES },
  { share: 0.10, storedBytes: 50 * GB_BYTES, creditedPerPeriod: 20 * GB_BYTES },
  { share: 0.04, storedBytes: 200 * GB_BYTES, creditedPerPeriod: 50 * GB_BYTES },
  { share: 0.01, storedBytes: 2048 * GB_BYTES, creditedPerPeriod: 100 * GB_BYTES },
];

export interface SupplyRow {
  period: number;
  /** Grants to humans who joined this period (milli-UNIT). */
  grantsMilli: bigint;
  /** Read mints: every credited byte read this period (milli-UNIT). */
  mintedMilli: bigint;
  /** Storage charges realised this period (milli-UNIT). */
  burnedMilli: bigint;
  /** Circulating supply at the end of the period. */
  supplyMilli: bigint;
}

/**
 * Created vs destroyed per period for `humans` humans who all join at period 1
 * and `joinPerPeriod` more each period after, under `SUPPLY_MIX`. Each class
 * is ONE representative chain driven through the shipping charge rule (one own
 * block per period — the charge is the same however many: lazy accrual),
 * scaled by its head-count. Mints go to the providers, who store like anyone.
 */
export function supplyFlow(args: { humans: number; joinPerPeriod: number; periods: number }): SupplyRow[] {
  const rows: SupplyRow[] = [];
  let supply = 0n;
  // cohorts[c] = chains per class for the cohort that joined at period c+1
  const cohorts: Array<{ joined: number; count: number; heads: Array<{ balance: bigint; ts: number }> }> = [];
  for (let p = 1; p <= args.periods; p++) {
    const joining = p === 1 ? args.humans : args.joinPerPeriod;
    if (joining > 0) {
      cohorts.push({ joined: p, count: joining, heads: SUPPLY_MIX.map(() => ({ balance: MINT_AMOUNT, ts: (p - 1) * PERIOD_MS })) });
    }
    const grants = MINT_AMOUNT * BigInt(joining);
    let minted = 0n, burned = 0n;
    for (const c of cohorts) {
      SUPPLY_MIX.forEach((cls, i) => {
        const n = BigInt(Math.round(c.count * cls.share));
        if (n === 0n) return;
        const head = c.heads[i]!;
        const ts = p * PERIOD_MS;
        const charge = storageChargeAt({ type: 'update', timestamp: head.ts, balance: head.balance, storedBytes: cls.storedBytes }, ts);
        // Read mints land on providers; modelled as returning to the same population.
        const mint = BigInt(settlementOutcome({ claim: { creditedBytes: cls.creditedPerPeriod, distinctReaders: 3, periodIndex: p } }).minted);
        c.heads[i] = { balance: head.balance - charge + mint, ts };
        burned += charge * n;
        minted += mint * n;
      });
    }
    supply += grants + minted - burned;
    rows.push({ period: p, grantsMilli: grants, mintedMilli: minted, burnedMilli: burned, supplyMilli: supply });
  }
  return rows;
}
