/**
 * D22 — what paying holders would write on chain (research, 2026-12-21;
 * nothing decided, no block type added). Write-up:
 * docs/research/2026-12-21/D22-paying-for-holding.md §6.
 *
 * Three ways a holder could collect its share of an owner's storage charge:
 *
 *  (a) PAYROLL + PROOF — the owner's commit carries a Merkle-sum root over
 *      (holder, weight) and the amount paid out; a holder claims its leaf with
 *      an inclusion proof. Σ claims ≤ payout by construction: the sum tree
 *      bounds every set of leaves that verifies (`verifySumProof`).
 *  (a′) PAYROLL + INLINE LIST — the same, but the owner's block lists its
 *      payees and their weights itself (a few dozen at most), so a claim is
 *      only "that block, entry i". Σ weights is checked in the block.
 *  (b) CO-HOLDER ATTESTATIONS — as (a), and each claim also carries q signed
 *      statements from co-holders that the claimant passed their audits.
 *  (c) OPTIMISTIC — one root + total per holder per period, the list kept off
 *      chain for a challenge window. Bounded only if somebody challenges.
 *
 * and, for scale, (push): the owner sends to each holder and each writes a
 * receive — two ordinary blocks per holder per payroll.
 *
 * ## Hypotheses and falsifiers
 *
 * - **H-22m** — under (a)/(a′) the chain weight per holder is claims × bytes
 *   per claim, and a claim threshold T bounds the claims at earned ÷ T
 *   whatever the layout; how an owner's bytes are spread decides only how
 *   long a small share waits. *Falsified if* claims per year exceed
 *   `min(payrolls × owners, earned ÷ T)`, or a 3 MiB share at T = 0.1 UNIT is
 *   claimable inside a year.
 * - **H-22n** — (b) at least doubles a claim; (c) is flat per holder.
 *   *Falsified if* a q = 2 claim is under 2× the plain one, or (c) grows with
 *   owners.
 * - **H-22o** — no hostile owner can make its holders' claims exceed the
 *   payout. *Falsified if* a set of leaves verifying under one root sums past
 *   the root's total.
 *
 * ## Inputs
 *
 * MEASURED — every block here is a real signed engine block through the
 * shipping codec (`encodeBlock`), on chains built by
 * `chain-retention.measureBlockSizes`. No block type exists for a payroll or a
 * claim, so they are MOCKED on the nearest shipping shapes: a claim is a
 * `recall`-typed block (source hash + amount + a blob), a batch or an
 * optimistic claim a `checkpoint`-typed block (one blob), a payroll a real
 * `storage-commit` plus three fields sized with the codec's own writer
 * (DERIVED). The mocks would not pass the block rules — only their bytes are
 * used. ASSUMED — how much of one owner sits on one holder, payroll cadence,
 * the claim threshold, the population shares. DERIVED — per year, per 10¹⁰.
 */

import { createBlock, type Block, type BlockContent } from '../core/block.js';
import { Writer } from '../core/block-codec.js';
import { bytesToHex, hashHex, utf8ToBytes, type Hex } from '../core/hash.js';
import { generateKeyPair, sign, verify, type KeyPair } from '../core/keys.js';
import type { AccountAccumulator } from '../core/accumulator.js';
import { MerkleSumTree, verifySumProof, type FileLeaf, type SumProofStep } from '../content/publish-commitment.js';
import { GB_BYTES } from '../content/storage-price.js';
import { REDUNDANCY_TARGET } from '../content/custody.js';
import { measureBlock, measureBlockSizes, sizeOf, type BlockSize } from './chain-retention.js';
import { STORAGE_CHARGE_MILLI_PER_GB_PERIOD as PRICE_MILLI_PER_GB_PERIOD } from '../content/storage-charge.js';

/** The blob cap this was measured at (2026-12-21; the codec's rose to 8,192 with checkpoint v3). */
const MAX_BLOB_BYTES = 4096;

export const GiB = GB_BYTES;
export const MiB = 1024 * 1024;

interface ChainLike { keys: KeyPair; blocks: Block[]; acc: AccountAccumulator }

function append(c: ChainLike, patch: Omit<BlockContent, 'accountId' | 'index' | 'previousHash' | 'shard'>): Block {
  const h = c.blocks[c.blocks.length - 1]!;
  const block = createBlock({ accountId: c.keys.pub, index: h.index + 1, previousHash: h.hash, shard: h.shard, ...patch }, c.keys.priv, c.acc);
  c.blocks.push(block);
  return block;
}

// ── 1. The payee tree (the shipping Merkle-sum tree, leaves = holders) ───────

/** A payee leaf: the holder's key and its weight (bytes it holds for this owner). */
export function payeeTree(payees: ReadonlyArray<{ holder: Hex; weight: number }>): MerkleSumTree {
  return new MerkleSumTree(payees.map((p): FileLeaf => ({ cid: p.holder, sizeBytes: p.weight })));
}

/** A holder's share of `payoutMilli`: rounded down; the dust is never paid. */
export function shareOf(payoutMilli: bigint, weight: number, totalWeight: number): bigint {
  return totalWeight > 0 ? (payoutMilli * BigInt(weight)) / BigInt(totalWeight) : 0n;
}

/** The proof part of a claim as bytes: owner key, the leaf's weight, the path. */
export function claimBlob(owner: Hex, weight: number, proof: readonly SumProofStep[]): Uint8Array {
  const w = new Writer();
  w.hex(owner, 33, 'owner');
  w.num(weight, 'weight');
  let sides = 0;
  proof.forEach((s, i) => { if (s.side === 'L') sides += 2 ** i; });
  w.uv(proof.length, 'depth');
  w.uv(sides, 'sides');
  for (const s of proof) { w.hex(s.hash, 32, 'sibling'); w.num(s.sum, 'sibling sum'); }
  return w.done();
}

/** One co-holder's signed statement that the claimant passed its audits (option b). */
export function attestationBytes(attester: KeyPair, claimant: Hex, setRoot: Hex, passes: number, throughDay: number): Uint8Array {
  const w = new Writer();
  w.hex(attester.pub, 33, 'attester');
  w.uv(passes, 'passes');
  w.uv(throughDay, 'through');
  w.hex(sign(`audit-v1|${claimant}|${setRoot}|${passes}|${throughDay}`, attester.priv), 64, 'signature');
  return w.done();
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ── 2. Measured block sizes ──────────────────────────────────────────────────

export interface ClaimSizes {
  /** A real `storage-commit` (what an owner writes today when its files change). */
  commit: BlockSize;
  /** Extra bytes a payroll adds to it: pay root + payout + total weight (DERIVED with the codec's writer). */
  payrollExtra: number;
  /** One claim in its own block, by payee-tree depth (a). */
  singleClaim: Map<number, BlockSize>;
  /** A block carrying as many claims as the blob cap allows, and how many that is. */
  batch: Map<number, { block: BlockSize; claims: number }>;
  /** Bytes one more claim adds to a batch, by depth (a). */
  perClaim: Map<number, number>;
  /** Fixed bytes of a claim block before any claim. */
  claimBlockOverhead: number;
  /** (a′): bytes one payee adds to the owner's payroll block, and one claim adds to a holder's batch. */
  inlinePayee: number;
  inlineClaim: number;
  /** (a′): one claim alone in its own block. */
  inlineSingle: BlockSize;
  /** One co-holder attestation (b). */
  attestation: number;
  /** The optimistic claim block (c), and one off-chain list entry. */
  optimistic: BlockSize;
  optimisticListEntry: number;
  /** The shipping send and receive, for the push alternative. */
  send: BlockSize;
  receive: BlockSize;
  /** Every payee proof used verified against its tree. */
  proofsVerify: boolean;
}

/** Depth of a payee tree with `n` leaves. */
export function depthFor(n: number): number {
  return Math.max(0, Math.ceil(Math.log2(Math.max(1, n))));
}

export function measureClaimSizes(ts = Date.UTC(2026, 11, 21)): ClaimSizes {
  const m = measureBlockSizes(ts);
  const owner: ChainLike = m.a;
  const holder: ChainLike = m.b;
  const ownerHead = owner.blocks[owner.blocks.length - 1]!;
  const STORED = ownerHead.storedBytes ?? 3 * GiB;
  let t = ownerHead.timestamp + 1;

  const commitBlock = append(owner, {
    type: 'storage-commit', timestamp: ++t, balance: ownerHead.balance, storedBytes: STORED, storageCharge: 20_000n,
    storage: { publishRoot: hashHex(utf8ToBytes('publish record 2')), fileCount: 12 },
  });
  const commit = measureBlock(commitBlock, 'storage-commit');
  const extra = new Writer();
  extra.hex(hashHex(utf8ToBytes('pay root')), 32, 'payRoot');
  extra.ubig(20_000n, 'payout');
  extra.num(REDUNDANCY_TARGET * STORED, 'payWeight');
  const payrollExtra = extra.done().length;

  const singleClaim = new Map<number, BlockSize>();
  const batch = new Map<number, { block: BlockSize; claims: number }>();
  const perClaim = new Map<number, number>();
  let proofsVerify = true;
  let overhead = 0;
  for (const payees of [10, 30, 1000]) {
    const depth = depthFor(payees);
    const list = Array.from({ length: payees }, (_, i) => ({ holder: i === 3 ? holder.keys.pub : generateKeyPair().pub, weight: STORED }));
    const tree = payeeTree(list);
    const proof = tree.proof(3);
    if (!verifySumProof({ root: tree.root.hash, total: tree.root.sum, leaf: { cid: holder.keys.pub, sizeBytes: STORED }, proof })) proofsVerify = false;
    const amount = shareOf(20_000n, STORED, tree.root.sum);
    const blob = claimBlob(owner.keys.pub, STORED, proof);
    const head = holder.blocks[holder.blocks.length - 1]!;
    const single = append(holder, {
      type: 'recall', timestamp: ++t, balance: head.balance + amount, sourceHash: commitBlock.hash, amount, outcome: bytesToHex(blob),
    });
    singleClaim.set(depth, measureBlock(single, `claim (depth ${depth})`));

    // A batch: count, then per claim the source block, the amount and the proof.
    const one = (() => { const w = new Writer(); w.hex(commitBlock.hash, 32, 'source'); w.ubig(amount, 'amount'); w.bytes(blob); return w.done(); })();
    const fit = Math.floor((MAX_BLOB_BYTES - 2) / one.length);
    const mk = (n: number) => {
      const w = new Writer(); w.uv(n, 'count');
      const h = holder.blocks[holder.blocks.length - 1]!;
      return append(holder, {
        type: 'checkpoint', timestamp: ++t, balance: h.balance,
        checkpoint: bytesToHex(concat([w.done(), ...Array.from({ length: n }, () => one)])),
      });
    };
    const b1 = measureBlock(mk(1), 'batch of 1');
    const bn = measureBlock(mk(fit), `batch of ${fit}`);
    batch.set(depth, { block: bn, claims: fit });
    perClaim.set(depth, (bn.binary - b1.binary) / (fit - 1));
    overhead = b1.binary - one.length;
  }

  // (a′): the owner lists (holder, weight); the claim names the block and the entry.
  const payee = new Writer(); payee.hex(holder.keys.pub, 33, 'payee'); payee.num(STORED, 'weight');
  const inl = new Writer(); inl.hex(commitBlock.hash, 32, 'source'); inl.uv(3, 'entry'); inl.ubig(2_000n, 'amount');
  const inlHead = holder.blocks[holder.blocks.length - 1]!;
  const inlineSingle = measureBlock(append(holder, {
    type: 'recall', timestamp: ++t, balance: inlHead.balance + 2_000n, sourceHash: commitBlock.hash, amount: 2_000n, outcome: '03',
  }), 'claim (inline list)');

  const attester = generateKeyPair();
  const attestation = attestationBytes(attester, holder.keys.pub, hashHex(utf8ToBytes('shared set')), 30, 20_808).length;

  const head = holder.blocks[holder.blocks.length - 1]!;
  const opt = new Writer();
  opt.hex(hashHex(utf8ToBytes('claim list')), 32, 'root');
  opt.ubig(123_456n, 'total');
  opt.uv(1_000, 'count');
  const optimistic = measureBlock(append(holder, { type: 'checkpoint', timestamp: ++t, balance: head.balance + 123_456n, checkpoint: bytesToHex(opt.done()) }), 'optimistic claim');
  const entry = new Writer();
  entry.hex(owner.keys.pub, 33, 'owner'); entry.hex(commitBlock.hash, 32, 'source'); entry.ubig(2_000n, 'amount');

  return {
    commit, payrollExtra, singleClaim, batch, perClaim, claimBlockOverhead: overhead,
    inlinePayee: payee.done().length, inlineClaim: inl.done().length, inlineSingle, attestation,
    optimistic, optimisticListEntry: entry.done().length,
    send: sizeOf(m.sizes, 'send'), receive: sizeOf(m.sizes, 'receive'), proofsVerify,
  };
}

/** MEASURED on this machine: microseconds to verify one payee proof of `depth`, and one P-256 signature. */
export function measureVerifyCost(depth: number, reps = 200): { proofUs: number; signatureUs: number } {
  const list = Array.from({ length: 2 ** depth }, (_, i) => ({ holder: `holder-${i}`, weight: GiB }));
  const tree = payeeTree(list);
  const proof = tree.proof(1);
  const leaf = { cid: 'holder-1', sizeBytes: GiB };
  let t0 = performance.now();
  for (let i = 0; i < reps; i++) verifySumProof({ root: tree.root.hash, total: tree.root.sum, leaf, proof });
  const proofUs = ((performance.now() - t0) / reps) * 1000;
  const k = generateKeyPair();
  const sig = sign('audit', k.priv);
  const n = Math.max(5, Math.floor(reps / 20));
  t0 = performance.now();
  for (let i = 0; i < n; i++) verify(sig, 'audit', k.pub);
  return { proofUs, signatureUs: ((performance.now() - t0) / n) * 1000 };
}

/**
 * H-22o: a hostile owner writes any leaves it likes — duplicates, a holder
 * twice, giant weights. Returns the most that leaves verifying under ONE root
 * can claim of `payoutMilli`, each holder claiming every leaf that names it.
 */
export function maxClaimable(leaves: ReadonlyArray<{ holder: Hex; weight: number }>, payoutMilli: bigint): bigint {
  const tree = payeeTree(leaves);
  let total = 0n;
  leaves.forEach((l, i) => {
    const ok = verifySumProof({ root: tree.root.hash, total: tree.root.sum, leaf: { cid: l.holder, sizeBytes: l.weight }, proof: tree.proof(i) });
    if (ok) total += shareOf(payoutMilli, l.weight, tree.root.sum);
  });
  return total;
}

// ── 3. Bytes per holder per year ─────────────────────────────────────────────

export type ClaimOption = 'a-payroll-proof' | 'a-inline-list' | 'b-attested' | 'c-optimistic' | 'push-send-receive';

export interface HolderYearArgs {
  option: ClaimOption;
  /** Bytes this holder keeps for others. */
  heldBytes: number;
  /** ASSUMED: bytes of ONE owner on this holder — sets how many owners it claims from. */
  bytesPerOwner: number;
  /** ASSUMED: payee leaves per owner (sets the proof depth). */
  payeesPerOwner: number;
  /** Share of the fee that reaches holders, permille. */
  transferPermille: number;
  /** Payrolls an owner writes per year. */
  payrollsPerYear: number;
  /** A share below this rides to the next payroll (the owner's client carries it). milli-UNIT. */
  minClaimMilli: number;
  /** Co-holder attestations per claim (b). */
  attestationsPerClaim?: number;
  /** Price per GiB per 30 days, milli-UNIT. */
  priceMilliPerGBPeriod?: number;
}

export interface HolderYear {
  owners: number;
  /** milli-UNIT this holder earns per owner per year, every byte chargeable (the most it can be). */
  earnedPerOwnerMilli: number;
  claimsPerYear: number;
  blocksPerYear: number;
  /** On the holder's chain, binary. */
  chainBytesPerYear: number;
  /** Off chain and transient (c only): the list kept for the challenge window. */
  offChainBytes: number;
  /** Bytes of chain per UNIT collected. */
  bytesPerUnit: number;
  /** Years a share from one owner waits before it is worth a claim (1 / claims per owner per year). */
  yearsBetweenClaims: number;
}

export function holderYear(a: HolderYearArgs, sizes: ClaimSizes): HolderYear {
  const owners = Math.max(1, Math.round(a.heldBytes / a.bytesPerOwner));
  const price = a.priceMilliPerGBPeriod ?? PRICE_MILLI_PER_GB_PERIOD;
  // Per held GiB per 30 days: the price over ten copies, times the share transferred.
  const perOwnerYear = (price * a.transferPermille / 1000 / REDUNDANCY_TARGET) * (a.bytesPerOwner / GiB) * 12;
  const claimsPerOwner = a.minClaimMilli > 0 ? Math.min(a.payrollsPerYear, perOwnerYear / a.minClaimMilli) : a.payrollsPerYear;
  const claims = owners * claimsPerOwner;
  const depth = depthFor(a.payeesPerOwner);
  const per = sizes.perClaim.get(depth) ?? [...sizes.perClaim.values()][0]!;
  const earned = owners * perOwnerYear / 1000;
  let blocks: number, bytes: number, off = 0;
  if (a.option === 'c-optimistic') {
    blocks = a.payrollsPerYear;
    bytes = blocks * sizes.optimistic.binary;
    off = owners * sizes.optimisticListEntry;
  } else if (a.option === 'push-send-receive') {
    blocks = claims;
    bytes = claims * sizes.receive.binary;
  } else {
    const each = a.option === 'a-inline-list' ? sizes.inlineClaim
      : per + (a.option === 'b-attested' ? (a.attestationsPerClaim ?? 2) * sizes.attestation : 0);
    // Claims ride in as few blocks as the blob cap allows, at most one batch per payroll period.
    const perBlock = Math.max(1, Math.floor(MAX_BLOB_BYTES / each));
    blocks = Math.ceil(claims / perBlock);
    bytes = blocks * sizes.claimBlockOverhead + claims * each;
  }
  return {
    owners, earnedPerOwnerMilli: perOwnerYear, claimsPerYear: claims, blocksPerYear: blocks,
    chainBytesPerYear: bytes, offChainBytes: off, bytesPerUnit: earned > 0 ? bytes / earned : Infinity,
    yearsBetweenClaims: 1 / claimsPerOwner,
  };
}

/** What a paying owner adds to its own chain per year (the payroll rides on a commit it writes anyway when files change). */
export function ownerYear(option: ClaimOption, sizes: ClaimSizes, payrollsPerYear: number, holders: number): number {
  if (option === 'push-send-receive') return payrollsPerYear * holders * sizes.send.binary;
  if (option === 'c-optimistic') return 0;
  const list = option === 'a-inline-list' ? holders * sizes.inlinePayee : 0;
  return payrollsPerYear * (sizes.commit.binary + sizes.payrollExtra + list);
}

/** ASSUMED population shares for the 10¹⁰ projection. */
export const PROJECTION = {
  accounts: 1e10,
  /** Humans who store past the free gigabyte (`SUPPLY_MIX`: 40 %). */
  payingOwnerShare: 0.4,
  /** Humans who hold for others (`HOLDER_MIX`: 50 %). */
  holderShare: 0.5,
  /** Mean bytes held per holding human: 350.3 GiB of demand per human ÷ 0.5. */
  meanHeldBytes: 700.6 * GiB,
} as const;

/** Bytes per year the whole network adds, one copy, under an option. */
export function projectNetwork(option: ClaimOption, sizes: ClaimSizes, args: Omit<HolderYearArgs, 'option' | 'heldBytes'>): { holderBytes: number; ownerBytes: number; total: number } {
  const h = holderYear({ ...args, option, heldBytes: PROJECTION.meanHeldBytes }, sizes);
  const holderBytes = PROJECTION.accounts * PROJECTION.holderShare * h.chainBytesPerYear;
  const ownerBytes = PROJECTION.accounts * PROJECTION.payingOwnerShare * ownerYear(option, sizes, args.payrollsPerYear, args.payeesPerOwner);
  return { holderBytes, ownerBytes, total: holderBytes + ownerBytes };
}
