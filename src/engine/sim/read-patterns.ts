/**
 * Does read-pattern shape separate honest readers from wash readers?
 *
 * Lucian proposed replacing the flat per-pair byte cap with a pattern measure
 * (msg 68): watch reads per hour/day/month, and if a reader reads more and
 * more, apply the diminishing returns faster. This measures whether that works
 * — including the case that decides whether it can stand alone.
 *
 * **Hypothesis H-R1:** the shape of a pair's per-period activity separates
 * honest reading from wash-reading well enough to replace an absolute cap.
 *
 * **Falsifier:** a wash pattern that deliberately mimics human burstiness
 * scores as honest. If that fires, pattern analysis is a useful first layer and
 * cannot be the only bound — because every number the validator sees about a
 * reader is a number that reader signed.
 *
 * Inputs are labelled. The honest patterns are ASSUMED (there is no telemetry
 * yet — that is a finding, not a gap to paper over); the separation they
 * produce is MEASURED; the conclusion about the careful attacker is DERIVED
 * from the measurement.
 */

import {
  patternStats, suspicion, taperRatioFor,
  type ReadWindow, type PatternPolicy, DEFAULT_PATTERN_POLICY,
} from '../content/read-patterns.js';

/** mulberry32 — seeded, so a result found once is reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MB = 1024 * 1024;

export type PatternKind =
  /** ASSUMED honest: heavy some periods, nearly nothing others. Real life. */
  | 'human-bursty'
  /** ASSUMED honest: consistently heavy, but still irregular. A power user. */
  | 'human-heavy'
  /** ASSUMED honest: usage growing as the account follows more people. */
  | 'human-growing'
  /** Attack: flat out, every period. What maximising actually looks like. */
  | 'pump-flat'
  /** Attack: ramping up, Lucian's "reads more and more". */
  | 'pump-ramp'
  /** Attack: the careful one — same total as `pump-flat`, shaped like a human. */
  | 'pump-mimic';

/**
 * Generate a pair's per-period history.
 *
 * `windows` is settlement periods, which is the granularity a validator can
 * actually recompute — not hours, which are not in the block.
 */
export function generate(kind: PatternKind, windows: number, seed: number): ReadWindow[] {
  const rand = rng(seed);
  const out: ReadWindow[] = [];
  for (let i = 0; i < windows; i++) {
    let bytes: number;
    switch (kind) {
      case 'human-bursty':
        // Most periods light, occasional heavy one. CV well above 1.
        bytes = rand() < 0.3 ? (200 + rand() * 600) * MB : rand() * 60 * MB;
        break;
      case 'human-heavy':
        // Always substantial, still irregular — a person with time.
        bytes = (300 + rand() * 500) * MB;
        break;
      case 'human-growing':
        // Following more accounts over time; rises, but noisily.
        bytes = (50 + i * 25) * MB * (0.5 + rand());
        break;
      case 'pump-flat':
        // Maximising: the same large number every period.
        bytes = 900 * MB * (0.98 + rand() * 0.04);
        break;
      case 'pump-ramp':
        bytes = (100 + i * 80) * MB;
        break;
      case 'pump-mimic':
        // MORE total than pump-flat, deliberately shaped like 'human-bursty'.
        // This is the falsifier. The volume is a free parameter for the
        // attacker — it can claim anything up to the ceiling — so the
        // interesting case is the one that out-claims the pattern the
        // classifier catches easily while scoring innocent.
        bytes = rand() < 0.3 ? (3000 + rand() * 1000) * MB : rand() * 120 * MB;
        break;
    }
    // Reads tracked alongside for completeness; credit is byte-denominated.
    out.push({ bytes, reads: Math.max(1, Math.round(bytes / (4 * MB))) });
  }
  return out;
}

export interface PatternVerdict {
  kind: PatternKind;
  meanMB: number;
  burstiness: number;
  trend: number;
  suspicion: number;
  /** Taper ratio this pair would get, from a base of 0.5. */
  taperRatio: number;
}

export function judge(
  kind: PatternKind,
  windows: number,
  seed: number,
  policy: PatternPolicy = DEFAULT_PATTERN_POLICY,
): PatternVerdict {
  const stats = patternStats(generate(kind, windows, seed));
  return {
    kind,
    meanMB: stats.meanBytes / MB,
    burstiness: stats.burstiness,
    trend: stats.trend,
    suspicion: suspicion(stats, policy),
    taperRatio: taperRatioFor(0.5, stats, policy),
  };
}

/**
 * Average suspicion a pattern attracts, over many seeds.
 *
 * Averaged because a single seed is an anecdote: burstiness is a sample
 * statistic and one draw of an honest reader can look flat by luck. The spread
 * matters as much as the mean, so the caller gets both.
 */
export function sweep(
  kind: PatternKind,
  windows: number,
  trials: number,
  policy: PatternPolicy = DEFAULT_PATTERN_POLICY,
): { mean: number; max: number; min: number } {
  let sum = 0, max = 0, min = 1;
  for (let s = 1; s <= trials; s++) {
    const v = judge(kind, windows, s * 7919, policy).suspicion;
    sum += v;
    if (v > max) max = v;
    if (v < min) min = v;
  }
  return { mean: sum / trials, max, min };
}

/**
 * Sensitivity of the burstiness floor — the one ASSUMED number in the policy.
 *
 * Reported rather than tuned away: a threshold whose behaviour across its
 * plausible range is unknown is a guess wearing a constant's clothes.
 */
export function floorSensitivity(floors: readonly number[], trials = 40): Array<{
  floor: number;
  honestFalsePositive: number;
  pumpDetection: number;
}> {
  return floors.map(floor => {
    const policy: PatternPolicy = { ...DEFAULT_PATTERN_POLICY, humanBurstinessFloor: floor };
    const honest = (['human-bursty', 'human-heavy', 'human-growing'] as const)
      .map(k => sweep(k, 12, trials, policy).mean);
    const pump = (['pump-flat', 'pump-ramp'] as const)
      .map(k => sweep(k, 12, trials, policy).mean);
    return {
      floor,
      honestFalsePositive: Math.max(...honest),
      pumpDetection: Math.min(...pump),
    };
  });
}

/**
 * What a pair is worth under the two-layer design, in bytes of storage bought.
 *
 * The number that decides whether any of this is enough: at the fixed
 * store/serve rate a credited byte buys a tenth of a byte of storage, so this
 * is the yield of one fabricated identity — to be compared against what the
 * free tier gives every human for nothing.
 */
export function storageYieldOfPair(args: {
  creditedBytesPerPeriod: number;
  ceilingBytes: number;
  periodsPerYear: number;
  costRatio: number;
}): number {
  const perPeriod = Math.min(args.creditedBytesPerPeriod, args.ceilingBytes);
  return (perPeriod / args.costRatio) * args.periodsPerYear;
}
