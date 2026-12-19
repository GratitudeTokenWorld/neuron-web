/**
 * Custody proven by READS (DECISIONS.md #30): content is hash-addressed, so a
 * successful read is a custody proof. For content nobody reads, challenge `k`
 * random objects per round; a provider holding fraction `f` survives with
 * `f^k`, compounding over rounds at `O(providers)` cost (CUSTODY-PROOFS.md →
 * B2). The seed must be one the provider cannot predict or grind (intended: the
 * consensus VRF), and auditable.
 * ⚠ `selectChallenges` has no production caller (DECISIONS.md → *Implemented but
 * NOT wired*); only `CustodyLiveness` is wired.
 */

/** `1 - f^k`: chance `challenges` random reads catch a provider holding `heldFraction`. */
export function detectionProbability(heldFraction: number, challenges: number): number {
  const f = Math.min(1, Math.max(0, heldFraction));
  if (challenges <= 0) return 0;
  return 1 - Math.pow(f, challenges);
}

/** Detection over several independent rounds — cheating is caught by persistence, not intensity. */
export function cumulativeDetection(args: {
  heldFraction: number;
  challengesPerRound: number;
  rounds: number;
}): number {
  return detectionProbability(args.heldFraction, args.challengesPerRound * args.rounds);
}

/** Challenges needed to reach `confidence` against a given level of cheating. */
export function challengesForConfidence(heldFraction: number, confidence: number): number {
  const f = Math.min(1 - 1e-12, Math.max(0, heldFraction));
  if (f === 0) return 1;
  const c = Math.min(1 - 1e-12, Math.max(0, confidence));
  return Math.ceil(Math.log(1 - c) / Math.log(f));
}

/** Sampled vs exhaustive challenge cost per window (CUSTODY-PROOFS.md → B2). */
export function samplingCost(args: {
  providers: number;
  objectsPerProvider: number;
  challengesPerProviderPerRound: number;
}): { sampled: number; exhaustive: number; ratio: number } {
  const sampled = args.providers * args.challengesPerProviderPerRound;
  const exhaustive = args.providers * args.objectsPerProvider;
  return { sampled, exhaustive, ratio: exhaustive / Math.max(1, sampled) };
}

/**
 * Which objects to challenge. Deterministic in the seed so any observer can
 * audit the selection; WITHOUT replacement, since a repeat would overstate the
 * evidence.
 */
export function selectChallenges(seed: number, objectCount: number, challenges: number): number[] {
  const k = Math.min(Math.max(0, Math.floor(challenges)), objectCount);
  const chosen = new Set<number>();
  let a = (seed >>> 0) || 1;
  let guard = 0;
  while (chosen.size < k && guard++ < objectCount * 20) {
    a ^= a << 13; a >>>= 0;
    a ^= a >> 17;
    a ^= a << 5; a >>>= 0;
    chosen.add(a % objectCount);
  }
  return [...chosen].sort((x, y) => x - y);
}

/**
 * Expected value of discarding bytes (any unit, same for both terms); negative
 * means honesty pays — the only form of "secure" available here.
 */
export function cheatingExpectedValue(args: {
  /** Fraction of claimed bytes actually kept. */
  heldFraction: number;
  challengesPerRound: number;
  rounds: number;
  /** Saved by not storing the discarded share, over the period. */
  storageSaved: number;
  /** Lost if caught: forfeited earnings, lease, and future income. */
  penaltyIfCaught: number;
}): number {
  const caught = cumulativeDetection(args);
  return args.storageSaved * (1 - caught) - args.penaltyIfCaught * caught;
}

/**
 * The lease from OBSERVED service (spot checks and reads), not announcements
 * (ARCHITECTURE.md §8.2):
 * 1. Live while the latest SUCCESSFUL observation is within `maxSilenceMs`. A
 *    failure never renews the lease (until 2026-10-17 it did, so each failed
 *    spot check bought a provider another window).
 * 2. `FAILURES_BEFORE_EVICTION` consecutive failures mean gone.
 * 3. Never observed means live for one window from first sight, so joining
 *    works (Principle 1), and not after.
 */
export interface LivenessObservation {
  ok: boolean;
  at: number;
}

export class CustodyLiveness {
  private readonly last = new Map<string, LivenessObservation>();
  private readonly lastOk = new Map<string, number>();
  private readonly failStreak = new Map<string, number>();
  private readonly firstSeen = new Map<string, number>();

  /** Note that a provider was observed serving, or failing to. */
  record(provider: string, ok: boolean, now: number = Date.now()): void {
    if (!this.firstSeen.has(provider)) this.firstSeen.set(provider, now);
    this.last.set(provider, { ok, at: now });
    if (ok) this.lastOk.set(provider, now);
    this.failStreak.set(provider, ok ? 0 : (this.failStreak.get(provider) ?? 0) + 1);
  }

  /**
   * A provider we know exists but have not probed yet. Its joining grace runs
   * from the EARLIER of its claimed registration and when we first saw it (T4,
   * D9): the claim is its signer's to write, so a future date buys nothing.
   */
  noteRegistered(provider: string, claimedAt: number, now: number = Date.now()): void {
    if (this.firstSeen.has(provider)) return;
    const start = Number.isFinite(claimedAt) ? Math.min(claimedAt, now) : now;
    this.firstSeen.set(provider, start);
  }

  consecutiveFailures(provider: string): number {
    return this.failStreak.get(provider) ?? 0;
  }

  /** Is this provider still holding, on the evidence? `maxSilenceMs` is the lease window. */
  isLive(provider: string, now: number, maxSilenceMs: number): boolean {
    if (this.consecutiveFailures(provider) >= FAILURES_BEFORE_EVICTION) return false;
    // Strictly less than: at exactly one window the lease is gone. Never served:
    // live inside the joining grace from first sight, and not after.
    const since = this.lastEvidenceAt(provider);
    return since !== undefined && now - since < maxSilenceMs;
  }

  /**
   * The instant `isLive` measures silence from (latest success, else first
   * sight); exposed so nothing re-derives the lease clock and drifts from it.
   */
  lastEvidenceAt(provider: string): number | undefined {
    return this.lastOk.get(provider) ?? this.firstSeen.get(provider);
  }

  forget(provider: string): void {
    this.last.delete(provider);
    this.lastOk.delete(provider);
    this.failStreak.delete(provider);
    this.firstSeen.delete(provider);
  }

  /** Drop providers with no evidence for longer than `retainMs`; returns how many. */
  sweep(now: number, retainMs: number): number {
    let removed = 0;
    for (const [pub, first] of [...this.firstSeen]) {
      const obs = this.last.get(pub);
      const at = obs?.at ?? first;
      if (now - at > retainMs) { this.forget(pub); removed++; }
    }
    return removed;
  }

  size(): number { return this.firstSeen.size; }

  clear(): void {
    this.last.clear();
    this.lastOk.clear();
    this.failStreak.clear();
    this.firstSeen.clear();
  }
}

/**
 * Consecutive failed reads before a holder stops counting (the one definition;
 * custody.ts re-exports it). One flaky WebRTC dial is not evidence — evicting on
 * it started repair storms against healthy holders (ARCHITECTURE.md §8.2).
 */
export const FAILURES_BEFORE_EVICTION = 2;
