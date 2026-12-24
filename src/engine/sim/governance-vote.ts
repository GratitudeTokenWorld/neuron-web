/**
 * Governance by vote of active verified humans — D30 research. NOTHING HERE
 * IS DECIDED and no production path is changed. (Lucian, 2026-12-20: "50% of
 * all active users … vote on locked down versions or releases that
 * self-replicate or self-deploy on reaching the consensus? with 30 days of
 * voting periods or it fails if 50% + 1 min is not reached and 12 consecutive
 * fails for a proposal with the same hash will never be eligible again.")
 * Write-up: docs/research/2026-12-21/D30-governance.md. Counting: D29,
 * `sim/human-count.ts`.
 *
 * ## Hypotheses and falsifiers
 *
 * - **H-30a** — under "yes ≥ 50 % + 1 of ACTIVE humans", being active and not
 *   voting is exactly a No, and nobody gains by staying away: the rule has no
 *   no-show paradox, unlike a turnout quorum. *Falsified if* some voter can
 *   move the result toward its own side by not voting or by going inactive.
 * - **H-30b** — the bar needs turnout × support > ½ of the active set, which
 *   no measured human or token vote reaches except a high-salience national
 *   referendum; so "active" must be narrow, or delegated, or the bar adaptive.
 *   *Falsified if* a unanimous vote at Swiss-average turnout (45.4 %) passes.
 * - **H-30c** — an adaptive quorum with a floor (Tezos) does not rescue a
 *   low-turnout electorate, and one with no floor ratchets down to whatever
 *   shows up. *Falsified if* the Tezos rule's quorum falls under 20 %, or the
 *   floorless rule's does not follow participation down.
 * - **H-30d** — a tally over a uniform sample of n humans decides a vote
 *   safely only with a margin: pass iff the sampled yes-share of actives is
 *   ≥ ½ + z·½/√n, with z set for the false-pass target AND the seeds an
 *   attacker can try. *Falsified if* the Monte-Carlo false-pass rate at true
 *   support ½ exceeds the exact binomial figure by more than noise.
 * - **H-30e** — "12 fails bar a hash" is dodged by one byte, at no cost; a bar
 *   priced in sponsors (each locked out for twice as long after each failed
 *   proposal it sponsored) makes persistence cost humans. *Falsified if* a
 *   one-byte variant shares its hash, or the sponsor rule lets the same S
 *   humans re-propose every period.
 * - **H-30f** — a ballot costs about one cosigned record (≈ 0.5 KB on the
 *   voter's own chain); the network-wide rate at 10¹⁰ is far under one write
 *   per shard per second. *Falsified if* the ballot record is over 400 B or
 *   the per-shard rate at 50 % turnout exceeds 1 / s.
 * - **H-30g** — a rule change that takes effect on each chain at that chain's
 *   next cosigner-dated checkpoint needs no network-wide clock, but old and
 *   new rules coexist for as long as the slowest active account takes to
 *   checkpoint. *Falsified if* the model's switched share reaches 100 % of
 *   humans in any finite time with dormant accounts present.
 *
 * ## Inputs
 *
 * MEASURED — the cosigned outcome record (the shipping `encodeOutcome`, k = 2),
 * the checkpoint block and its record (`sim/chain-retention.ts`). CODE — k,
 * the 15-min cosign window, 4,096 shards, referee exclusivity (2k > n).
 * LITERATURE (write-up §5 gives sources and says which were re-checked on the web) — Tezos quorum
 * 0.2 + 0.5 × EMA, capped 20–70 %, 80 % supermajority; Cosmos Hub 40 % quorum;
 * DAO turnout 6.3 % mean / 4.3 % median of supply; Italy's 50 % turnout quorum
 * (20.4 % in 2022, 30.6 % in 2025); Swiss federal average 45.4 %. ASSUMED — the
 * activity mix, voting propensity, delegation share, hostile holder share,
 * grind bits. DERIVED — everything at 10⁹ / 10¹⁰.
 */

import { hashHex, utf8ToBytes, bytesToHex, type Hex } from '../core/hash.js';
import { generateKeyPair } from '../core/keys.js';
import { merkleRoot } from '../core/accumulator.js';
import { cosignOutcome, encodeOutcome, OUTCOME_RECALL } from '../core/send-outcome.js';
import { rng } from './human-count.js';

const DAY_S = 24 * 3600;

// ── 1. The pass rule, and what abstaining does ─────────────────────────────────

/** Lucian's rule: yes ≥ ⌊active / 2⌋ + 1. */
export function passesApproval(active: number, yes: number): boolean {
  return yes >= Math.floor(active / 2) + 1;
}

/** The common alternative (Italy's abrogative referendum): turnout ≥ 50 % + 1 of the electorate, and yes > no. */
export function passesTurnoutQuorum(electorate: number, yes: number, no: number): boolean {
  return yes + no >= Math.floor(electorate / 2) + 1 && yes > no;
}

/** Turnout of the active set a proposal needs at a given support among those voting. */
export function requiredTurnout(supportAmongVoters: number): number {
  return supportAmongVoters > 0 ? 0.5 / supportAmongVoters : Infinity;
}

// ── 2. Who is "active" in the last N days (ASSUMED mix) ────────────────────────

/** ASSUMED: how often a verified human writes a cosigner-dated record (mean days between), and what share of humans. */
export interface ActivityClass { name: string; share: number; meanDaysBetween: number }
export const ACTIVITY_MIX: readonly ActivityClass[] = [
  { name: 'daily', share: 0.20, meanDaysBetween: 1 },
  { name: 'weekly', share: 0.25, meanDaysBetween: 7 },
  { name: 'monthly', share: 0.25, meanDaysBetween: 30 },
  { name: 'yearly', share: 0.20, meanDaysBetween: 365 },
  { name: 'dormant', share: 0.10, meanDaysBetween: Infinity },
];

/** Share of all verified humans with a record in an N-day window (Poisson writes per class). */
export function activeShare(windowDays: number, mix: readonly ActivityClass[] = ACTIVITY_MIX): number {
  return mix.reduce((a, c) => a + c.share * (Number.isFinite(c.meanDaysBetween) ? 1 - Math.exp(-windowDays / c.meanDaysBetween) : 0), 0);
}

/** LITERATURE: turnout observed where people or tokens actually vote (share of the eligible base). */
export const OBSERVED_TURNOUT: ReadonlyArray<{ system: string; turnout: number; base: string }> = [
  { system: 'DAOs, median (token supply)', turnout: 0.043, base: 'tokens' },
  { system: 'DAOs, mean (holders)', turnout: 0.063, base: 'holders' },
  { system: 'Italy 2022 referendum', turnout: 0.204, base: 'humans' },
  { system: 'Italy 2025 referendum', turnout: 0.306, base: 'humans' },
  { system: 'Cosmos Hub quorum (bonded stake)', turnout: 0.40, base: 'stake' },
  { system: 'Switzerland, federal votes (avg)', turnout: 0.454, base: 'humans' },
  { system: 'Tezos quorum cap (stake)', turnout: 0.70, base: 'stake' },
];

export interface Projection { windowDays: number; activeShare: number; turnoutOfActive: number; support: number; yesOfActive: number; passes: boolean; yesOfAllHumans: number }

/** Does a vote pass, if `turnoutOfActive` of the active set votes and `support` of those vote yes? */
export function project(windowDays: number, turnoutOfActive: number, support: number, mix: readonly ActivityClass[] = ACTIVITY_MIX): Projection {
  const a = activeShare(windowDays, mix);
  const yesOfActive = turnoutOfActive * support;
  return { windowDays, activeShare: a, turnoutOfActive, support, yesOfActive, passes: yesOfActive > 0.5, yesOfAllHumans: yesOfActive * a };
}

/** Turnout once humans who do not vote themselves are voted for by a delegate they chose (revocable). */
export function turnoutWithDelegation(direct: number, delegatedShareOfRest: number, delegateTurnout: number): number {
  return direct + (1 - direct) * delegatedShareOfRest * delegateTurnout;
}

// ── 3. Adaptive quorum ─────────────────────────────────────────────────────────

/**
 * Tezos (LITERATURE): quorum = 0.2 + 0.5 × EMA; EMA ← 0.8 × EMA + 0.2 ×
 * participation — so it stays inside 20–70 %. `floor` and `slope` generalise
 * it: floor 0 is the floorless rule.
 */
export function adaptiveQuorum(participation: readonly number[], startEma: number, floor = 0.2, slope = 0.5): Array<{ quorum: number; met: boolean; ema: number }> {
  let ema = startEma;
  return participation.map((p) => {
    const quorum = floor + slope * ema;
    const row = { quorum, met: p >= quorum, ema };
    ema = 0.8 * ema + 0.2 * p;
    return row;
  });
}

// ── 4. A sampled tally: margin, and seeds an attacker can try ──────────────────

function logFactorial(n: number): number {
  // Stirling with correction terms; exact enough (< 1e-10 relative) from n = 10, summed below it.
  if (n < 10) { let s = 0; for (let i = 2; i <= n; i++) s += Math.log(i); return s; }
  return n * Math.log(n) - n + 0.5 * Math.log(2 * Math.PI * n) + 1 / (12 * n) - 1 / (360 * n ** 3);
}

/** P(X ≥ kMin) for X ~ Binomial(n, p), summed term by term (no normal approximation; ~1e-8 from Stirling). */
export function binomialTail(n: number, p: number, kMin: number): number {
  if (kMin <= 0) return 1;
  if (kMin > n) return 0;
  const lp = Math.log(p), lq = Math.log(1 - p), lf = logFactorial(n);
  let sum = 0;
  for (let k = kMin; k <= n; k++) sum += Math.exp(lf - logFactorial(k) - logFactorial(n - k) + k * lp + (n - k) * lq);
  return Math.min(1, sum);
}

/** Yes-ballots a sample of `n` active humans must hold to pass at margin quantile z. */
export function sampledThreshold(n: number, z: number): number {
  return Math.ceil(n * (0.5 + (z * 0.5) / Math.sqrt(n)));
}

/** P(the sampled tally passes) at true yes-share of actives `s`, when the attacker may pick the best of 2^grindBits seeds. */
export function sampledPassProbability(s: number, n: number, z: number, grindBits = 0): number {
  const one = binomialTail(n, s, sampledThreshold(n, z));
  return 1 - Math.pow(1 - one, Math.pow(2, grindBits));
}

/** Monte-Carlo of the same thing (small n): draws the sample 2^grindBits times and keeps the best. */
export function sampledPassMeasured(s: number, n: number, z: number, grindBits: number, trials: number, seed = 3): number {
  const rnd = rng(seed);
  const need = sampledThreshold(n, z);
  let passed = 0;
  for (let t = 0; t < trials; t++) {
    let best = 0;
    for (let g = 0; g < 2 ** grindBits; g++) {
      let yes = 0;
      for (let i = 0; i < n; i++) if (rnd() < s) yes++;
      if (yes > best) best = yes;
    }
    if (best >= need) passed++;
  }
  return passed / trials;
}

/** Smallest z (to 0.01) keeping the false-pass rate at true support exactly ½ under `target`, with grinding. */
export function marginQuantile(n: number, target: number, grindBits: number): number {
  for (let z = 0; z <= 12; z = Math.round((z + 0.01) * 100) / 100) {
    if (sampledPassProbability(0.5, n, z, grindBits) <= target) return z;
  }
  return 12;
}

/** True yes-share of actives at which the sampled tally passes with probability ≥ `power` (to 0.0005). */
export function supportToPass(n: number, z: number, power = 0.99): number {
  for (let s = 0.5; s <= 1; s += 0.0005) if (sampledPassProbability(s, n, z) >= power) return s;
  return 1;
}

/** Share of non-Yes active evidence that must be hidden to turn a true yes-share into `target`. */
export function withholdingNeeded(trueYesShare: number, target: number): number {
  if (trueYesShare >= target) return 0;
  // yes / (yes + rest × (1 − w)) = target
  return 1 - (trueYesShare * (1 - target)) / (target * (1 - trueYesShare));
}

/** Hostile share of holders at which every one of an account's k holders is hostile with probability w. */
export function hostileShareFor(w: number, holders: number): number {
  return Math.pow(w, 1 / holders);
}

// ── 5. The 12-fail bar, and a bar priced in sponsors ───────────────────────────

/** Lucian's rule as stated: a hash that failed `limit` times in a row is never eligible again. */
export class HashFailBar {
  private readonly fails = new Map<Hex, number>();
  constructor(readonly limit = 12) {}
  eligible(releaseHash: Hex): boolean { return (this.fails.get(releaseHash) ?? 0) < this.limit; }
  record(releaseHash: Hex, passed: boolean): void {
    if (passed) this.fails.delete(releaseHash); else this.fails.set(releaseHash, (this.fails.get(releaseHash) ?? 0) + 1);
  }
  /** Entries kept: one per hash ever failed — a keyed structure with no remover (the scale invariant's second half). */
  get size(): number { return this.fails.size; }
}

/**
 * A sponsor rule: a proposal enters a vote with `sponsors` verified humans;
 * each human sponsors one live proposal at a time, and after its j-th failed
 * sponsorship is locked out for 2^j periods. Distinct humans needed to put a
 * proposal (any bytes) to the vote in each of `periods` consecutive periods.
 */
export function sponsorsNeeded(periods: number, sponsors: number): number {
  const humans: Array<{ free: number; fails: number }> = [];
  for (let t = 0; t < periods; t++) {
    let got = 0;
    for (const h of humans) {
      if (got === sponsors) break;
      if (h.free <= t) { h.fails++; h.free = t + 1 + 2 ** h.fails; got++; }
    }
    while (got < sponsors) { humans.push({ free: t + 1 + 2, fails: 1 }); got++; }
  }
  return humans.length;
}

// ── 6. What a release hash covers ──────────────────────────────────────────────

export interface ReleaseManifest {
  network: string;
  /** Hash of the source tree at the tagged commit. */
  sourceTree: Hex;
  /** Hash of the dependency lockfile and of the pinned toolchain (compiler, bundler, base image). */
  lockfile: Hex;
  toolchain: Hex;
  /** Built artefacts by path: what a node actually installs, each a content hash. */
  artefacts: ReadonlyArray<{ path: string; sha256: Hex }>;
  /** The baked attester set this release ships (a change of it IS a release). */
  attesterSet: Hex;
  /** The release this one replaces: a vote is on a transition, and a rollback is a new release naming it. */
  previous: Hex;
}

/** One hash over everything a voter is approving; entries are sorted so the manifest has one encoding. */
export function releaseHash(m: ReleaseManifest): Hex {
  const leaves = [
    `network:${m.network}`, `source:${m.sourceTree}`, `lockfile:${m.lockfile}`, `toolchain:${m.toolchain}`,
    `attesters:${m.attesterSet}`, `previous:${m.previous}`,
    ...[...m.artefacts].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((a) => `artefact:${a.path}:${a.sha256}`),
  ].map((s) => utf8ToBytes(s));
  return bytesToHex(merkleRoot(leaves));
}

// ── 7. Bytes and rates ─────────────────────────────────────────────────────────

/** MEASURED: a k-cosigned outcome record as the shipping codec writes it; a ballot record is DERIVED from it. */
export function measureBallot(k = 2): { outcomeBytes: number; ballotRecordBytes: number } {
  const statement = { network: 'testnet', sendHash: hashHex(utf8ToBytes('proposal')), kind: OUTCOME_RECALL } as const;
  const ts = Date.UTC(2026, 11, 21);
  const cosigs = Array.from({ length: k }, () => cosignOutcome(statement, generateKeyPair(), ts));
  const outcomeBytes = encodeOutcome({ statement, cosigs }).length;
  // A ballot statement = the outcome's (version, network, 32-byte hash, kind) + the voter (33 B) + the choice (1 B).
  return { outcomeBytes, ballotRecordBytes: outcomeBytes + 33 + 1 };
}

export interface TallyCost {
  humans: number;
  ballots: number;
  /** Bytes of vote blocks written, network-wide, each on its voter's own chain. */
  ballotBytesTotal: number;
  ballotsPerSecond: number;
  ballotsPerShardPerSecond: number;
  /** Cosign requests per second this adds to the cosigners over the window (k each). */
  cosignPerSecond: number;
  /** Exact tally: one signed subtotal per shard, each with `committeeSigs` signatures. */
  exactCertificateBytes: number;
  /** Sampled tally: `sample` slots, the active ones carrying evidence. */
  sampledCertificateBytes: number;
  /** A phone's spot check of the sampled certificate: `spot` slots. */
  phoneSpotCheckBytes: number;
}

export function tallyCost(a: {
  humans: number; activeShare: number; turnoutOfActive: number; windowDays: number; voteBlockBytes: number; k: number;
  shards: number; committeeSigs: number; sample: number; evidenceBytes: number; spot: number;
}): TallyCost {
  const ballots = a.humans * a.activeShare * a.turnoutOfActive;
  const perSecond = ballots / (a.windowDays * DAY_S);
  return {
    humans: a.humans, ballots, ballotBytesTotal: ballots * a.voteBlockBytes, ballotsPerSecond: perSecond,
    ballotsPerShardPerSecond: perSecond / a.shards, cosignPerSecond: perSecond * a.k,
    exactCertificateBytes: a.shards * (48 + a.committeeSigs * 97),
    sampledCertificateBytes: a.sample * a.activeShare * a.evidenceBytes,
    phoneSpotCheckBytes: a.spot * a.evidenceBytes,
  };
}

// ── 8. Activation with no network clock ────────────────────────────────────────

/** Share of all humans whose chain has passed its switch point (its next checkpoint) `days` after activation. */
export function switchedShare(days: number, mix: readonly ActivityClass[] = ACTIVITY_MIX): number {
  return activeShare(days, mix);
}

/** Days until `target` of the humans who write at all have switched. */
export function daysToSwitch(target: number, mix: readonly ActivityClass[] = ACTIVITY_MIX): number {
  const live = mix.filter((c) => Number.isFinite(c.meanDaysBetween));
  const total = live.reduce((a, c) => a + c.share, 0);
  for (let d = 1; d <= 36_500; d++) if (activeShare(d, live) / total >= target) return d;
  return Infinity;
}

// ── 9. The attester set votes itself in ────────────────────────────────────────

/**
 * A captured attester set mints invented humans at `opensPerDay` and votes
 * them. Days until they are a majority of the electorate when ballots count
 * only from accounts opened `ageFloorDays` before the vote opened.
 */
export function captureDays(realActive: number, opensPerDay: number, ageFloorDays: number): number {
  return Math.ceil((realActive + 1) / opensPerDay) + ageFloorDays;
}
