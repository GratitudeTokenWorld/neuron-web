/**
 * Counting verified, or active, humans at 10⁹–10¹⁰ accounts without any node
 * scanning the network — D29 research, the sub-problem shared by the UBI pot
 * (pot ÷ verified humans), the 2M charge's payout bar and the governance
 * quorum (50 % + 1 of active humans). NOTHING HERE IS DECIDED and no production
 * path is changed. Write-up: docs/research/2026-12-21/D29-counting-humans.md.
 *
 * Today (CODE): the count is `PotTable` (ubi.ts), one entry per account a
 * cosigner archives — O(archive), testnet only (ARCHITECTURE §4.6, §13 S34).
 *
 * ## Hypotheses and falsifiers
 *
 * - **H-29a** — every open carries exactly ONE `personhood-judged`
 *   attestation, so counting opens by their judge partitions them: the sum of
 *   per-attester counters is exact with no dedup, and counting "every attester
 *   that signed" over-counts k times. *Falsified if* the by-judge sum differs
 *   from the number of opens, or the by-signer sum is not k × it.
 * - **H-29b** — a counter kept as an append-only Merkle log of the opens an
 *   attester judged (signed head = size + root) makes the count checkable: an
 *   open is shown in or out with ⌈log₂ n⌉ hashes, and a light client needs one
 *   signed head per attester — bytes that follow the ATTESTER set, not N.
 *   *Falsified if* a proof is longer than 32 × ⌈log₂ n⌉ bytes, a forged or
 *   unknown head is summed, or the head bytes grow with the log.
 * - **H-29c** — padding a log with leaves that are not valid opens is caught by
 *   s random audits with probability 1 − (1 − f)^s, so the inflation one
 *   attester can hide is bounded by what auditors sample; a VALID leaf costs k
 *   attesters, i.e. a Sybil. *Falsified if* the measured catch rate is below
 *   the formula by more than Monte-Carlo noise.
 * - **H-29d** — a uniform sample of n indices from those logs estimates the
 *   ACTIVE share with a Wilson interval that covers the truth at its nominal
 *   rate; the bytes are n × one bounded evidence, whatever N is. *Falsified
 *   if* coverage over 2,000 trials is more than 1.5 points under nominal.
 * - **H-29e** — "active" decided on the account's OWN timestamps can be
 *   created after the fact (T3: the signer chooses them); decided on a
 *   cosigner-dated record (a checkpoint, T6) it cannot, short of k colluding
 *   cosigners. *Falsified if* the model lets an account date a cosigned
 *   record into a window that has closed.
 * - **H-29f** — sampling cannot stand in for a MONEY sum: with heavy-tailed
 *   charges a sample's error on the total is tens of percent, so a pot summed
 *   by sampling would mint or lose that much. *Falsified if* the relative
 *   error of a 16,590-account sample of Pareto(1.5) charges is under 5 % in
 *   more than half the trials. **FALSIFIED as stated** (median 2.9 %): the
 *   error is a few percent, not tens. What stands, and is pinned instead: it
 *   is ~10× a head-count's error at the same sample, it has no bound (the
 *   worst of 300 trials is several times the median; the variance is infinite
 *   below α = 2), and ANY error on a pot is minted or destroyed — so the
 *   conclusion (do not sample a money sum) holds on different grounds.
 *
 * ## Inputs
 *
 * MEASURED — head and proof bytes from real `merkleRoot` / `merkleProof` /
 * P-256 signatures (the shipping accumulator and keys); verification time on
 * this machine. CODE — k = 2, one judged + k − 1 spot-check attestations per
 * open (`open-identity.ts`), 4,096 shards, checkpoint 583 B and open-block
 * sizes (MEASURED in `sim/chain-retention.ts`, quoted). ASSUMED — the attester
 * count at scale (from an ASSUMED enrolment rate and session length), the
 * active share, committee size. DERIVED — every 10⁹ / 10¹⁰ figure.
 */

import { hash, hexToBytes, bytesToHex, utf8ToBytes, concatBytes, type Hex } from '../core/hash.js';
import { generateKeyPair, sign, verify, type KeyPair } from '../core/keys.js';
import { merkleRoot, merkleProof, verifyMerkleProof } from '../core/accumulator.js';

/** mulberry32 — seeded, so every table is reproducible. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── 1. The attester's open log and its signed head ─────────────────────────────

const HEAD_DOMAIN = 'neuron-open-log-v1';

export interface LogHead { network: string; attester: Hex; period: number; size: number; root: Hex; sig: Hex }

function uvarint(n: number): Uint8Array {
  const out: number[] = [];
  let v = n;
  do { const b = v % 128; v = Math.floor(v / 128); out.push(v > 0 ? b | 0x80 : b); } while (v > 0);
  return Uint8Array.from(out);
}

function headMessage(h: Omit<LogHead, 'sig'>): Uint8Array {
  const net = utf8ToBytes(h.network);
  return concatBytes(utf8ToBytes(HEAD_DOMAIN), uvarint(net.length), net, hexToBytes(h.attester), uvarint(h.period), uvarint(h.size), hexToBytes(h.root));
}

/** The wire form a client fetches: the signed fields + the 64-byte signature (the domain string is not sent). */
export function headBytes(h: LogHead): number {
  return headMessage(h).length - HEAD_DOMAIN.length + 64;
}

/** An attester's append-only log of the opens it judged (leaf = the open block's hash). */
export class OpenLog {
  readonly leaves: Uint8Array[] = [];
  constructor(readonly network: string, readonly key: KeyPair) {}
  append(openHash: Uint8Array): number { this.leaves.push(openHash); return this.leaves.length - 1; }
  head(period: number): LogHead {
    const h = { network: this.network, attester: this.key.pub, period, size: this.leaves.length, root: bytesToHex(merkleRoot(this.leaves)) };
    return { ...h, sig: sign(headMessage(h), this.key.priv) };
  }
  prove(index: number): Uint8Array[] { return merkleProof(this.leaves, index); }
}

export function headValid(h: LogHead, network: string, trusted: ReadonlySet<Hex>): boolean {
  if (h.network !== network || !trusted.has(h.attester)) return false;
  if (!Number.isSafeInteger(h.size) || h.size < 0 || !Number.isSafeInteger(h.period) || h.period < 0) return false;
  const { sig, ...rest } = h;
  return verify(sig, headMessage(rest), h.attester);
}

/** Is `openHash` leaf `index` of the log this head commits to? */
export function inLog(h: LogHead, openHash: Uint8Array, index: number, proof: Uint8Array[]): boolean {
  return verifyMerkleProof(hexToBytes(h.root), openHash, index, h.size, proof);
}

/**
 * The verified-human count of `period`: one valid head per trusted attester,
 * summed. Undefined unless EVERY trusted attester's head is present — a
 * missing head is not zero (never render the unmeasured as fact).
 */
export function countFromHeads(heads: readonly LogHead[], network: string, trusted: ReadonlySet<Hex>, period: number): number | undefined {
  const seen = new Map<Hex, number>();
  for (const h of heads) {
    if (h.period !== period || !headValid(h, network, trusted) || seen.has(h.attester)) return undefined;
    seen.set(h.attester, h.size);
  }
  if (seen.size !== trusted.size) return undefined;
  let total = 0;
  for (const s of seen.values()) total += s;
  return total;
}

/** Two heads by one attester for one (period, size) with different roots: self-incriminating, like a forked chain. */
export function headsEquivocate(a: LogHead, b: LogHead, network: string, trusted: ReadonlySet<Hex>): boolean {
  return headValid(a, network, trusted) && headValid(b, network, trusted)
    && a.attester === b.attester && a.period === b.period && a.size === b.size && a.root !== b.root;
}

export interface LogMeasure { size: number; proofHashes: number; proofBytes: number; headBytes: number; verified: boolean }

/** Real logs at each size: proof length, head bytes, and that a proof verifies. */
export function measureLogs(sizes: readonly number[], network = 'testnet'): LogMeasure[] {
  const key = generateKeyPair();
  return sizes.map((size) => {
    const log = new OpenLog(network, key);
    for (let i = 0; i < size; i++) log.append(hash(utf8ToBytes(`open-${i}`)));
    const head = log.head(1);
    const index = size - 1 - Math.floor(size / 3);
    const proof = log.prove(index);
    return { size, proofHashes: proof.length, proofBytes: proof.length * 32, headBytes: headBytes(head), verified: inLog(head, log.leaves[index]!, index, proof) };
  });
}

/** Wall-clock milliseconds to verify `n` signed heads on this machine (MEASURED, machine-dependent). */
export function headVerifyMs(n: number): number {
  const key = generateKeyPair();
  const log = new OpenLog('testnet', key);
  log.append(hash(utf8ToBytes('x')));
  const head = log.head(1);
  const trusted = new Set([key.pub]);
  const t0 = performance.now();
  for (let i = 0; i < n; i++) headValid(head, 'testnet', trusted);
  return (performance.now() - t0) / n;
}

// ── 2. Who counts an open: by judge, or by every signer ────────────────────────

export interface CountingResult { opens: number; byJudge: number; bySigner: number; perAttester: number[] }

/** `opens` opens, each judged by one attester and spot-checked by k − 1 others (the consensus shape since D14). */
export function countingRules(opens: number, attesters: number, k: number, seed = 1): CountingResult {
  const rnd = rng(seed);
  const judged = new Array<number>(attesters).fill(0), signed = new Array<number>(attesters).fill(0);
  for (let i = 0; i < opens; i++) {
    const judge = Math.floor(rnd() * attesters);
    judged[judge]!++; signed[judge]!++;
    const others = new Set<number>();
    while (others.size < k - 1) { const c = Math.floor(rnd() * attesters); if (c !== judge) others.add(c); }
    for (const c of others) signed[c]!++;
  }
  return { opens, byJudge: judged.reduce((a, b) => a + b, 0), bySigner: signed.reduce((a, b) => a + b, 0), perAttester: judged };
}

// ── 3. Inflation: padding a log, and how an audit catches it ───────────────────

/** P(at least one of `samples` uniformly drawn leaves is one of the padded ones), exact. */
export function auditCatchProbability(fakeShare: number, samples: number): number {
  return 1 - Math.pow(1 - fakeShare, samples);
}

/** Monte-Carlo check of the formula: `trials` audits of a log with `fakeShare` invalid leaves. */
export function auditCatchMeasured(fakeShare: number, samples: number, trials: number, seed = 7): number {
  const rnd = rng(seed);
  let caught = 0;
  for (let t = 0; t < trials; t++) {
    for (let s = 0; s < samples; s++) if (rnd() < fakeShare) { caught++; break; }
  }
  return caught / trials;
}

/** The largest padded share that survives `samples` audits with probability ≥ `survive`. */
export function hideableShare(samples: number, survive = 0.5): number {
  return 1 - Math.pow(survive, 1 / samples);
}

// ── 4. Sampling: the active share, with stated error ───────────────────────────

/** Wilson score interval for x successes of n at normal quantile z. */
export function wilson(x: number, n: number, z: number): { lo: number; hi: number; mid: number } {
  if (n === 0) return { lo: 0, hi: 1, mid: 0.5 };
  const p = x / n, z2 = z * z;
  const mid = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  return { lo: Math.max(0, mid - half), hi: Math.min(1, mid + half), mid };
}

/** Sample size for a proportion p known to ± `relErr` × p at quantile z. */
export function sampleForRelativeError(p: number, relErr: number, z: number): number {
  return Math.ceil((z * z * (1 - p)) / (p * relErr * relErr));
}

/** Sample size for a proportion known to ± `margin` absolute, worst case p = ½. */
export function sampleForMargin(margin: number, z: number): number {
  return Math.ceil((z * z) / (4 * margin * margin));
}

/** Coverage of the Wilson interval over `trials` samples of n humans, each active with probability `activeShare`. */
export function wilsonCoverage(activeShare: number, n: number, z: number, trials: number, seed = 11): { coverage: number; meanHalfWidth: number } {
  const rnd = rng(seed);
  let covered = 0, width = 0;
  for (let t = 0; t < trials; t++) {
    let x = 0;
    for (let i = 0; i < n; i++) if (rnd() < activeShare) x++;
    const w = wilson(x, n, z);
    if (w.lo <= activeShare && activeShare <= w.hi) covered++;
    width += (w.hi - w.lo) / 2;
  }
  return { coverage: covered / trials, meanHalfWidth: width / trials };
}

/**
 * The estimator that needs NO index: account ids are uniform hashes, so the
 * accounts whose id starts with a random `bits`-bit prefix are a 2^−bits
 * sample of everyone. Returns the relative error of N̂ = count × 2^bits over
 * `trials` prefixes of a population of `n` (a binomial count per prefix).
 */
export function prefixDensityError(n: number, bits: number, trials: number, seed = 13): { expectedCount: number; rmsRelError: number; predicted: number } {
  const rnd = rng(seed);
  const p = Math.pow(2, -bits);
  let sq = 0;
  for (let t = 0; t < trials; t++) {
    // Binomial(n, p) by geometric skips: one draw per account IN the slice, not per account.
    let count = 0;
    for (let i = Math.floor(Math.log(1 - rnd()) / Math.log(1 - p)); i < n; i += 1 + Math.floor(Math.log(1 - rnd()) / Math.log(1 - p))) count++;
    const est = count / p;
    sq += ((est - n) / n) ** 2;
  }
  return { expectedCount: n * p, rmsRelError: Math.sqrt(sq / trials), predicted: 1 / Math.sqrt(n * p) };
}

/** Prefix bits that leave about `target` accounts in the slice at population `n`. */
export function prefixBitsFor(n: number, target: number): { bits: number; count: number; relError: number } {
  const bits = Math.max(0, Math.floor(Math.log2(n / target)));
  const count = n / Math.pow(2, bits);
  return { bits, count, relError: 1 / Math.sqrt(count) };
}

/** P(every one of `holders` asked about an account withholds it), holders hostile independently with share `hostile`. */
export function withholdAll(hostile: number, holders: number): number {
  return Math.pow(hostile, holders);
}

// ── 5. "Active in the last N days" with no cross-signer clock ──────────────────

export interface ActivityModel {
  /** T2: a block may be dated at most this far past the receiver's clock. */
  futureSkewMs: number;
  /** T6: a cosignature's window. */
  cosignWindowMs: number;
}
export const ACTIVITY_RULES: ActivityModel = { futureSkewMs: 5 * 60_000, cosignWindowMs: 15 * 60_000 };

/**
 * Can an account whose head is dated `headTs` write, at real time `now`, a
 * record that counts as activity inside [from, to)?
 * - `own`: the record is dated by its signer — any timestamp ≥ the head's (T1)
 *   and ≤ now + skew (T2) is valid, so the past is open.
 * - `cosigned`: the record's timestamp must lie in k cosigners' windows, which
 *   they open at their own `now` — so it is about real time.
 */
export function canCountAsActive(kind: 'own' | 'cosigned', headTs: number, now: number, from: number, to: number, m = ACTIVITY_RULES): boolean {
  if (kind === 'own') {
    const earliest = headTs, latest = now + m.futureSkewMs;
    return earliest < to && latest >= from;
  }
  const earliest = Math.max(headTs, now - m.cosignWindowMs), latest = now + m.cosignWindowMs;
  return earliest < to && latest >= from;
}

// ── 6. Sampling a money sum (why the pot cannot be sampled) ────────────────────

/** Relative error of a sample-scaled total of Pareto(alpha) amounts, over `trials` samples of `n`. */
export function sampledSumError(alpha: number, n: number, trials: number, seed = 17): { medianAbsRelError: number; p90AbsRelError: number; maxAbsRelError: number } {
  const rnd = rng(seed);
  const mean = alpha / (alpha - 1);                                     // E[x] for x_min = 1
  const errs: number[] = [];
  for (let t = 0; t < trials; t++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += Math.pow(1 - rnd(), -1 / alpha);
    errs.push(Math.abs(sum / n - mean) / mean);
  }
  errs.sort((a, b) => a - b);
  return { medianAbsRelError: errs[Math.floor(trials / 2)]!, p90AbsRelError: errs[Math.floor(trials * 0.9)]!, maxAbsRelError: errs[trials - 1]! };
}

// ── 7. The candidates at 10⁹ and 10¹⁰ ──────────────────────────────────────────

export interface ScaleInputs {
  humans: number;
  /** MEASURED here: one signed head. */
  headBytes: number;
  /** ASSUMED: years over which the population enrols, and seconds a judge worker spends per enrolment. */
  enrolYears: number;
  judgeSecondsPerOpen: number;
  /** ASSUMED: judge workers per attester (1 per box today, MEASURED 326–345 MB each). */
  workersPerAttester: number;
  /** CODE: shards. ASSUMED: committee signatures a verifier checks per shard. */
  shards: number;
  committeeSigs: number;
  /** MEASURED elsewhere (sim/chain-retention.ts): an open block and a checkpoint block, binary. */
  openBytes: number;
  checkpointBytes: number;
  /** ASSUMED: share of humans with a cosigner-dated record in the window. */
  activeShare: number;
}

export interface CandidateRow {
  candidate: string;
  exact: boolean;
  /** Bytes a light client fetches to learn (and check) the figure once. */
  lightClientBytes: number;
  /** What the heaviest party stores or scans, in bytes or records — its order in N. */
  heaviestParty: string;
  orderInN: 'O(1)' | 'O(attesters)' | 'O(sample)' | 'O(N / shards)' | 'O(N)';
  builtToday: boolean;
  note: string;
}

/** Attesters needed so that enrolment keeps up (DERIVED from the ASSUMED rate and session length). */
export function attestersNeeded(s: Pick<ScaleInputs, 'humans' | 'enrolYears' | 'judgeSecondsPerOpen' | 'workersPerAttester'>): { opensPerSecond: number; attesters: number } {
  const opensPerSecond = s.humans / (s.enrolYears * 365 * 24 * 3600);
  return { opensPerSecond, attesters: Math.max(2, Math.ceil((opensPerSecond * s.judgeSecondsPerOpen) / s.workersPerAttester)) };
}

export function candidates(s: ScaleInputs, sampleN: number): CandidateRow[] {
  const { attesters } = attestersNeeded(s);
  const depth = Math.ceil(Math.log2(s.humans / attesters));
  const evidence = s.openBytes + depth * 32 + s.checkpointBytes;          // one sampled human, shown active
  const perShard = s.humans / s.shards;
  return [
    {
      candidate: 'today: a cosigner counts the opens in its archive', exact: true, lightClientBytes: 0,
      heaviestParty: `each cosigner replays ${s.humans.toExponential(0)} chains`, orderInN: 'O(N)', builtToday: true,
      note: 'the client is told the share; it cannot check the count',
    },
    {
      candidate: 'per-attester open logs, summed (by judge)', exact: true, lightClientBytes: attesters * s.headBytes,
      heaviestParty: `an attester keeps 32 B per open it judged (${((s.humans / attesters) * 32 / 1e9).toFixed(1)} GB)`, orderInN: 'O(attesters)', builtToday: false,
      note: `${attesters} heads; an open is proven in or out with ${depth} hashes`,
    },
    {
      candidate: 'nullifier accumulator (one global set)', exact: true, lightClientBytes: s.headBytes + Math.ceil(Math.log2(s.humans)) * 32,
      heaviestParty: `the set: ${(s.humans * 32 / 1e9).toFixed(0)} GB, one writer order for every open`, orderInN: 'O(N)', builtToday: false,
      note: 'the only candidate that dedups a human across attesters (S6); needs a global serialisation point',
    },
    {
      candidate: 'per-shard counts signed by shard committees', exact: true, lightClientBytes: s.shards * (40 + s.committeeSigs * 97),
      heaviestParty: `a committee validates its shard: ${perShard.toExponential(1)} accounts`, orderInN: 'O(N / shards)', builtToday: false,
      note: 'needs a live validator population (§5); sums money as well as heads',
    },
    {
      candidate: `sample of ${sampleN} from the open logs`, exact: false, lightClientBytes: sampleN * s.activeShare * evidence,
      heaviestParty: `the collector fetches ${sampleN} bounded answers`, orderInN: 'O(sample)', builtToday: false,
      note: 'the only cheap ACTIVE count; an estimate with a stated interval, never a money sum',
    },
    {
      candidate: 'the committee, when one exists', exact: false, lightClientBytes: s.committeeSigs * 97 + 40,
      heaviestParty: 'a committee is a sample of bonded validators, not of humans', orderInN: 'O(1)', builtToday: false,
      note: 'signs an aggregate others computed; counts nothing itself',
    },
  ];
}
