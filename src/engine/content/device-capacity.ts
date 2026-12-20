/**
 * Replication above the floor driven by measured SATURATION (DECISIONS.md #23,
 * ARCHITECTURE.md §8.3): a CID gains a holder when observed concurrency nears
 * its holders' aggregate capacity, and sheds back toward `REDUNDANCY_TARGET`.
 * Per-class capacity lets small devices take part at their own scale (Principle 1).
 *
 * Security: saturation must be observed by READERS, never self-reported by
 * holders — "I am full" would conscript storage on others' disks from one
 * message (SCREENING.md §11). A holder's declaration only interprets reader
 * measurements. Under-declaring, not over-declaring, is the attack; credit
 * following observed service is the answer.
 */

/** Device class for concurrent-read capacity; coarse on purpose (also a fingerprinting signal). */
export type DeviceClass = 'sbc' | 'phone' | 'tablet' | 'laptop' | 'desktop' | 'server';

/**
 * Default concurrent reads by class. ASSUMED, not measured — starting points
 * that calibration (`calibration.ts`) replaces.
 */
export const DEFAULT_CONCURRENCY: Record<DeviceClass, number> = {
  sbc: 2,
  phone: 3,
  tablet: 4,
  laptop: 8,
  desktop: 16,
  server: 64,
};

/** Pre-fill the declaration from browser hints — spoofable, a convenience, never evidence. */
export function suggestDeviceClass(hints: {
  mobile?: boolean;
  cores?: number;
  memoryGB?: number;
  /** Rough downlink in Mbit/s, if the platform offers it. */
  downlinkMbps?: number;
}): DeviceClass {
  const cores = hints.cores ?? 0;
  const mem = hints.memoryGB ?? 0;
  if (hints.mobile) return mem >= 6 || cores >= 8 ? 'tablet' : 'phone';
  if (cores <= 4 && mem > 0 && mem <= 2) return 'sbc';
  if (cores >= 16 && mem >= 32 && (hints.downlinkMbps ?? 0) >= 100) return 'server';
  if (cores >= 8 && mem >= 16) return 'desktop';
  return 'laptop';
}

/**
 * Lower a declared capacity to what was actually served, and below any level
 * where failures appeared. Never exceeds `declared`, so the self-reported inputs
 * can only make a node look worse. Unwired: production uses `calibration.ts`.
 */
export function calibratedCapacity(args: {
  declared: number;
  peakServedConcurrent: number;
  failuresAtPeak: number;
  /** Concurrency at which readers observed failures, if any. */
  observedFailureConcurrency?: number;
}): number {
  const { declared, peakServedConcurrent, failuresAtPeak } = args;
  let cap = Math.min(declared, Math.max(1, peakServedConcurrent || declared));
  if (failuresAtPeak > 0 && peakServedConcurrent > 1) {
    // It fell over at this level, so this level is not the capacity.
    cap = Math.min(cap, peakServedConcurrent - 1);
  }
  if (args.observedFailureConcurrency !== undefined) {
    cap = Math.min(cap, Math.max(1, args.observedFailureConcurrency - 1));
  }
  return Math.max(1, Math.floor(cap));
}

/**
 * A holder's capacity for ONE file, in concurrent reads: its knee, lowered to
 * what its measured bandwidth sustains for reads of this size (D11 large-file
 * half). By Little's Law a read of `bytesPerRead` lasting `serviceMs` draws
 * bytesPerRead / serviceMs, so `throughput` sustains throughput × serviceMs /
 * bytesPerRead of them; summed over holders, demand λ × W over that is
 * λ × bytesPerRead / Σ throughput — W cancels once holders are bandwidth-bound.
 * Only ever LOWERS the knee: an inflated rate buys nothing above it, and an
 * unmeasured rate (undefined) or unmeasured read leaves the knee alone.
 */
export function bandwidthBoundCapacity(args: {
  /** Concurrent reads credited (calibration-book.ts → capacity). */
  concurrent: number;
  /** Confident shared throughput, bytes/s; undefined = unmeasured. */
  throughputBytesPerSec?: number;
  /** Measured service time of a read of this file (CustodySignals). */
  serviceMs?: number;
  /** Measured bytes per read of this file (CustodySignals). */
  bytesPerRead?: number;
}): number {
  const { concurrent, throughputBytesPerSec: b, serviceMs: w, bytesPerRead: s } = args;
  if (!(b && b > 0 && w && w > 0 && s && s > 0)) return concurrent;
  return Math.min(concurrent, (b * (w / 1000)) / s);
}

/**
 * Utilisation at which another holder is placed. Below 1 because placing a copy
 * takes a transfer; waiting for saturation is always one replication delay late.
 */
export const HIGH_WATER = 0.75;

/**
 * Utilisation below which a holder is released. The band to `HIGH_WATER` must
 * be wide: releasing RAISES the ratio, so a narrow band oscillates forever.
 */
export const LOW_WATER = 0.35;

export interface SaturationPlan {
  /** Aggregate concurrent reads the current holders can serve. */
  capacity: number;
  /** Measured utilisation, `demand / capacity`. */
  ratio: number;
  /** Holders wanted now — never below `floor`, never above `cap`. */
  target: number;
  /** Why, in one phrase, for the log line and the UI. */
  reason: string;
}

/**
 * Holders this CID should have, from demand and current holder capacities.
 * `demandConcurrent` must be reader-observed — a holder's own claim is the
 * conscription lever. `cap` is a security bound: demand is attacker-generatable.
 */
export function planBySaturation(args: {
  holderCapacities: readonly number[];
  demandConcurrent: number;
  floor: number;
  cap: number;
  /** Typical capacity of a holder we might add. Defaults to the current mean. */
  typicalCapacity?: number;
}): SaturationPlan {
  const { holderCapacities, demandConcurrent, floor, cap } = args;
  const capacity = holderCapacities.reduce((a, b) => a + b, 0);
  const holders = holderCapacities.length;
  const mean = holders > 0 ? capacity / holders : 1;
  const typical = Math.max(1, args.typicalCapacity ?? mean);

  if (capacity <= 0) {
    return { capacity: 0, ratio: Infinity, target: Math.max(floor, holders), reason: 'no serving capacity — cannot judge' };
  }
  const ratio = demandConcurrent / capacity;

  if (ratio > HIGH_WATER) {
    // Close the whole gap back to HIGH_WATER at once, not one copy per cycle.
    const wanted = demandConcurrent / HIGH_WATER;
    const extra = Math.ceil((wanted - capacity) / typical);
    return {
      capacity, ratio,
      target: Math.min(cap, Math.max(floor, holders + extra)),
      reason: `saturated at ${(ratio * 100).toFixed(0)}% — placing ${extra} more`,
    };
  }

  if (ratio < LOW_WATER && holders > floor) {
    // Shed only while the ratio stays below HIGH_WATER, so releasing cannot saturate.
    const minCapacity = demandConcurrent / HIGH_WATER;
    let target = holders;
    let remaining = capacity;
    const ordered = [...holderCapacities].sort((a, b) => a - b);
    for (const c of ordered) {
      if (target <= floor) break;
      if (remaining - c < minCapacity) break;
      remaining -= c;
      target--;
    }
    return {
      capacity, ratio,
      target: Math.max(floor, target),
      reason: target < holders
        ? `demand at ${(ratio * 100).toFixed(0)}% — releasing ${holders - target}`
        : `demand at ${(ratio * 100).toFixed(0)}% — nothing safe to release`,
    };
  }

  return { capacity, ratio, target: Math.max(floor, holders), reason: `steady at ${(ratio * 100).toFixed(0)}%` };
}
