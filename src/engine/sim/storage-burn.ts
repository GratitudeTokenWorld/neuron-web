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
 * - **H-A1 (Q2).** Under the SHIPPING rules the burn is collected almost never:
 *   only from a registered provider, only in a period it settles, only up to
 *   what it minted, and only once however many periods it skipped.
 *   *Disproved by:* any account collecting more than `min(1, served/burn)` of
 *   its intended burn while settling every period, or a non-provider paying
 *   anything at all. (Measured: it is a step BELOW that — `1/k`, where k is the
 *   fewest periods whose credit strictly exceeds one burn.) `simulateToday` drives the shipping `settlementOutcome`
 *   and `settlementDue` to find out.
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
 * | signup grant (engine const) | 1,000,000 milli = 1,000 UNIT | MEASURED — block.ts `MINT_AMOUNT` (disagrees, see below) |
 * | per-user stored / served | scenario values | ASSUMED — illustrative, sensitivity shown |
 * | file counts per account | 10 … 100,000 | ASSUMED — nothing measures this yet |
 *
 * ## Findings (pinned in storage-burn.test.ts)
 *
 * 1. A non-provider pays **0%** of its intended burn, for ever. An honest
 *    provider pays `1/k` (k = periods for credit to exceed one burn); one that settles every K periods pays
 *    `1/K`; one that writes `storedBytes: 0` pays 0%.
 * 2. The app grant (1M UNIT) covers ~1,010 periods (84 years) of 100 GB. The
 *    burn does not bind below ~1 TB. The engine constant `MINT_AMOUNT` is 1,000×
 *    smaller than the grant the ledger actually enforces (a unit discrepancy;
 *    `STAKE_CAP` is derived from the smaller one).
 * 3. Every Q1 option except a Merkle-sum commitment either needs a fetch at
 *    validation or grows with file count (~77 B/file inline, measured), and NONE binds
 *    the declaration unless custody depends on it.
 * 4. The lazy charge equals the per-period burn to the milli, and writes no
 *    block for time passing; a per-period charge block costs every account over
 *    the free tier 12 blocks a year whether or not it does anything.
 */

import {
  settlementOutcome, settlementDue, settlementPeriodMs,
  FREE_TIER_BYTES, GB_BYTES, MINT_MILLI_PER_GB_SERVED, STORE_SERVE_RATIO,
} from '../content/storage-settlement.js';
import { STORAGE_TIMING_PROFILES } from '../content/provider-ledger.js';
import { MINT_AMOUNT } from '../core/block.js';
import { hashHex, utf8ToBytes, canonicalJson } from '../core/hash.js';
import { verifyManifest, type Manifest } from '../content/chunking.js';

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
/** The engine's own constant — 1,000 UNIT in milli. Disagrees with the above. */
export const ENGINE_MINT_AMOUNT_MILLI = MINT_AMOUNT;

// ── Q2: the shipping rules, driven over many periods ────────────────────────

/** Burn the design intends for one period of `storedBytes` (shipping function). */
export function intendedBurnPerPeriodMilli(storedBytes: number): number {
  return settlementOutcome({
    claim: { creditedBytes: 0, distinctReaders: 0, storedBytes, periodIndex: 0 },
  }).burned;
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
 * Replays `storage-manager.settleIfDue` → `createStorageSettle` period by period.
 *
 * Receipts are cumulative and baselines move only on a settlement, so credit
 * that was not settled simply carries forward (read-receipts.ts). A net ≤ 0
 * settlement is REFUSED — no block, no burn, baselines unmoved
 * (engine-ledger.ts `createStorageSettle`). Nothing else ever burns.
 */
export function simulateToday(a: TodayAccount, periods: number): TodayResult {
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
    const out = settlementOutcome({
      claim: { creditedBytes: pending, distinctReaders: 3, storedBytes: declared, periodIndex: idx },
    });
    if (out.net <= 0) { refusals++; continue; }         // refused: nothing written
    minted += out.minted;
    collected += out.burned;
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

export interface SumNode { hash: string; sum: number }
export interface ProofStep { hash: string; sum: number; side: 'L' | 'R' }
export interface FileLeaf { cid: string; sizeBytes: number }

function leafHash(l: FileLeaf): string {
  return hashHex(utf8ToBytes(`leaf|${l.cid}|${l.sizeBytes}`));
}
/** A parent commits to BOTH child sums, so a sibling's sum cannot be restated. */
function parent(l: SumNode, r: SumNode): SumNode {
  return { hash: hashHex(utf8ToBytes(`node|${l.hash}|${l.sum}|${r.hash}|${r.sum}`)), sum: l.sum + r.sum };
}
const EMPTY: SumNode = { hash: hashHex(utf8ToBytes('empty')), sum: 0 };

/**
 * The publish record as a Merkle-SUM tree, leaves in the OWNER's priority order.
 *
 * Order is meaningful: the cumulative offset of a leaf (sum of everything left
 * of it, provable from its inclusion path) decides whether it sits inside the
 * free tier. So the owner chooses what "my free gigabyte" is, and a holder can
 * check it from one proof without seeing the rest of the record.
 */
export class MerkleSumTree {
  readonly levels: SumNode[][];
  constructor(readonly leaves: readonly FileLeaf[]) {
    let level: SumNode[] = leaves.map(l => ({ hash: leafHash(l), sum: l.sizeBytes }));
    if (level.length === 0) level = [EMPTY];
    this.levels = [level];
    while (level.length > 1) {
      const next: SumNode[] = [];
      for (let i = 0; i < level.length; i += 2) next.push(parent(level[i]!, level[i + 1] ?? EMPTY));
      this.levels.push(next);
      level = next;
    }
  }
  get root(): SumNode { return this.levels[this.levels.length - 1]![0]!; }
  proof(index: number): ProofStep[] {
    const out: ProofStep[] = [];
    let i = index;
    for (let d = 0; d < this.levels.length - 1; d++) {
      const lvl = this.levels[d]!;
      const isRight = i % 2 === 1;
      const sib = lvl[isRight ? i - 1 : i + 1] ?? EMPTY;
      out.push({ hash: sib.hash, sum: sib.sum, side: isRight ? 'L' : 'R' });
      i = Math.floor(i / 2);
    }
    return out;
  }
}

/**
 * What a holder checks before admitting a file into custody for its owner.
 *
 * Sums are RECOMPUTED on the way up, never taken from the prover, and sibling
 * sums must be non-negative integers — so the committed total bounds from
 * above every set of leaves that verifies. Returns the leaf's cumulative
 * offset (its position in the owner's priority order), or null.
 */
export function verifySumProof(args: {
  root: string; total: number; leaf: FileLeaf; proof: readonly ProofStep[];
}): { offset: number } | null {
  if (!Number.isSafeInteger(args.leaf.sizeBytes) || args.leaf.sizeBytes < 0) return null;
  let cur: SumNode = { hash: leafHash(args.leaf), sum: args.leaf.sizeBytes };
  let offset = 0;
  for (const s of args.proof) {
    if (!Number.isSafeInteger(s.sum) || s.sum < 0) return null;
    if (s.side === 'L') { offset += s.sum; cur = parent({ hash: s.hash, sum: s.sum }, cur); }
    else cur = parent(cur, { hash: s.hash, sum: s.sum });
  }
  if (cur.hash !== args.root || cur.sum !== args.total) return null;
  return { offset };
}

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
  const free = args.freeBytes ?? FREE_TIER_BYTES;
  const chargeable = BigInt(Math.max(0, Math.floor(args.storedBytes - free)));
  const dt = BigInt(Math.max(0, Math.floor(args.toTs - args.fromTs)));
  if (chargeable === 0n || dt === 0n) return 0n;
  const num = chargeable * BigInt(MINT_MILLI_PER_GB_SERVED * STORE_SERVE_RATIO) * dt;
  const den = BigInt(GB_BYTES) * BigInt(args.periodMs ?? PERIOD_MS);
  return (num + den - 1n) / den;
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
  const charge = accrued < prev.balance ? accrued : prev.balance;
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
  const free = s.freeBytes ?? FREE_TIER_BYTES;
  const chargeable = Math.max(0, s.storedBytes - free);
  if (chargeable === 0) return Infinity;
  const perMs = (chargeable * MINT_MILLI_PER_GB_SERVED * STORE_SERVE_RATIO) / (GB_BYTES * PERIOD_MS);
  return s.ts + Number(s.balance) / perMs;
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

export type Q7Option = 'i-today' | 'ii-debt' | 'iii-cap-drop' | 'iv-cap-withdraw' | 'v-lazy';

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
      case 'i-today': {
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
