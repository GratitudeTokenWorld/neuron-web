import type { WeightSource } from '../../engine/consensus/finality.js';
import type { Hex } from '../../engine/core/hash.js';

export interface WeightSnapshot { total: number; byId: Map<string, number> }

/** The weights a registry would hand sortition right now, frozen. */
export function snapshotWeights(registry: { validators(): Hex[]; weightOf(id: Hex): number }): WeightSnapshot {
  const byId = new Map<string, number>();
  let total = 0;
  for (const id of registry.validators()) {
    const w = registry.weightOf(id);
    byId.set(id, w);
    total += w;
  }
  return { total, byId };
}

/**
 * Per-epoch weight snapshots, so a vote (even a late one) verifies against the
 * weights its sortition used. An epoch with no snapshot (genesis, or one pruned
 * past the retention window) falls back to live weights.
 */
export class EpochWeights {
  private readonly snapshots = new Map<number, WeightSnapshot>();

  constructor(private readonly retain: number) {}

  /** Freeze `epoch`'s weights and drop snapshots older than the retention window. */
  record(epoch: number, snap: WeightSnapshot): void {
    this.snapshots.set(epoch, snap);
    for (const e of this.snapshots.keys()) {
      if (e < epoch - this.retain) this.snapshots.delete(e);
    }
  }

  has(epoch: number): boolean { return this.snapshots.has(epoch); }
  get size(): number { return this.snapshots.size; }
  clear(): void { this.snapshots.clear(); }

  /**
   * Weight + total read live (`live()` is re-evaluated per call) so the source
   * tracks the current registry even after a reset swaps it.
   */
  source(live: () => { weightOf(id: Hex): number; totalWeight(): number }): WeightSource {
    return {
      weightOf: (id, epoch) => {
        const snap = this.snapshots.get(epoch);
        return snap ? (snap.byId.get(id) ?? 0) : live().weightOf(id);
      },
      totalWeight: (epoch) => {
        const snap = this.snapshots.get(epoch);
        return snap ? snap.total : live().totalWeight();
      },
    };
  }
}
