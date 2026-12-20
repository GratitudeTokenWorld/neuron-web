/**
 * Mint integrity — what stops UNIT being minted for service that never
 * happened? (Research stream B, 2026-09-26. Lucian's Q4 + Q5.)
 *
 * The wash-reading finding was MUTED (DECISIONS #37) on two conditions: a flat
 * per-pair cap, and a distinct-reader floor that counts HUMANS. The cap was
 * removed (#70, `NO_FLAT_PER_PAIR_CAP`) and the floor counts KEYS
 * (`distinctHumans` unwired, `rootOf` defaults to identity). This module
 * re-measures the attack against the SHIPPING validator, then prices the
 * candidate defences.
 *
 * ## Hypotheses and falsifiers
 *
 * - **H-B1** — without the cap, a colluding provider's mint is still bounded by
 *   something the attacker must pay for (humans, stored bytes, or periods).
 *   *Falsified if* the shipping `ProviderLedger.validate` accepts a settle block
 *   whose mint is not bounded by any of those. (Falsified — see
 *   `forgeSettlements`. Since R0, 2026-12-19, the bound is one block per real
 *   period with exact counters, plus the backdating walk until T5; the volume
 *   in that block is still bounded by nothing the attacker pays for.)
 * - **H-B2** — wiring `distinctHumans` restores the mute. *Falsified if* a
 *   human-counted floor leaves the per-block mint unbounded. (Falsified: the
 *   floor prices ENTRY, not VOLUME.)
 * - **H-B3** — a held-bytes derived ceiling plus sampled custody restores the
 *   mute. *Falsified if* the yield it permits per unit of disk exceeds what an
 *   honest provider of the same size earns. (Falsified by ~200× — see
 *   `attackYieldPerPeriod('derived-ceiling')`.)
 * - **H-B4** — a per-HUMAN read-credit budget, spent on the reader's own chain,
 *   bounds wash yield to `humans × B` per period independent of keys, disk and
 *   provider count. *Falsified if* a reader can allocate the same budget to two
 *   providers without an equivocation on its own chain.
 * - **H-B5** — the old mute criterion (a year of wash yield below the 1 GB free
 *   tier) can be met while honest heavy reading is still paid. *Falsified if*
 *   the budget that meets it is below an honest heavy reader's month. (It is,
 *   by ~360×; see `muteBudgetBytes`.)
 *
 * ## Inputs
 *
 * MEASURED — every rule, rate and constant is imported from the shipping
 * module that defines it; evidence sizes are canonical bytes of real signed
 * objects built here. ASSUMED — reader volumes, honest service volumes
 * (`DEFAULT_FLEET`), disk price, newcomer read arrival; each is a parameter,
 * and the tests sweep the ones a conclusion could flip on. DERIVED — yields,
 * ratios, times.
 *
 * Nothing here edits production code. "Candidate" functions are prototypes of
 * rules Lucian has not chosen, clearly separate from what ships.
 */

import { generateKeyPair, sign, type KeyPair } from '../core/keys.js';
import { createBlock, createOpenBlock, type Block } from '../core/block.js';
import { BlockCodecError } from '../core/block-codec.js';
import { AccountAccumulator } from '../core/accumulator.js';
import { deriveCommitment } from '../core/identity.js';
import { canonicalJson, hashHex, utf8ToBytes } from '../core/hash.js';
import { receiptPayload, MAX_RECEIPTS_PER_SETTLEMENT, type ReadReceipt } from '../content/read-receipts.js';
import {
  settlementOutcome, settlementDue, settlementPeriodMs, periodIndexAt, settlementSlot,
  GB_BYTES, STORE_SERVE_RATIO, FREE_TIER_BYTES,
} from '../content/storage-settlement.js';
import { ProviderLedger, STORAGE_EPOCH_MS } from '../content/provider-ledger.js';
import { readCredit, readCreditWindowMs, maxCreditPerFile, DEFAULT_TAPER, type TaperPolicy } from '../content/read-credit.js';
import { challengesForConfidence } from '../content/custody-sampling.js';
import { DEFAULT_CHUNK_SIZE } from '../content/chunking.js';
import { derivedCeiling } from './reader-concentration.js';
import { capForWashYieldBelowFreeTier } from './token-economy.js';
import { attestAt } from '../core/test-identity.js';

export const MB = 1024 * 1024;
export const GB = GB_BYTES;
export const TB = 1024 * GB;

/** The shipping settlement period (30 × STORAGE_EPOCH_MS at production timing). */
export const PERIOD_MS = settlementPeriodMs(STORAGE_EPOCH_MS);
export const PERIODS_PER_YEAR = (365 * 24 * 3600 * 1000) / PERIOD_MS;

/** Milli-UNIT → UNIT, for readable results. */
export const units = (milli: number): number => milli / 1000;

// ── 1. The attack as the code stands (MEASURED against ProviderLedger.validate) ──

function signedReceipt(reader: KeyPair, provider: string, counter: number, bytesTotal: number, ts: number) {
  const receipt: ReadReceipt = {
    reader: reader.pub, provider, counter, bytesTotal, readsTotal: counter, lastLatencyMs: 1, ts,
  };
  return { receipt, signature: sign(receiptPayload(receipt), reader.priv) };
}

export interface ForgeResult {
  /** Settle blocks the shipping validator accepted. */
  accepted: number;
  /** First rejection, if any. */
  firstError: string | null;
  /** Total milli-UNIT minted by the accepted blocks. */
  mintedMilli: number;
  /** Reader keys used — none of them is an account, none is registered anywhere. */
  readerKeys: number;
  /** Whether the provider ever wrote a storage-register block. */
  providerRegistered: boolean;
  /** Canonical bytes of the largest forged block. */
  maxBlockBytes: number;
}

/**
 * Build forged `storage-settle` blocks with REAL signatures and run each through
 * the shipping `ProviderLedger.validate` + `apply`, exactly as `addBlock` does
 * after its balance check (which a self-consistent block passes by
 * construction: `balance = head.balance + amount`).
 *
 * The attacker holds one provider key and `readerKeys` freshly generated key
 * pairs. No reader is an account, no human is involved, no byte is transferred,
 * and every block claims `storedBytes = 0`. The provider registers only when
 * `register` is set. All blocks share ONE timestamp; block b claims the
 * timestamp's own period + b − 1, so "per period" is whatever the attacker
 * writes in `periodIndex`. Before R0 (2026-12-19) this minted 12.6M UNIT.
 * `stepPeriods` instead dates block b one period after block b − 1 (from a
 * backdated `now`): the walk R0 + T1 still allow until T5.
 */
export function forgeSettlements(args: {
  readerKeys: number;
  blocks: number;
  bytesPerReceiptPerBlock: number;
  now?: number;
  register?: boolean;
  stepPeriods?: boolean;
}): ForgeResult {
  const now = args.now ?? Date.UTC(2026, 8, 26);
  const provider = generateKeyPair();
  const readers = Array.from({ length: args.readerKeys }, () => generateKeyPair());
  const ledger = new ProviderLedger();
  const acc = new AccountAccumulator();
  // The open block only anchors the chain; ProviderLedger never looks at it.
  let head: Block = createOpenBlock(
    { accountId: provider.pub, identityCommitment: '00'.repeat(32), attestations: [], timestamp: now },
    provider.priv, acc,
  );
  let accepted = 0;
  let minted = 0;
  let firstError: string | null = null;
  let maxBytes = 0;
  if (args.register) {
    head = createBlock({
      accountId: provider.pub, index: 1, type: 'storage-register', previousHash: head.hash,
      shard: head.shard, timestamp: now, balance: head.balance, storage: { capacityGB: 1 },
    }, provider.priv, acc);
    const err = ledger.validate(head);
    if (err) throw new Error(err);
    ledger.apply(head);
  }
  const period0 = periodIndexAt(now, PERIOD_MS);
  for (let b = 1; b <= args.blocks; b++) {
    const receipts = readers.map(r => signedReceipt(r, provider.pub, b, b * args.bytesPerReceiptPerBlock, now));
    const timestamp = args.stepPeriods ? now + (b - 1) * PERIOD_MS : now;
    const periodIndex = args.stepPeriods ? periodIndexAt(timestamp, PERIOD_MS) : period0 + b - 1;
    const storage = { periodIndex, receipts };
    const probe = { accountId: provider.pub, storage } as unknown as Block;
    const credit = ledger.settlementCredit(probe);
    const outcome = settlementOutcome({
      claim: { creditedBytes: credit.payableBytes, distinctReaders: credit.distinctReaders, periodIndex },
    });
    const amount = BigInt(Math.max(1, outcome.minted));
    let block: Block;
    try {
      block = createBlock({
        accountId: provider.pub, index: head.index + 1, type: 'storage-settle', previousHash: head.hash,
        shard: head.shard, timestamp, balance: head.balance + amount, storage, amount,
      }, provider.priv, acc);
    } catch (e) {
      // Since the binary block codec, a balance past 2^128 cannot be signed or carried at all.
      if (!(e instanceof BlockCodecError)) throw e;
      firstError = e.message;
      break;
    }
    maxBytes = Math.max(maxBytes, canonicalBytes(block));
    const err = ledger.validate(block);
    if (err) { firstError = err; break; }
    ledger.apply(block);
    head = block;
    accepted++;
    minted += Number(amount);
  }
  return {
    accepted, firstError, mintedMilli: minted, readerKeys: args.readerKeys,
    providerRegistered: ledger.providers.has(provider.pub), maxBlockBytes: maxBytes,
  };
}

/**
 * Honest vs colluding reader for the SAME pattern: one file re-read `reads`
 * times in one window. The honest client applies the taper
 * (`storage-manager.creditServingPeer` → `readCredit`); a colluder signs the
 * raw total, or any number at all. Both receipts are indistinguishable to
 * `validate`, because a receipt names no file (Q5a).
 */
export function taperBypass(args: { fileBytes: number; reads: number; policy?: TaperPolicy }): {
  honestCredited: number; colluderCredited: number; ratio: number;
} {
  const policy = args.policy ?? DEFAULT_TAPER;
  // The shipping client credits read n with `readCredit(n)`; summing it is the
  // cumulative credit (bounded by maxCreditPerFile for a geometric taper).
  let honest = 0;
  for (let n = 1; n <= args.reads; n++) {
    honest += Math.round(args.fileBytes * readCredit(n, policy));
  }
  const colluder = args.fileBytes * args.reads;
  return { honestCredited: honest, colluderCredited: colluder, ratio: colluder / honest };
}

// ── 2. What each defence bounds (DERIVED from shipping rules) ─────────────────

export type DefenceOption =
  /** The code as it stands. */
  | 'as-is'
  /** Readers must prove they are attested humans; floor counts humans. */
  | 'personhood-only'
  /** + per-reader ceiling derived from held bytes, backed by sampled custody. */
  | 'derived-ceiling'
  /** + a per-HUMAN read-credit budget B per period, spent on the reader's own chain. */
  | 'human-budget'
  /** Same budget, but carried as an interval inside receipts (no reader-chain write). */
  | 'human-budget-in-receipt'
  /** The reader (or publisher) funds the mint — reopens DECISIONS #34–35. */
  | 'reader-funded';

export interface Attacker {
  /** Real, attested humans in the ring. */
  humans: number;
  /** Signing keys per human (accounts under FACE_MAX, or sub-account devices). */
  keysPerHuman: number;
  /** Bytes the ring really stores and can answer custody challenges on. */
  heldBytes: number;
  /** Provider accounts the ring settles through. */
  providers: number;
}

export interface YieldBound {
  /** Credited bytes per REAL period — Infinity when nothing bounds it. */
  creditedBytesPerPeriod: number;
  /** What bounds it, in words. */
  boundedBy: string;
  /** Humans needed to reach any payable settlement at all. */
  humansToEnter: number;
}

/**
 * Upper bound on what the ring can credit per real period under each option.
 *
 * `periodMultiplier` is how many settlement periods the attacker can claim per
 * real period. It is 1 only if periods are anchored to a trusted clock
 * (stream C). R0 (2026-12-19) ties `periodIndex` to the block's timestamp, so
 * without an anchor it is the backdating window (`backdatingMultiplier`, until
 * T5 / D0); before R0 it was unbounded.
 */
export function attackYieldPerPeriod(option: DefenceOption, a: Attacker, opts: {
  budgetBytes?: number;
  periodMultiplier?: number;
  /** Accounts one face may open (testnet FACE_MAX = 3; mainnet 1). */
  accountsPerFace?: number;
  policy?: TaperPolicy;
  minDistinctReaders?: number;
} = {}): YieldBound {
  const mult = opts.periodMultiplier ?? 1;
  const floor = opts.minDistinctReaders ?? 3;
  const perFace = opts.accountsPerFace ?? 1;
  const windows = PERIOD_MS / readCreditWindowMs(PERIOD_MS, STORE_SERVE_RATIO);
  const policy = opts.policy ?? DEFAULT_TAPER;
  const B = opts.budgetBytes ?? 0;
  switch (option) {
    case 'as-is':
      // Readers are bare keys; a key costs a keygen.
      return { creditedBytesPerPeriod: Infinity, boundedBy: 'nothing (float range)', humansToEnter: 0 };
    case 'personhood-only':
      return {
        creditedBytesPerPeriod: Infinity,
        boundedBy: 'nothing — the floor prices entry, not volume',
        humansToEnter: Math.ceil(floor / perFace),
      };
    case 'derived-ceiling': {
      // Per reader-human per window: every held file, at the taper's ceiling.
      const perReaderPerWindow = derivedCeiling({ filesHeld: 1, avgFileBytes: a.heldBytes, maxCreditPerFile: maxCreditPerFile(policy) });
      return {
        creditedBytesPerPeriod: a.humans * perReaderPerWindow * windows * mult,
        boundedBy: 'humans × heldBytes × taper ceiling × windows (disk is the price)',
        humansToEnter: Math.ceil(floor / perFace),
      };
    }
    case 'human-budget':
      return {
        creditedBytesPerPeriod: a.humans * B * mult,
        boundedBy: 'humans × B (double allocation is equivocation on the reader chain)',
        humansToEnter: 1,
      };
    case 'human-budget-in-receipt':
      // Each provider sees only its own receipts, so the same B can be signed
      // to every provider the ring controls until an archive notices.
      return {
        creditedBytesPerPeriod: a.humans * B * a.providers * mult,
        boundedBy: 'humans × B × providers (overlap only detectable after the fact)',
        humansToEnter: 1,
      };
    case 'reader-funded':
      return { creditedBytesPerPeriod: 0, boundedBy: 'self-dealing pays itself: net mint ≤ 0', humansToEnter: 1 };
  }
}

/** Convert credited bytes to UNIT at the shipping rate (no burn: the attacker stores nothing). */
export function creditToUnits(bytes: number): number {
  if (!Number.isFinite(bytes)) return Infinity;
  return units(settlementOutcome({
    claim: { creditedBytes: bytes, distinctReaders: 3, periodIndex: 0 },
  }).minted);
}

/**
 * Periods a fresh account can claim at once if the only time rule is
 * `periodIndex === periodIndexAt(block.timestamp)` + monotone timestamps + no
 * future dates: it backdates its open block to 0 and walks forward.
 */
export function backdatingMultiplier(now: number): number {
  return periodIndexAt(now, PERIOD_MS) + 1;
}

// ── 3. The mute criterion, re-derived (H-B5) ─────────────────────────────────

/**
 * The per-human budget at which ONE YEAR of wash yield buys less storage than
 * the free tier — the criterion `token-economy.test.ts` pinned the mute on.
 */
export function muteBudgetBytes(lifetimeYears = 1): number {
  return capForWashYieldBelowFreeTier({
    freeBytes: FREE_TIER_BYTES, lifetimeYears, periodsPerYear: PERIODS_PER_YEAR, costRatio: STORE_SERVE_RATIO,
  });
}

/**
 * Fake mint as a multiple of honest mint, network-wide, for a colluding
 * fraction of humans each spending the whole budget.
 */
export function dilution(args: { colluderFraction: number; budgetBytes: number; honestCreditPerHumanBytes: number }): number {
  const x = args.colluderFraction;
  return (x * args.budgetBytes) / ((1 - x) * args.honestCreditPerHumanBytes);
}

// ── 4. Evidence sizes (MEASURED: canonical bytes of real signed objects) ─────

/** Canonical JSON bytes — what these figures were measured in (the hashed form; blocks are stored and sent binary since block-codec.ts). */
function canonicalBytes(b: Block): number {
  return utf8ToBytes(canonicalJson(b)).length;
}

export interface EvidenceSizes {
  receiptEnvelope: number;
  settleBlockFull: number;
  openBlock2Attesters: number;
  inclusionProofPerLevel: number;
  /** Chunk bytes a sampled custody proof must carry per challenge, today. */
  custodyChunk: number;
  custodyChallengesFor90pctLiarAt99: number;
  /** One per-file taper log entry (CID + count). */
  taperLogEntry: number;
}

export function measureEvidence(): EvidenceSizes {
  const now = Date.UTC(2026, 8, 26);
  const provider = generateKeyPair();
  const env = signedReceipt(generateKeyPair(), provider.pub, 1_000, 123_456_789_012, now);
  const receiptEnvelope = utf8ToBytes(canonicalJson(env)).length;

  const acc = new AccountAccumulator();
  const att1 = generateKeyPair();
  const att2 = generateKeyPair();
  const reader = generateKeyPair();
  const commitment = deriveCommitment(hashHex(utf8ToBytes('nullifier')), reader.pub);
  const open = createOpenBlock({
    accountId: reader.pub, identityCommitment: commitment, timestamp: now,
    attestations: attestAt(reader.pub, commitment, now, { attesters: [att1, att2] }),
  }, reader.priv, acc);

  const pAcc = new AccountAccumulator();
  const pOpen = createOpenBlock({ accountId: provider.pub, identityCommitment: commitment, attestations: [], timestamp: now }, provider.priv, pAcc);
  const receipts = Array.from({ length: MAX_RECEIPTS_PER_SETTLEMENT }, (_, i) =>
    signedReceipt(generateKeyPair(), provider.pub, 1 + i, 1_000_000_000 + i, now));
  const settle = createBlock({
    accountId: provider.pub, index: 1, type: 'storage-settle', previousHash: pOpen.hash, shard: pOpen.shard,
    timestamp: now, balance: pOpen.balance + 1000n, amount: 1000n,
    storage: { periodIndex: 1, receipts, serviceRoot: 'cd'.repeat(32) },
  }, provider.priv, pAcc);

  const cid = hashHex(utf8ToBytes('x'));
  return {
    receiptEnvelope,
    settleBlockFull: canonicalBytes(settle),
    openBlock2Attesters: canonicalBytes(open),
    inclusionProofPerLevel: 64 + 3,            // one hex sibling + JSON quoting/comma
    custodyChunk: DEFAULT_CHUNK_SIZE,
    custodyChallengesFor90pctLiarAt99: challengesForConfidence(0.9, 0.99),
    taperLogEntry: utf8ToBytes(canonicalJson([cid, 1])).length + 1,
  };
}

/** Settle-block bytes per option, for `readers` receipts and a reader chain of `chainLen` blocks. */
export function settleBlockBytes(option: DefenceOption, ev: EvidenceSizes, args: {
  readers: number; chainLen: number; filesPerReader?: number; amortisedOpens?: boolean; subChunkLeaf?: number;
}): number {
  const base = 600;                                     // header fields, roots, signature (DERIVED from settleBlockFull)
  const path = Math.ceil(Math.log2(Math.max(2, args.chainLen))) * ev.inclusionProofPerLevel;
  const open = args.amortisedOpens ? 0 : ev.openBlock2Attesters;
  switch (option) {
    case 'as-is':
    case 'human-budget-in-receipt':
      return base + args.readers * ev.receiptEnvelope;
    case 'personhood-only':
      return base + args.readers * (ev.receiptEnvelope + open + path);
    case 'derived-ceiling': {
      // Custody proof: k sampled chunks. Whole 8 MB chunks today; with a
      // sub-chunk Merkle leaf (a content-format change) a leaf plus its path.
      const k = ev.custodyChallengesFor90pctLiarAt99;
      const leaf = args.subChunkLeaf;
      const perChallenge = leaf
        ? leaf + Math.ceil(Math.log2(ev.custodyChunk / leaf)) * ev.inclusionProofPerLevel
        : ev.custodyChunk;
      return base + args.readers * (ev.receiptEnvelope + open + path) + k * perChallenge;
    }
    case 'human-budget':
      // Reader-chain credit block (≈ one receipt-sized allocation leaf + block
      // header) plus the path from its accumulator to the attested open block.
      return base + args.readers * (ev.receiptEnvelope + 450 + open + 2 * path);
    case 'reader-funded':
      return base + args.readers * (ev.receiptEnvelope + 450 + path);
  }
}

// ── 5. Principle 1: how long until an honest newcomer's first payable settle ──

export interface NewcomerArgs {
  providerId: string;
  startMs: number;
  /** ASSUMED: reads per day that reach this provider (each by a different reader). */
  readsPerDay: number;
  /** ASSUMED: credited bytes per read. */
  bytesPerRead: number;
  /** Distinct readers required. */
  floor: number;
  /**
   * `receipts` — today: receipts arrive as reads happen.
   * `reader-credit` — a read in period p is usable once its reader writes its
   * credit block at its own slot in period p+1.
   */
  mode: 'receipts' | 'reader-credit';
  horizonDays?: number;
}

/**
 * Days from joining to the first moment `settlementDue` (shipping) says yes AND
 * the distinct-reader floor is met. Hour resolution. `null` = not within horizon.
 */
export function newcomerFirstPayableDays(a: NewcomerArgs): number | null {
  const HOUR = 3600_000;
  const DAY = 24 * HOUR;
  const horizon = (a.horizonDays ?? 120) * DAY;
  const interval = DAY / a.readsPerDay;
  const slots = Math.floor(PERIOD_MS / 60_000);
  const reads: Array<{ usableAt: number }> = [];
  for (let t = a.startMs + interval, i = 0; t < a.startMs + horizon; t += interval, i++) {
    let usableAt = t;
    if (a.mode === 'reader-credit') {
      const p = periodIndexAt(t, PERIOD_MS);
      usableAt = Math.max(t, (p + 1) * PERIOD_MS + settlementSlot(`reader-${a.providerId}-${i}`, slots) * 60_000);
    }
    reads.push({ usableAt });
  }
  for (let now = a.startMs; now < a.startMs + horizon; now += HOUR) {
    let n = 0;
    for (const r of reads) if (r.usableAt <= now) n++;
    if (n < a.floor) continue;
    const due = settlementDue({
      accountId: a.providerId, now, periodMs: PERIOD_MS, lastSettledPeriod: -1, pendingBytes: n * a.bytesPerRead,
    });
    if (due.due) return (now - a.startMs) / DAY;
  }
  return null;
}

/**
 * Mean and max over several provider ids AND several joining phases inside the
 * period, so neither one lucky slot nor one lucky join date is the answer.
 */
export function newcomerStats(
  base: Omit<NewcomerArgs, 'providerId' | 'startMs'> & { startMs?: number },
  ids = 8, phases = 6,
): { mean: number; max: number; unpaid: number } {
  const days: number[] = [];
  let unpaid = 0;
  const period0 = periodIndexAt(base.startMs ?? Date.UTC(2026, 8, 26), PERIOD_MS) * PERIOD_MS;
  for (let ph = 0; ph < phases; ph++) {
    const startMs = period0 + Math.floor((ph / phases) * PERIOD_MS) + 3_600_000;
    for (let i = 0; i < ids; i++) {
      const d = newcomerFirstPayableDays({ ...base, startMs, providerId: `newcomer-${i}` });
      if (d === null) unpaid++; else days.push(d);
    }
  }
  const mean = days.length ? days.reduce((s, d) => s + d, 0) / days.length : NaN;
  return { mean, max: days.length ? Math.max(...days) : NaN, unpaid };
}

/**
 * The per-human budget trade-off: what one colluding human can mint per
 * period, against how much of an honest reader's month still earns for the
 * providers who served it.
 */
export function budgetTradeoff(budgetBytes: number, honestReaderMonthlyBytes: number): {
  attackerUnitsPerHumanPeriod: number; honestCoverage: number; yearOfWashVsFreeTier: number;
} {
  return {
    attackerUnitsPerHumanPeriod: creditToUnits(budgetBytes),
    honestCoverage: Math.min(1, budgetBytes / honestReaderMonthlyBytes),
    yearOfWashVsFreeTier: (budgetBytes / STORE_SERVE_RATIO) * PERIODS_PER_YEAR / FREE_TIER_BYTES,
  };
}

// ── 6. Q5b: what sampled custody is worth against the mint ─────────────────────

/**
 * UNIT price above which a ring holding `heldBytes` of real disk profits under
 * the derived ceiling. ASSUMED disk cost per TB-period (default ≈ $15/TB/yr).
 */
export function derivedCeilingBreakEvenPrice(args: {
  heldBytes: number; humans: number; diskCostPerTBPeriod?: number;
}): number {
  const cost = (args.diskCostPerTBPeriod ?? 15 / PERIODS_PER_YEAR) * (args.heldBytes / TB);
  const y = attackYieldPerPeriod('derived-ceiling', { humans: args.humans, keysPerHuman: 1, heldBytes: args.heldBytes, providers: 1 });
  return cost / creditToUnits(y.creditedBytesPerPeriod);
}
