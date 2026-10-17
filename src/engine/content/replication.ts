import type { Cid } from './cid.js';
import type { Hex } from '../core/hash.js';

/**
 * Early model of replication + TTL garbage collection. No production caller:
 * the shipping policy is `custody.ts` (lease-counted holders, floor of
 * `REDUNDANCY_TARGET`, eviction under pressure rather than on a clock —
 * ARCHITECTURE.md §8.2). Tests only.
 */
export class ReplicationManager {
  private readonly providers = new Map<Cid, Set<Hex>>();
  private readonly pins = new Map<Cid, number>();
  private readonly ttl = new Map<Cid, number>();

  constructor(private readonly redundancy = 3) {}

  announce(cid: Cid, provider: Hex): void {
    let set = this.providers.get(cid);
    if (!set) this.providers.set(cid, (set = new Set()));
    set.add(provider);
  }

  providersFor(cid: Cid): Hex[] {
    return [...(this.providers.get(cid) ?? [])];
  }

  replicationOf(cid: Cid): number {
    return this.providers.get(cid)?.size ?? 0;
  }

  underReplicated(cid: Cid): boolean {
    return this.replicationOf(cid) < this.redundancy;
  }

  /** Returns the CIDs now under-replicated. */
  removeProvider(provider: Hex): Cid[] {
    const affected: Cid[] = [];
    for (const [cid, set] of this.providers) {
      if (set.delete(provider) && set.size < this.redundancy) affected.push(cid);
    }
    return affected;
  }

  /** Returns the candidates added. */
  repair(cid: Cid, candidates: readonly Hex[]): Hex[] {
    let set = this.providers.get(cid);
    if (!set) this.providers.set(cid, (set = new Set()));
    const added: Hex[] = [];
    for (const c of candidates) {
      if (set.size >= this.redundancy) break;
      if (!set.has(c)) {
        set.add(c);
        added.push(c);
      }
    }
    return added;
  }

  /** Refcounted. */
  pin(cid: Cid, ttlDeadline?: number): void {
    this.pins.set(cid, (this.pins.get(cid) ?? 0) + 1);
    if (ttlDeadline !== undefined) this.ttl.set(cid, ttlDeadline);
  }

  unpin(cid: Cid): void {
    const n = (this.pins.get(cid) ?? 0) - 1;
    if (n <= 0) this.pins.delete(cid);
    else this.pins.set(cid, n);
  }

  pinCount(cid: Cid): number {
    return this.pins.get(cid) ?? 0;
  }

  /** Collects content that is unpinned AND past its TTL; TTL-less content is never collected. */
  collectGarbage(now: number): Cid[] {
    const collected: Cid[] = [];
    for (const cid of this.providers.keys()) {
      const pinned = (this.pins.get(cid) ?? 0) > 0;
      const deadline = this.ttl.get(cid);
      const expired = deadline !== undefined && deadline <= now;
      if (!pinned && expired) collected.push(cid);
    }
    for (const cid of collected) {
      this.providers.delete(cid);
      this.pins.delete(cid);
      this.ttl.delete(cid);
    }
    return collected;
  }
}
