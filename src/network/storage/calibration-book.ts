/**
 * Prober-side calibration: the concurrency ladder this node walks against
 * holders of its own content, and the capacity credited from what it measured
 * (`content/calibration.ts`). Owns the per-provider evidence.
 */

import { STORAGE_TICK_MS, type StorageProviderState as StorageProvider } from '../../engine/content/provider-ledger';
import { DEFAULT_CONCURRENCY, type DeviceClass } from '../../engine/content/device-capacity';
import { CalibrationRun, effectiveCapacity, LADDER } from '../../engine/content/calibration';
import type { SmokeStore } from '../smoke-store';
import type { TrackedCid } from './types';

export class CalibrationBook {
  /**
   * Per-provider calibration evidence from probes WE performed — never the
   * provider's own claim. Swept with the provider set.
   */
  private readonly calibrations = new Map<string, CalibrationRun>();
  private readonly calibratedAt = new Map<string, number>();

  constructor(private readonly deps: {
    providerOf: (pub: string) => StorageProvider | undefined;
    store: Pick<SmokeStore, 'fetchBlockFromProvider'>;
    /** Our identity as a prober, so samples carry who measured them. */
    proberId: () => string;
  }) {}

  /**
   * How long a calibration stands — tick-derived so it compresses with
   * `STORAGE_TIMING`; a laptop's capacity can change within the hour.
   */
  ttlMs(): number { return STORAGE_TICK_MS * 6; }

  /**
   * Concurrent reads a provider can serve. Mandatory calibration is enforced
   * HERE, not in `validate()`: uncalibrated ⇒ the smallest rung, so it can still
   * join and hold replicas (Principle 1); in consensus it would reject register
   * blocks mid-chain (ARCHITECTURE.md §8.3).
   */
  capacity(pub: string, now = Date.now()): number {
    const provider = this.deps.providerOf(pub);
    const declaredClass = provider?.deviceClass as DeviceClass | undefined;
    const declared = provider?.declaredConcurrency
      ?? (declaredClass ? DEFAULT_CONCURRENCY[declaredClass] : undefined);
    const run = this.calibrations.get(pub);
    return effectiveCapacity({
      measured: run?.analyze(),
      measuredAt: this.calibratedAt.get(pub) ?? 0,
      declared,
      now,
      ttlMs: this.ttlMs(),
      requireMeasured: true,
    }).capacity;
  }

  /** Record one probe of a provider — the prober side of calibration. */
  recordProbe(pub: string, level: number, ok: boolean, latencyMs: number): void {
    let run = this.calibrations.get(pub);
    if (!run) { run = new CalibrationRun(); this.calibrations.set(pub, run); }
    run.add({ level, size: 'small', ok, latencyMs, prober: this.deps.proberId() });
    this.calibratedAt.set(pub, Date.now());
  }

  /**
   * Walk the concurrency ladder against one provider (N simultaneous fetches per
   * rung, timed by us); the knee is its measured capacity (`content/calibration.ts`).
   * Deliberate: it probes only a holder of content we track, with a CID it holds
   * (so it cannot be aimed at a third party as a reflected DoS), and it stops at
   * the first degraded rung (the probe's cost is what is being measured).
   */
  async calibrate(pub: string, cid: string, maxLevel = 16): Promise<void> {
    const provider = this.deps.providerOf(pub);
    if (!provider?.smokeAddr) return;
    for (const level of LADDER) {
      if (level > maxLevel) break;
      const results = await Promise.allSettled(
        Array.from({ length: level }, async () => {
          const t0 = Date.now();
          await this.deps.store.fetchBlockFromProvider(provider.smokeAddr!, cid, 8_000);
          return Date.now() - t0;
        }),
      );
      let failures = 0;
      for (const r of results) {
        if (r.status === 'fulfilled') this.recordProbe(pub, level, true, r.value);
        else { this.recordProbe(pub, level, false, 9999); failures++; }
      }
      // Degraded (>10% failed) — stop climbing.
      if (failures / level > 0.1) break;
    }
    const result = this.calibrations.get(pub)?.analyze();
    if (result) {
      console.log(`[StorageManager] Calibrated ${pub.slice(0, 12)}…: ${result.reason} `
        + `(${result.samples} sample(s), ${result.distinctProbers} prober(s), `
        + `${result.confident ? 'confident' : 'NOT confident — needs more probers'})`);
    }
  }

  /**
   * Calibrate ONE provider whose measurement is missing or stale. One per call:
   * each probe is deliberately expensive, so the whole fleet per round would be
   * a load test on other people's machines.
   */
  async runDue(trackedCids: ReadonlyMap<string, TrackedCid>): Promise<void> {
    const now = Date.now();
    const ttl = this.ttlMs();

    // Only holders of content we track — never strangers (could be aimed at a victim).
    const holders = new Set<string>();
    for (const tracked of trackedCids.values()) {
      for (const pub of tracked.confirmedProviders) holders.add(pub);
    }
    if (holders.size === 0) return;

    const due = [...holders].filter(pub => {
      const at = this.calibratedAt.get(pub) ?? 0;
      if (now - at <= ttl) return false;
      return !!this.deps.providerOf(pub)?.smokeAddr;
    });
    if (due.length === 0) return;

    // Stalest first, so one unreachable provider cannot starve the rest.
    due.sort((a, b) => (this.calibratedAt.get(a) ?? 0) - (this.calibratedAt.get(b) ?? 0));
    const target = due[0]!;

    const cid = [...trackedCids.entries()]
      .find(([, t]) => t.confirmedProviders.has(target))?.[0];
    if (!cid) return;

    console.log(`[StorageManager] Calibrating ${target.slice(0, 12)}… against ${cid.slice(0, 16)}…`);
    await this.calibrate(target, cid).catch(err => {
      // Say why (SCREENING.md §2).
      console.warn(`[StorageManager] Calibration of ${target.slice(0, 12)}… failed:`,
        err instanceof Error ? err.message : String(err));
    });
  }

  /** Drop evidence for providers no longer known; returns the keys dropped. */
  sweep(known: { has(pub: string): boolean }): string[] {
    const dropped: string[] = [];
    for (const pub of [...this.calibrations.keys()]) {
      if (known.has(pub)) continue;
      this.calibrations.delete(pub);
      this.calibratedAt.delete(pub);
      dropped.push(pub);
    }
    return dropped;
  }
}
