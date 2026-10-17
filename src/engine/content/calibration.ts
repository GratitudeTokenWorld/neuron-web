/**
 * Measured provider capacity (DECISIONS.md #24, ARCHITECTURE.md §8.3): probers
 * walk a concurrency ladder and the knee is the capacity, replacing the ASSUMED
 * `DEFAULT_CONCURRENCY` in `device-capacity.ts`. The result is what PROBERS
 * measured — never the target's self-report — and `confident` needs several
 * distinct probers so one colluding prober proves nothing. Calibration sets
 * how much a node serves, never whether it may participate (Principle 1).
 */

/** Small file: measures the concurrency ceiling, dominated by per-request overhead. */
export const CALIBRATION_SMALL_BYTES = 64 * 1024;

/** Large file: measures the throughput ceiling, dominated by bandwidth. */
export const CALIBRATION_LARGE_BYTES = 8 * 1024 * 1024;

/** Concurrency rungs, doubling: capacity spans three orders of magnitude across device classes. */
export const LADDER: readonly number[] = [1, 2, 4, 8, 16, 32, 64, 128];

/** Samples a rung needs before it is judged; below this it is untested, not passed. */
export const MIN_SAMPLES_PER_LEVEL = 3;

/**
 * Distinct probers before a result is `confident` — the smallest count at which
 * one colluding prober cannot manufacture a capacity.
 */
export const MIN_DISTINCT_PROBERS = 3;

/** p95 latency multiple over the lowest rung's median that counts as degraded. */
export const DEGRADATION_FACTOR = 3;

/** Failure rate at a rung that counts as degraded regardless of latency. */
export const MAX_FAILURE_RATE = 0.1;

export interface ProbeSample {
  /** Concurrency rung this sample was taken at. */
  level: number;
  /** Which file — the two measure different ceilings. */
  size: 'small' | 'large';
  ok: boolean;
  latencyMs: number;
  /** Identity of the node that performed the fetch and timed it. */
  prober: string;
}

export interface CalibrationResult {
  /** Concurrent reads this node can serve — the knee of the small-file ladder. */
  maxConcurrentReads: number;
  /** Bytes per second at the best large-file rung, when measured. */
  throughputBytesPerSec?: number;
  /**
   * The ladder ran out before degrading: a LOWER BOUND, never to be rendered
   * as a maximum.
   */
  lowerBoundOnly: boolean;
  /** Enough samples, at enough rungs, from enough distinct probers. */
  confident: boolean;
  /** The knee is at or above the prober's own ceiling — it measured us, not them. */
  proberBound: boolean;
  samples: number;
  distinctProbers: number;
  levelsJudged: number;
  reason: string;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx]!;
}

/** Accumulates probe samples for one node and finds the knee (pure; no timers or I/O). */
export class CalibrationRun {
  private readonly samples: ProbeSample[] = [];

  /**
   * Samples kept per rung (oldest dropped). Uncapped, every spot check grew it
   * forever: measured 17.9 ms per `analyze()` at 100k samples, run per holder
   * per target computation (sim/sustained-load.ts).
   */
  static readonly MAX_PER_LEVEL = 32;

  add(s: ProbeSample): void {
    this.samples.push(s);
    this.trim(s.level, s.size);
  }

  /** Drop the oldest samples for this rung beyond the cap. */
  private trim(level: number, size: 'small' | 'large'): void {
    let count = 0;
    for (let i = this.samples.length - 1; i >= 0; i--) {
      const s = this.samples[i]!;
      if (s.level !== level || s.size !== size) continue;
      count++;
      if (count > CalibrationRun.MAX_PER_LEVEL) this.samples.splice(i, 1);
    }
  }

  size(): number {
    return this.samples.length;
  }

  /**
   * The knee: the highest rung before the first degraded one (failure rate, or
   * p95 latency vs the lowest rung's median). Under-sampled rungs are skipped.
   */
  analyze(proberCeiling?: number): CalibrationResult {
    const probers = new Set(this.samples.map(s => s.prober));
    const small = this.samples.filter(s => s.size === 'small');
    const base: CalibrationResult = {
      maxConcurrentReads: 0,
      lowerBoundOnly: false,
      confident: false,
      proberBound: false,
      samples: this.samples.length,
      distinctProbers: probers.size,
      levelsJudged: 0,
      reason: 'no samples',
    };
    if (small.length === 0) return base;

    const byLevel = new Map<number, ProbeSample[]>();
    for (const s of small) {
      const arr = byLevel.get(s.level) ?? [];
      arr.push(s);
      byLevel.set(s.level, arr);
    }

    const levels = [...byLevel.keys()].sort((a, b) => a - b);
    const first = byLevel.get(levels[0]!)!;
    const baselineOk = first.filter(s => s.ok).map(s => s.latencyMs).sort((a, b) => a - b);
    if (first.length < MIN_SAMPLES_PER_LEVEL || baselineOk.length === 0) {
      return { ...base, reason: 'baseline rung has too few successful samples to judge anything against' };
    }
    const baseline = percentile(baselineOk, 0.5);

    let best = 0;
    let judged = 0;
    let degradedAt: number | undefined;

    for (const level of levels) {
      const at = byLevel.get(level)!;
      if (at.length < MIN_SAMPLES_PER_LEVEL) continue; // untested, not passed
      judged++;
      const failures = at.filter(s => !s.ok).length / at.length;
      const oks = at.filter(s => s.ok).map(s => s.latencyMs).sort((a, b) => a - b);
      const p95 = percentile(oks, 0.95);
      const degraded = failures > MAX_FAILURE_RATE
        || oks.length === 0
        || p95 > baseline * DEGRADATION_FACTOR;
      if (degraded) { degradedAt = level; break; }
      best = level;
    }

    // Large-file throughput at the best rung that succeeded.
    const large = this.samples.filter(s => s.size === 'large' && s.ok && s.latencyMs > 0);
    let throughput: number | undefined;
    if (large.length >= MIN_SAMPLES_PER_LEVEL) {
      const rates = large.map(s => (CALIBRATION_LARGE_BYTES * s.level) / (s.latencyMs / 1000)).sort((a, b) => a - b);
      throughput = percentile(rates, 0.5);
    }

    const lowerBoundOnly = degradedAt === undefined && best === Math.max(...levels);
    // Prober-bound is still a valid lower bound, just not the target's ceiling.
    const proberBound = proberCeiling !== undefined && best >= proberCeiling;
    const confident = probers.size >= MIN_DISTINCT_PROBERS && judged >= 2 && best > 0 && !proberBound;
    return {
      maxConcurrentReads: best,
      throughputBytesPerSec: throughput,
      lowerBoundOnly,
      confident,
      proberBound,
      samples: this.samples.length,
      distinctProbers: probers.size,
      levelsJudged: judged,
      reason: proberBound
        ? `stopped at ${best}, which is the prober's own ceiling — measures us, not them`
        : degradedAt !== undefined
        ? `degraded at ${degradedAt} concurrent — capacity ${best}`
        : lowerBoundOnly
          ? `served the whole ladder — capacity is at least ${best}, upper bound unknown`
          : `capacity ${best} from ${judged} rung(s)`,
    };
  }
}

/**
 * Deterministic seeded bytes for a calibration file: no disk, and any peer can
 * verify by regenerating. Vary the seed per round or a cached copy passes.
 */
export function calibrationPayload(seed: number, bytes: number): Uint8Array {
  const out = new Uint8Array(bytes);
  let a = (seed >>> 0) || 1;
  for (let i = 0; i < bytes; i++) {
    a ^= a << 13; a >>>= 0;
    a ^= a >> 17;
    a ^= a << 5; a >>>= 0;
    out[i] = a & 0xff;
  }
  return out;
}

/** Whether a calibration has aged into an assumption — capacity depends on current conditions. */
export function calibrationStale(measuredAt: number, now: number, ttlMs: number): boolean {
  return !(measuredAt > 0) || now - measuredAt > ttlMs;
}

/**
 * Capacity to use for a provider: confident fresh measurement, else (unless
 * `requireMeasured`) the declared class, else the smallest rung — never a
 * generous default.
 */
export function effectiveCapacity(args: {
  measured?: CalibrationResult;
  measuredAt?: number;
  declared?: number;
  now: number;
  ttlMs: number;
  /**
   * Mandatory calibration (DECISIONS.md #24): an unmeasured provider gets the
   * smallest rung whatever it declares — it can still register and count toward
   * the floor, but no bandwidth is planned against an unverified number.
   */
  requireMeasured?: boolean;
}): { capacity: number; source: 'measured' | 'declared' | 'floor' } {
  const { measured, declared, now, ttlMs } = args;
  if (measured?.confident
    && measured.maxConcurrentReads > 0
    && !calibrationStale(args.measuredAt ?? 0, now, ttlMs)) {
    return { capacity: measured.maxConcurrentReads, source: 'measured' };
  }
  if (args.requireMeasured) return { capacity: 1, source: 'floor' };
  if (declared && declared > 0) return { capacity: declared, source: 'declared' };
  return { capacity: 1, source: 'floor' };
}
