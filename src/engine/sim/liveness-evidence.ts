import { CustodyLiveness } from '../content/custody-sampling.js';
import {
  CustodySignals, planRepair, REDUNDANCY_TARGET, MIN_REPLICAS, RELEASE_AT, RELEASE_HYSTERESIS,
} from '../content/custody.js';
import { MAX_OFFLINE_MS, ProviderLedger, type StorageProviderState } from '../content/provider-ledger.js';
import { selectDiscoveryBlocks } from '../content/provider-discovery.js';
import type { Block } from '../core/block.js';
import { isWellFormedFileRecord, payloadFor, type FileRecord } from '../content/file-index.js';
import { MAX_FUTURE_SKEW_MS } from '../core/timestamps.js';

/**
 * Stream C — whose testimony may keep a replica alive, and how far a
 * self-reported clock may be believed. (Research, 2026-09-26. Nothing in here
 * is shipping policy: the SHIPPING rules are imported and driven; the
 * alternatives are labelled PROPOSED and live only in this file.)
 *
 * ## Q3 — whose receipts count
 *
 * `StorageManager.handleReceipt` believes any validly-SIGNED `StorageReceipt`
 * naming a CID the node tracks: it adds the named provider to the confirmed
 * holders, calls `CustodyLiveness.record(provider, true)` (lease renewed,
 * failure streak zeroed) and `CustodySignals.recordSuccess` (per-CID eviction
 * streak zeroed). The signer can be any key, and a key costs nothing.
 *
 * **Hypothesis H3a (laundering).** An attacker who gossips one success receipt
 * per fake provider per spot-check interval keeps providers that hold NOTHING
 * counted as live holders indefinitely; `planRepair` therefore sees the target
 * met and places no honest replacement, and real replicas decay by honest
 * departure alone until the object is lost — with the owner's counted-live
 * figure never dropping. **Falsifier:** under the attack the shipping rules
 * lose no more objects than the no-attack control, or the counted figure
 * drops below target (i.e. the owner would notice).
 *
 * **Hypothesis H3b (the fix).** If liveness and eviction streaks are fed ONLY
 * by the owner's own observations (its spot checks, its reads, its custody
 * proofs), the same attack loses no more than the control, and every fake is
 * uncounted within `FAILURES_BEFORE_EVICTION` spot checks. **Falsifier:** any
 * object lost that the control keeps, or a fake counted for longer than that.
 *
 * **Hypothesis H3c (handoff race).** With the shipping handoff
 * (`MIN_REPLICAS` = 2 live holders, then `proveCustody` fetches from them)
 * an attacker who fetches the bytes and vouches for two fake domains of her
 * own before any honest target finishes makes the publisher delete its only
 * copy, and the file is gone once she drops hers. The probability is a race
 * between sub-second latencies we have NOT measured, so it is reported as a
 * sweep, never as one number.
 *
 * ## Q8 — timestamps
 *
 * **Hypothesis H8a.** A future-dated `storage-register` grants a stranger's
 * joining grace for (future offset + `MAX_OFFLINE_MS`), unbounded, because no
 * rule anywhere bounds a block timestamp. **Falsifier:** the shipping
 * `ProviderLedger.isLive` returns false for a never-observed provider once
 * `MAX_OFFLINE_MS` of real time has passed since first sight.
 *
 * **Hypothesis H8b.** The relay's discovery page (`selectDiscoveryBlocks`,
 * newest `timestamp` first, bounded by `limit`) can be filled entirely by
 * future-dated registrations, so every client asking that relay sees only the
 * attacker's providers. **Falsifier:** an honest provider survives in the page.
 *
 * ## Inputs
 *
 * | input | value | kind |
 * |---|---|---|
 * | tick = one owner spot-check interval | 1 h | DERIVED: `spotCheckBaseMs` = epoch/24 at population ≤ 100 (storage-manager.ts); scales to 6 h at 3,600 providers |
 * | lease | `MAX_OFFLINE_MS` (12 h) | MEASURED (imported) |
 * | eviction streak | `FAILURES_BEFORE_EVICTION` (2) | MEASURED (imported, via CustodySignals) |
 * | redundancy target | `REDUNDANCY_TARGET` (10) | MEASURED (imported) |
 * | temporary churn / rejoin | 2 %/h, 10 %/h | ASSUMED — the figures `repair.test.ts` uses |
 * | permanent departure | 0.05–0.5 %/h | ASSUMED and swept; no telemetry exists |
 * | attacker's fake domains | 10 | ASSUMED; costs one key + one random `deviceId` each |
 * | handoff latencies | swept | ASSUMED; never measured |
 *
 * ## Findings (2026-09-26; 40 objects, 120 honest nodes, 90 days, seed 7)
 *
 * | departure/h | control lost | attack, TODAY lost (first loss) | attack, own-observation lost |
 * |---|---|---|---|
 * | 0.05 % | 0 | 0 (none in 90 d; derived 1.7 %/object) | 0 |
 * | 0.1 %  | 0 | 13 (day 45) | 0 |
 * | 0.2 %  | 0 | 34 (day 19) | 0 |
 * | 0.5 %  | 0 | 40 (day 8)  | 0 |
 *
 * Under attack with today's rule repair placed ZERO honest replicas in every
 * run and the owner's counted-live figure never fell below 10 (it read ~9.8
 * phantoms per object) — "time to detect" is never. The attack fails if the
 * refresh is slower than the eviction streak (cadence 2–3 spot checks: 0
 * lost), but the attacker SEES each probe arrive at her fake, so she can
 * answer every one. Handoff race (today): loss 100 % when she finishes before
 * every honest target, 63 % on a level race, 4 % when she is 1 s behind
 * (4.5 s honest spread, 200 ms overhead) — a sweep, not a number.
 * Timestamps: a register dated a year ahead is live-unobserved for a year and
 * 12 h; 20 future-dated registrations take 20/20 relay discovery slots; and a
 * tombstone signed by ANY key withdraws another owner's CID, permanently if
 * future-dated (file-index.ts → verifiedWithdrawals).
 */

// ── Deterministic PRNG (same generator as repair.ts) ─────────────────────────

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HOUR = 60 * 60 * 1000;

// ══ Q3 — receipt laundering against the shipping repair loop ═════════════════

/**
 * Which evidence may renew a lease and clear an eviction streak.
 *
 * - `any-signed-receipt` — TODAY (storage-manager.ts → handleReceipt).
 * - `own-observation` — PROPOSED: only this node's own spot checks, reads and
 *   custody proofs; a foreign receipt may at most nominate a holder to probe.
 * - `k-distinct-observers` — PROPOSED alternative: a foreign success counts
 *   only when `k` distinct observer identities vouch. Its security is exactly
 *   the price of `k` identities, which is why `attackerObserverIds` exists.
 */
export type EvidencePolicy = 'any-signed-receipt' | 'own-observation' | 'k-distinct-observers';

export interface LaunderingConfig {
  objects: number;
  honestFleet: number;
  /** Is Mallory attacking at all? `false` is the control. */
  attack: boolean;
  policy: EvidencePolicy;
  /** Fake provider domains Mallory runs (hold nothing, answer nothing). */
  sybils?: number;
  /** Mallory gossips one success receipt per (fake, cid) every this many spot checks. */
  receiptEveryTicks?: number;
  /** For `k-distinct-observers`. */
  observersK?: number;
  /** Distinct observer identities Mallory controls. Free keys ⇒ Infinity. */
  attackerObserverIds?: number;
  churnPerTick?: number;
  rejoinPerTick?: number;
  /** Per-tick probability an honest node leaves FOREVER, taking its bytes. */
  departPerTick: number;
  ticks: number;
  seed?: number;
}

export interface LaunderingResult {
  /** Objects whose last physical honest copy is gone (owner copy already released). */
  lost: number;
  /** Tick of the first loss, or -1. */
  firstLossTick: number;
  /** Lowest counted-live holder figure the OWNER saw for any object, any tick. */
  minCountedLive: number;
  /** Mean over objects/ticks of (counted live − real honest live holders). */
  meanPhantom: number;
  /** Longest run of consecutive ticks any fake stayed counted as a live holder. */
  longestFakeCountedTicks: number;
  /** Honest placements repair made. */
  honestPlacements: number;
}

/**
 * One owner, `objects` CIDs already handed off (the publisher copy released —
 * the steady state `releasePublisherCopy` aims for), each starting at
 * `REDUNDANCY_TARGET` honest holders.
 *
 * The owner's own state is the SHIPPING classes: one `CustodyLiveness` and one
 * `CustodySignals`, driven exactly as `runSpotChecks` and `handleReceipt`
 * drive them. Repair and release are the shipping `planRepair`.
 */
export function runLaunderingScenario(cfg: LaunderingConfig): LaunderingResult {
  const {
    objects, honestFleet, attack, policy, departPerTick, ticks,
    sybils = 10, receiptEveryTicks = 1, observersK = 3,
    attackerObserverIds = Number.POSITIVE_INFINITY,
    churnPerTick = 0.02, rejoinPerTick = 0.10, seed = 1,
  } = cfg;
  const rand = rng(seed);
  const target = REDUNDANCY_TARGET;

  const liveness = new CustodyLiveness();
  const signals = new CustodySignals();
  /** Active honest nodes. A departure is replaced by a fresh, empty node (steady fleet size). */
  const honest = Array.from({ length: honestFleet }, (_, i) => `h${i}`);
  let nextId = honestFleet;
  const fakes = Array.from({ length: sybils }, (_, i) => `m${i}`);
  const online = new Map<string, boolean>(honest.map(h => [h, true]));
  const departed = new Set<string>();
  /** honest node → objects it physically holds (leased or spare). */
  const held = new Map<string, Set<number>>(honest.map(h => [h, new Set()]));
  /** object → the owner's confirmedProviders (insertion-ordered, like the Set it models). */
  const confirmed: Set<string>[] = Array.from({ length: objects }, () => new Set());
  const fakeRun = new Map<string, number>();

  const cid = (o: number) => `cid${o}`;
  const isLive = (p: string, now: number) => liveness.isLive(p, now, MAX_OFFLINE_MS);

  // Initial handoff: round-robin honest holders, each observed once by the owner.
  for (let o = 0; o < objects; o++) {
    for (let k = 0; k < target; k++) {
      const h = honest[(o * target + k) % honestFleet]!;
      confirmed[o]!.add(h);
      held.get(h)!.add(o);
      liveness.record(h, true, 0);
    }
  }

  /** Does Mallory's receipt count under this policy? */
  const foreignReceiptCounts = policy === 'any-signed-receipt'
    || (policy === 'k-distinct-observers' && attackerObserverIds >= observersK);

  const lostAt = new Map<number, number>();
  let minCounted = Number.POSITIVE_INFINITY;
  let phantomSum = 0;
  let phantomN = 0;
  let longestFake = 0;
  let placements = 0;

  for (let t = 1; t <= ticks; t++) {
    const now = t * HOUR;

    // 1 — honest churn: temporary outages plus permanent departure.
    for (let i = 0; i < honest.length; i++) {
      const h = honest[i]!;
      if (rand() < departPerTick) {
        departed.add(h); held.get(h)!.clear(); online.set(h, false);
        const fresh = `h${nextId++}`;                // a newcomer takes the slot, holding nothing
        honest[i] = fresh; online.set(fresh, true); held.set(fresh, new Set());
        continue;
      }
      if (online.get(h)) { if (rand() < churnPerTick) online.set(h, false); }
      else if (rand() < rejoinPerTick) online.set(h, true);   // keeps its bytes (planRejoin reversal)
    }
    const serves = (p: string, o: number) =>
      p.startsWith('h') && !departed.has(p) && online.get(p) === true && held.get(p)?.has(o) === true;

    // 2 — the owner's spot checks, exactly as runSpotChecks treats a CONFIRMED holder.
    for (let o = 0; o < objects; o++) {
      for (const p of [...confirmed[o]!]) {
        if (serves(p, o)) {
          signals.recordSuccess(cid(o), p);
          liveness.record(p, true, now);
        } else {
          signals.recordFailure(cid(o), p);
          liveness.record(p, false, now);
          if (signals.shouldEvict(cid(o), p)) confirmed[o]!.delete(p);
        }
      }
    }

    // 3 — Mallory. She keeps each CID's counted-live figure at the target (not
    // above target + hysteresis, or `release` would start shedding her fakes),
    // and refreshes every fake she has placed. Under `own-observation` her
    // receipts may only NOMINATE; a nominee counts after the owner's own probe
    // succeeds, which a fake never does — so they change nothing.
    if (attack && foreignReceiptCounts && t % receiptEveryTicks === 0) {
      for (let o = 0; o < objects; o++) {
        const set = confirmed[o]!;
        const liveNow = () => [...set].filter(p => isLive(p, now)).length;
        for (const f of fakes) {
          if (set.has(f)) {
            // handleReceipt: confirmedProviders.add + recordSuccess + liveness.record(true)
            signals.recordSuccess(cid(o), f);
            liveness.record(f, true, now);
          } else if (liveNow() < target) {
            set.add(f);
            signals.recordSuccess(cid(o), f);
            liveness.record(f, true, now);
          }
        }
      }
    }

    // 4 — repair and release, the shipping planRepair. A placement needs a
    // SOURCE: some honest node still holding the bytes and online. The owner
    // released its copy at handoff, so it is not one.
    for (let o = 0; o < objects; o++) {
      const set = confirmed[o]!;
      const source = honest.some(h => serves(h, o));
      const candidates = honest.filter(h =>
        !departed.has(h) && online.get(h) === true && !set.has(h));
      // shuffle a little so placement is not index-ordered
      for (let i = candidates.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!];
      }
      const plan = planRepair({ holders: set, isLive: p => isLive(p, now), candidates, target });
      for (const gone of plan.drop) set.delete(gone);
      if (plan.live >= target) {
        for (const r of plan.release) set.delete(r);
      } else if (source) {
        for (const add of plan.add) {
          set.add(add);
          held.get(add)!.add(o);
          // The placement's own receipt is the owner fetching the root from the
          // new holder — its own observation under every policy.
          liveness.record(add, true, now);
          signals.recordSuccess(cid(o), add);
          placements++;
        }
      }
    }

    // 5 — measure the stock against what the owner believes.
    for (let o = 0; o < objects; o++) {
      const set = confirmed[o]!;
      const counted = [...set].filter(p => isLive(p, now)).length;
      const realLive = [...set].filter(p => p.startsWith('h') && isLive(p, now) && serves(p, o)).length;
      if (counted < minCounted) minCounted = counted;
      phantomSum += counted - realLive;
      phantomN++;
      const physical = honest.some(h => held.get(h)!.has(o));
      if (!physical && !lostAt.has(o)) lostAt.set(o, t);
    }
    for (const f of fakes) {
      const countedSomewhere = confirmed.some(s => s.has(f)) && isLive(f, now);
      const run = countedSomewhere ? (fakeRun.get(f) ?? 0) + 1 : 0;
      fakeRun.set(f, run);
      if (run > longestFake) longestFake = run;
    }
  }

  return {
    lost: lostAt.size,
    firstLossTick: lostAt.size ? Math.min(...lostAt.values()) : -1,
    minCountedLive: minCounted,
    meanPhantom: phantomN ? phantomSum / phantomN : 0,
    longestFakeCountedTicks: longestFake,
    honestPlacements: placements,
  };
}

/**
 * Closed-form cross-check for the attacked case. With repair fully suppressed
 * the only thing removing copies is honest departure, so an object with `k`
 * independent physical holders is lost by time `t` with probability
 * (1 − e^(−d·t))^k. DERIVED from the departure rate alone; if the scenario
 * disagrees with it, the scenario is modelling something else.
 */
export function suppressedRepairLossProbability(departPerTick: number, ticks: number, k = REDUNDANCY_TARGET): number {
  return Math.pow(1 - Math.exp(-departPerTick * ticks), k);
}

// ══ Q3 — the handoff race ════════════════════════════════════════════════════

/**
 * Which holders may complete the publish handoff.
 *
 * - `today` — any holder named by a validly-signed receipt, then
 *   `proveCustody` fetches the root from each live one (storage-manager.ts →
 *   releasePublisherCopy). Mallory's fakes DO serve at that moment — she
 *   fetched the bytes like anyone else — so the proof passes.
 * - `assigned-only` — PROPOSED: only providers the owner itself put in the
 *   CacheRequest's `targetProviders` may count. Mallory is then in the race
 *   only for slots she won through ordinary weighted selection.
 * - `assigned-margin` — PROPOSED: assigned-only AND release waits for
 *   `releaseAt` proven assigned domains instead of `MIN_REPLICAS`.
 */
export type HandoffPolicy = 'today' | 'assigned-only' | 'assigned-margin';

export interface HandoffRaceConfig {
  policy: HandoffPolicy;
  /** Targets the owner selects (`selectProviders(target)`). */
  targets?: number;
  /** Honest completion times are uniform on [0, spreadMs] after the first possible finish. ASSUMED. */
  honestSpreadMs: number;
  /** Mallory's completion, relative to the same origin. Negative = she is faster than any honest node could be. */
  malloryOffsetMs: number;
  /** Receipt gossip + proveCustody round-trip before the owner deletes. ASSUMED. */
  releaseOverheadMs: number;
  /** Mallory's share of selection weight per slot (assigned policies only). ASSUMED. */
  malloryWeightShare?: number;
  /** Proven assigned domains required before release (`assigned-margin`). */
  releaseAt?: number;
  trials: number;
  seed?: number;
}

export interface HandoffRaceResult {
  /** Fraction of publishes where the owner deleted while no honest holder had finished. */
  lossProbability: number;
  /** Mean honest holders physically complete at the moment of release (given release happened). */
  meanHonestAtRelease: number;
}

/**
 * Monte Carlo of one publish. Loss = the owner releases while zero honest
 * holders have the bytes; honest transfers still in flight abort with the
 * owner's copy (CacheRequest fallbacks name only confirmed holders, which are
 * Mallory's), and Mallory then drops hers.
 */
export function runHandoffRace(cfg: HandoffRaceConfig): HandoffRaceResult {
  const {
    policy, targets = REDUNDANCY_TARGET, honestSpreadMs, malloryOffsetMs,
    releaseOverheadMs, malloryWeightShare = 0.1, trials, seed = 1,
  } = cfg;
  // `today` is the rule as measured on 2026-09-26 (MIN_REPLICAS); D6 built `assigned-margin`.
  const need = policy === 'assigned-margin' ? (cfg.releaseAt ?? RELEASE_AT) : MIN_REPLICAS;
  const rand = rng(seed);
  let losses = 0;
  let honestAtReleaseSum = 0;
  let releases = 0;

  for (let i = 0; i < trials; i++) {
    // Who holds each assigned slot, and when each finishes.
    const honestTimes: number[] = [];
    let mallorySlots = 0;
    for (let s = 0; s < targets; s++) {
      const hers = policy !== 'today' && rand() < malloryWeightShare;
      if (hers) mallorySlots++;
      else honestTimes.push(rand() * honestSpreadMs);
    }
    // Under `today` Mallory vouches for as many fake domains as she likes.
    const malloryCount = policy === 'today' ? Number.POSITIVE_INFINITY : mallorySlots;
    // Proven holders over time: Mallory's all at malloryOffsetMs; honest at their times.
    const events: { at: number; hers: boolean }[] = honestTimes.map(at => ({ at, hers: false }));
    const mCount = Math.min(malloryCount, need);
    for (let k = 0; k < mCount; k++) events.push({ at: malloryOffsetMs, hers: true });
    events.sort((a, b) => a.at - b.at);
    if (events.length < need) continue;            // never releases: bytes kept
    const releaseAt = events[need - 1]!.at + releaseOverheadMs;
    releases++;
    const honestDone = honestTimes.filter(t => t <= releaseAt).length;
    honestAtReleaseSum += honestDone;
    if (honestDone === 0) losses++;
  }
  return {
    lossProbability: losses / trials,
    meanHonestAtRelease: releases ? honestAtReleaseSum / releases : 0,
  };
}

/**
 * Closed form for `today`, as a cross-check on the Monte Carlo: with `n`
 * honest completions i.i.d. uniform on [0, S], loss iff all of them land after
 * x = malloryOffset + overhead, probability (1 − x/S)^n (clamped).
 */
export function handoffLossClosedForm(n: number, spreadMs: number, malloryOffsetMs: number, overheadMs: number): number {
  const x = malloryOffsetMs + overheadMs;
  if (x <= 0) return 1;
  if (x >= spreadMs) return 0;
  return Math.pow(1 - x / spreadMs, n);
}

// ══ Q3 — failure receipts against an honest provider (score poisoning) ══════

/**
 * What `handleReceipt` does with third-party receipts about a provider: its
 * rolling list feeds `spotCheckPassRate` and `avgLatencyMs`, and
 * `ProviderLedger.updateScore` turns those into the selection weight.
 *
 * Failure receipts do NOT touch liveness (verified: `handleReceipt` records
 * liveness only on `success`, and only `runSpotChecks` records a failure). So
 * "mark an honest provider dead" through gossip cannot uncount a replica today.
 * What it can move is the score — and only when something recomputes it
 * (today: the next `applyRegister`). Returned so the latent effect is a number.
 */
export function poisonedScore(args: { honestSuccesses: number; forgedFailures: number; forgedLatencyMs?: number }): number {
  const total = args.honestSuccesses + args.forgedFailures;
  const p: StorageProviderState = {
    pub: 'victim', deviceId: '', registeredAt: 0, capacityGB: 10, lastActualStoredBytes: 0,
    avgLatencyMs: args.forgedLatencyMs ?? 0,
    spotCheckPassRate: total > 0 ? args.honestSuccesses / total : 1,
    score: 1,
  };
  new ProviderLedger().updateScore(p);
  return p.score;
}

// ══ Q8 — what a lying timestamp buys, on the shipping code ═════════════════

/**
 * Is a never-observed discovered provider live, `probeAfterMs` after the
 * observer first learns of it, if its register claims `registeredAt`?
 * Drives the SHIPPING `ProviderLedger` (`setDiscovered` → `isLive`).
 */
export function discoveredLiveAt(args: { firstSightAt: number; claimedRegisteredAt: number; probeAfterMs: number }): boolean {
  const ledger = new ProviderLedger();
  ledger.setDiscovered([{
    pub: 'p', deviceId: '', registeredAt: args.claimedRegisteredAt, capacityGB: 10,
    lastActualStoredBytes: 0, avgLatencyMs: 0, spotCheckPassRate: 1, score: 0.5, discovered: true,
  }]);
  return ledger.isLive('p', args.firstSightAt + args.probeAfterMs);
}

/**
 * Longest grace (ms after first sight) the shipping code grants a never-
 * observed provider claiming `futureOffsetMs`. Found by bisection on
 * `discoveredLiveAt`, so it measures the code rather than restating it.
 */
export function measuredGraceMs(futureOffsetMs: number, firstSightAt = 1_000_000_000_000): number {
  const live = (d: number) => discoveredLiveAt({
    firstSightAt, claimedRegisteredAt: firstSightAt + futureOffsetMs, probeAfterMs: d,
  });
  if (!live(0)) return 0;
  let lo = 0;
  let hi = MAX_OFFLINE_MS;
  while (live(hi)) hi *= 2;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (live(mid)) lo = mid; else hi = mid;
  }
  return lo;
}

/**
 * How many of the relay's discovery slots does a future-dating attacker take?
 * Drives the SHIPPING `selectDiscoveryBlocks` (relay-side ranking).
 */
export function discoveryPageCapture(args: {
  honest: number; attackers: number; limit: number; now: number; attackerFutureMs: number;
  /** PROPOSED ranking instead of the shipping one, with the asker's salt. */
  proposedSalt?: string;
}): { attackerSlots: number; honestSlots: number } {
  const blocks: Block[] = [];
  const mk = (id: string, ts: number, index: number): Block => ({
    accountId: id, index, type: 'storage-register', previousHash: '', shard: 0, timestamp: ts,
    balance: 0n, storage: { capacityGB: 10 }, accumulatorRoot: '', hash: `${id}:${index}`, signature: '',
  } as unknown as Block);
  // Honest providers registered over the past month.
  for (let i = 0; i < args.honest; i++) blocks.push(mk(`h${i}`, args.now - (i + 1) * HOUR, 1));
  for (let i = 0; i < args.attackers; i++) blocks.push(mk(`m${i}`, args.now + args.attackerFutureMs, 1));
  const page = args.proposedSalt !== undefined
    ? sampleDiscovery(blocks, args.limit, args.proposedSalt)
    : selectDiscoveryBlocks(blocks, args.limit, args.now);
  const attackerSlots = page.filter(b => b.type === 'storage-register' && b.accountId.startsWith('m')).length;
  return { attackerSlots, honestSlots: page.length - attackerSlots };
}

// ══ Q8 — the PROPOSED timestamp rule, as pure functions ══════════════════════

/**
 * The one bound, shared by blocks and every signed off-chain message — built
 * 2026-12-19 (D1) in core/timestamps.ts, re-exported so this model measures
 * the shipping figure.
 */
export { MAX_FUTURE_SKEW_MS };

/** PROPOSED T1 — consensus, deterministic: timestamps never run backwards within one chain. */
export function monotoneOk(ts: number, parentTs: number | undefined): boolean {
  return parentTs === undefined || ts >= parentTs;
}

/**
 * PROPOSED T2 — ADMISSION at first sight (gossip receipt, archive ingest,
 * backfill), never inside `validate()`: a block dated beyond the receiver's
 * clock + skew is DEFERRED (not stored, not marked invalid, never an
 * equivocation). Replay-safe because it is one-sided: `now` only grows, so a
 * block admitted once is admissible at every later replay. A "not older than"
 * check would be the opposite — it would reject valid history at reload.
 */
export function admitNow(ts: number, localNow: number, skewMs = MAX_FUTURE_SKEW_MS): 'admit' | 'defer' {
  return ts <= localNow + skewMs ? 'admit' : 'defer';
}

/**
 * PROPOSED T4 — grace for a stranger's provider runs from the EARLIER of what
 * it claims and when this observer first saw it. Future-dating then buys
 * nothing; backdating only shortens its own grace.
 */
export function graceStartAt(claimedTs: number, firstSeenLocal: number): number {
  return Math.min(claimedTs, firstSeenLocal);
}

/**
 * Honest-clock cost of T2: the fraction of honest authors whose fresh blocks
 * would be DEFERRED at a receiver with a correct clock, from a mixture of
 * clock offsets. Every mixture is ASSUMED — the only measurement we have is
 * this workstation (+9 to +11 ms vs two NTP pools, 2026-09-26, n = 1 host).
 */
export function deferredFraction(
  mixture: ReadonlyArray<{ share: number; aheadMs: number }>,
  skewMs = MAX_FUTURE_SKEW_MS,
): number {
  let f = 0;
  for (const m of mixture) if (m.aheadMs > skewMs) f += m.share;
  return f;
}

/** Most an attacker can gain from future-dating under T1+T2: the skew itself. */
export function maxFutureGainMs(skewMs = MAX_FUTURE_SKEW_MS): number {
  return skewMs;
}

/**
 * PROPOSED T3 applied to withdrawals: "newest wins" may only order ONE
 * signer's own records. A holder deletes a CID only on a tombstone signed by
 * the uploader recorded in its OWN cached metadata (what `handleDeleteRequest`
 * already checks), and keeps the bytes when it has no such record — keeping is
 * the safe failure. Contrast the shipping `verifiedWithdrawals`, which folds
 * newest-per-CID across every signer.
 */
export function ownerBoundWithdrawals(
  records: Iterable<FileRecord>,
  verify: (payload: string, pub: string, signature: string) => boolean,
  localOwnerOf: (cid: string) => string | undefined,
): Set<string> {
  const newestByOwner = new Map<string, FileRecord>();
  for (const r of records) {
    if (!isWellFormedFileRecord(r)) continue;
    const owner = localOwnerOf(r.cid);
    if (!owner || r.uploaderPub !== owner) continue;          // not the owner's record: ignored
    if (!verify(payloadFor(r), r.uploaderPub, r.signature)) continue;
    const prev = newestByOwner.get(r.cid);
    if (!prev || r.timestamp > prev.timestamp) newestByOwner.set(r.cid, r);
  }
  const out = new Set<string>();
  for (const [c, r] of newestByOwner) if (r.removed) out.add(c);
  return out;
}

/**
 * PROPOSED replacement for "newest registration first" in the relay's bounded
 * discovery page: rank by a salted hash of the account id, so the page is a
 * pseudo-random slice the registrant cannot steer. The salt is the ASKER's
 * (sent with the query), so a relay cannot pick it either, and asking several
 * relays with different salts widens the union. No timestamp is read.
 * An attacker's share of the page is then its share of registered providers —
 * which one-human-one-account bounds on mainnet — rather than 100 %.
 */
export function sampleDiscovery(blocks: readonly Block[], limit: number, salt: string): Block[] {
  const newest = new Map<string, Block>();
  for (const b of blocks) {
    if (b.type !== 'storage-register') continue;
    const prev = newest.get(b.accountId);
    if (!prev || b.index > prev.index) newest.set(b.accountId, b);    // chain index, never timestamp
  }
  const h = (s: string) => {
    let x = 2166136261;
    for (let i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; }
    x ^= x >>> 15; x = Math.imul(x, 2246822507) >>> 0; x ^= x >>> 13;
    return x >>> 0;
  };
  return [...newest.values()]
    .sort((a, b) => h(`${salt}:${a.accountId}`) - h(`${salt}:${b.accountId}`))
    .slice(0, Math.max(0, limit));
}

export { RELEASE_HYSTERESIS };
