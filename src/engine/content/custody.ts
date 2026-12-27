import { MAX_OFFLINE_MS, STORAGE_TICK_MS } from './provider-ledger.js';
import { FAILURES_BEFORE_EVICTION } from './custody-sampling.js';

/**
 * Custody policy (pure, no I/O): what counts as a replica, when to repair, what
 * a returning node keeps, what to evict. `provider-ledger.ts` decides whether a
 * lease is live; this acts on it. Pure, so the rules are tested apart from
 * their caller (`network/storage-manager.ts`). Two rules (ARCHITECTURE.md §8.2, §11):
 * durability is a FLOW, so only `liveHolders` may satisfy a target; and verify
 * on use, not by watching every holder (`O(use)`, not `O(watchers × watched)`).
 */

/**
 * Assigned, leased holders a CID should have — a DURABILITY number; caches never
 * count. Lives here, not in storage-manager, so it is tested with its rules.
 */
export const REDUNDANCY_TARGET = 10;

/**
 * Live leases before the uploader may treat content as handed over ("safe to
 * close"): the point at which losing the uploader stops destroying it. Two,
 * because one holder plus a lease expiry is zero. NOT when its copy may go —
 * that is `RELEASE_AT`.
 */
export const MIN_REPLICAS = 2;

/**
 * Distinct failure domains — assigned by the owner and PROVEN by its own fetch
 * — before the publisher deletes its staging copy (DECISIONS.md D6). At 2, an
 * attacker who fetched the bytes and vouched for two domains of her own before
 * any honest holder finished made the publisher delete its only copy: 4–100%
 * loss per publish over the swept latencies; at 5 assigned domains, 0.14% with
 * 10% of selection slots (research/2026-09-26/C, H3c — a sweep, not measured
 * latencies). Cost: a phone keeps staging longer, and a fleet of fewer than 5
 * domains never releases. Below REDUNDANCY_TARGET: reaching it is repair's job.
 */
export const RELEASE_AT = 5;

/** Upper bound on `replicaTarget`, so demand cannot conscript unbounded capacity. */
export const MAX_REPLICA_TARGET = 30;

/**
 * Reads per demand WINDOW at which popularity starts adding holders. A rate,
 * never a lifetime total: a lifetime counter only rises, so the target could
 * never come back down (ARCHITECTURE.md §1.1, §8.3).
 */
export const POPULARITY_FLOOR = 10;

/**
 * The demand window: one hour at production timing, 30 s under
 * `STORAGE_TIMING=fast`. A function because `STORAGE_TICK_MS` is reassigned by
 * `applyStorageTiming`; capturing it at load would freeze the wrong value
 * (SCREENING.md §8).
 */
export function demandWindowMs(): number {
  return STORAGE_TICK_MS / 4;
}

/** Buckets per demand window: 10-minute granularity at production timing. */
export const DEMAND_BUCKETS = 6;

/**
 * Extra holders tolerated above target before any are released, so a target
 * wobbling by one around a bucket boundary does not release and re-place
 * forever. Drift up fast, shed slowly.
 */
export const RELEASE_HYSTERESIS = 1;

// Defined once in custody-sampling.ts so "evicted" and "not live" cannot disagree.
export { FAILURES_BEFORE_EVICTION };

/** Does this provider hold a live custody lease? */
export type LivePredicate = (pub: string) => boolean;

/** The holders that count — the one place "announced once" vs "has it now" is decided. */
export function liveHolders(holders: Iterable<string>, isLive: LivePredicate): string[] {
  return [...holders].filter(isLive);
}

/**
 * Assigned holders for a CID at its current read rate (reads in the last
 * `demandWindowMs()`): `REDUNDANCY_TARGET` plus one per `POPULARITY_FLOOR`
 * reads, capped at `MAX_REPLICA_TARGET`. Linear because it reaches the cap
 * sooner and the cap, not the curve, bounds cost (measured in
 * `sim/demand-replication.ts`; ARCHITECTURE.md §8.3). The cap is a security
 * bound: this target rides in an attacker-written `CacheRequest`, and receivers
 * clamp it again.
 */
export function replicaTarget(readsPerWindow: number): number {
  if (!(readsPerWindow > 0)) return REDUNDANCY_TARGET;
  const surplus = Math.floor(readsPerWindow / POPULARITY_FLOOR);
  return Math.min(MAX_REPLICA_TARGET, REDUNDANCY_TARGET + surplus);
}

export interface RepairPlan {
  /** Holders whose lease has lapsed — removed from the holder set. */
  drop: string[];
  /** Candidates to hand the content to, in the order given. */
  add: string[];
  /** Holders that still count right now — counted by distinct failure domain. */
  live: number;
  /** Holders still missing after `add` is placed (0 = the plan restores the target). */
  shortfall: number;
  /**
   * Assignments handed back because demand fell, or because holders that count
   * for nothing would push the set past `MAX_REPLICA_TARGET`; the bytes stay as
   * an uncounted spare. Never takes the count below `REDUNDANCY_TARGET`.
   */
  release: string[];
}

/**
 * Who to drop and who to hand this CID to. Lapsed holders are DROPPED, not just
 * uncounted, or the holder set grows without bound under churn. Takes from
 * `candidates` (already scored by selection) only what the shortfall needs.
 */
export function planRepair(args: {
  holders: Iterable<string>;
  isLive: LivePredicate;
  candidates: readonly string[];
  target?: number;
  /**
   * A provider's failure domain: a replica counts only on an independent
   * machine, and a distinct key does not prove one (ARCHITECTURE.md §8.2 → *A
   * copy means a distinct failure domain*). Defaults to the pub;
   * storage-manager passes `inferDomains` (`failure-domain.ts`). Undefined: a
   * holder whose human is not shown (D33.2) — kept, but neither counted nor added.
   */
  domainOf?: (pub: string) => string | undefined;
}): RepairPlan {
  const { holders, isLive, candidates, target = REDUNDANCY_TARGET } = args;
  const domainOf = args.domainOf ?? ((pub: string): string | undefined => pub);
  const all = [...holders];
  const live = all.filter(isLive);
  const drop = all.filter(p => !isLive(p));

  // Count by DOMAIN, not by holder: two keys on one machine satisfy one slot.
  const liveDomains = new Set(live.map(domainOf).filter(d => d !== undefined));
  const need = Math.max(0, target - liveDomains.size);

  const held = new Set(all);
  const claimedDomains = new Set(liveDomains);
  const add: string[] = [];
  for (const c of candidates) {
    if (add.length >= need) break;
    if (held.has(c)) continue;
    const d = domainOf(c);
    // A new copy must be a new machine.
    if (d === undefined || claimedDomains.has(d)) continue;
    held.add(c);
    claimedDomains.add(d);
    add.push(c);
  }

  // Shed surplus newest-first (the holders a spike conscripted; long-standing
  // ones have proven they serve). Never below REDUNDANCY_TARGET or inside the
  // hysteresis band.
  const floor = Math.max(REDUNDANCY_TARGET, target);
  const surplus = liveDomains.size - floor;
  const release = surplus > RELEASE_HYSTERESIS
    ? live.slice(-(surplus - RELEASE_HYSTERESIS))
    : [];

  // Holders that add nothing to the count must not use up the replica limit, or
  // one human's thirty keys would keep every honest copy out: past it the
  // unshown go first, then second keys of a domain, newest first.
  const over = live.length + add.length - Math.max(target, MAX_REPLICA_TARGET);
  if (over > 0 && release.length === 0) {
    const seen = new Set<string>();
    const unshown: string[] = [], extra: string[] = [];
    for (const p of live) {
      const d = domainOf(p);
      if (d === undefined) unshown.push(p); else if (seen.has(d)) extra.push(p); else seen.add(d);
    }
    release.push(...[...unshown.reverse(), ...extra.reverse()].slice(0, over));
  }

  return { drop, add, live: liveDomains.size, shortfall: need - add.length, release };
}

/**
 * A duration in the largest unit that still says something — the unit must
 * follow the timing profile, or the fast profile logs "lapsed 0h ago"
 * (SCREENING.md §8).
 */
function fmtSpan(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1_000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}min`;
  const h = Math.round(ms / 3_600_000);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/**
 * May the publisher delete its staging copy? At `RELEASE_AT` distinct failure
 * domains the owner assigned and has just PROVEN serve the bytes — never
 * "confirmed ever", nor live by lease alone, or this deletes the last real copy
 * (SCREENING.md §6, §13). Not the full target: repair grows the rest from the
 * holders (ARCHITECTURE.md §8.2).
 */
export function mayReleasePublisherCopy(provenDomains: number): boolean {
  return provenDomains >= RELEASE_AT;
}

export interface RejoinPlan {
  /** Foreign CIDs this node may go on serving. */
  keep: string[];
  /** Foreign CIDs to delete locally (released by their owner). */
  discard: string[];
  /** True when the absence outran the lease: copies stop counting, but are kept. */
  lapsed: boolean;
  /** Human-readable reason, for the log line that will be the only trace of this. */
  reason: string;
}

/**
 * What a returning node keeps: everything except CIDs their owner released.
 * Past `MAX_OFFLINE_MS` its copies stop COUNTING but are kept and served as
 * uncounted spares; space is reclaimed only under pressure (`planEviction`).
 * Reversed 2026-09-21 from discard-on-lapse — ARCHITECTURE.md §8.2.
 */
export function planRejoin(args: {
  /** Time since last observed service (`ProviderLedger.leaseClock`), or since registration if none. */
  offlineMs: number;
  /** Foreign CIDs currently on disk. */
  held: readonly string[];
  /** CIDs known to have been released — deleted or replaced by their owner. */
  released?: ReadonlySet<string>;
}): RejoinPlan {
  const { offlineMs, held, released } = args;
  const lapsed = offlineMs >= MAX_OFFLINE_MS;

  // Keep the bytes: over-replication is cheap, under-replication is the risk.
  // A lapse still means `liveHolders` must not count this node.
  const keep: string[] = [];
  const discard: string[] = [];
  for (const cid of held) (released?.has(cid) ? discard : keep).push(cid);

  return {
    keep,
    discard,
    lapsed,
    reason: lapsed
      ? `lease lapsed ${fmtSpan(offlineMs)} ago (max ${fmtSpan(MAX_OFFLINE_MS)}) — `
        + `keeping ${keep.length} CID(s) as uncounted spare redundancy`
        + (discard.length > 0 ? `, dropping ${discard.length} released by their owner` : '')
      : discard.length > 0
        ? `lease live — keeping ${keep.length} CID(s), dropping ${discard.length} released by their owner`
        : `lease live — keeping all ${keep.length} CID(s), no re-transfer needed`,
  };
}

/**
 * What to delete when the disk is over declared capacity — driven by space
 * pressure, never a clock, and only as much as needed. Order: owner-released,
 * then uncounted spares, then leased; oldest-touched first within each.
 */
export function planEviction(args: {
  /** Bytes currently used. */
  usedBytes: number;
  /** Bytes this node offered to provide. */
  capacityBytes: number;
  /** Candidates with their size and status, in any order. */
  held: ReadonlyArray<{ cid: string; bytes: number; leased: boolean; releasedByOwner?: boolean; lastTouched?: number }>;
}): { evict: string[]; freedBytes: number; reason: string } {
  const over = args.usedBytes - args.capacityBytes;
  if (over <= 0) {
    return { evict: [], freedBytes: 0, reason: 'within declared capacity — nothing to evict' };
  }

  const rank = (h: { leased: boolean; releasedByOwner?: boolean }): number =>
    h.releasedByOwner ? 0 : h.leased ? 2 : 1;
  const ordered = [...args.held].sort((a, b) =>
    rank(a) - rank(b) || (a.lastTouched ?? 0) - (b.lastTouched ?? 0));

  const evict: string[] = [];
  let freed = 0;
  for (const h of ordered) {
    if (freed >= over) break;
    evict.push(h.cid);
    freed += h.bytes;
  }
  return {
    evict,
    freedBytes: freed,
    reason: `over capacity by ${Math.round(over / 1e6)}MB — evicting ${evict.length} CID(s) `
      + `(released first, then uncounted spares, then leased)`,
  };
}

/**
 * Poll interval `T = base × √(P / ref)`, clamped, ±jitter: aggregate load on the
 * answering tier grows as √P rather than P (ARCHITECTURE.md §11). The jitter is
 * load-bearing — clients computing the same interval would otherwise fire
 * together. Below `refPopulation` it is `base` (± jitter).
 */
export function pollIntervalMs(
  baseMs: number,
  population: number,
  opts: {
    /** Population at which `baseMs` is the right cadence. */
    refPopulation?: number;
    maxMs?: number;
    /** Spread each caller uniformly over ±this fraction of the interval. */
    jitterFrac?: number;
    rand?: () => number;
  } = {},
): number {
  const {
    refPopulation = 100,
    maxMs = 6 * 60 * 60 * 1000,
    jitterFrac = 0.2,
    rand = Math.random,
  } = opts;

  const scale = Math.max(1, Math.sqrt(Math.max(1, population) / Math.max(1, refPopulation)));
  const scaled = Math.min(maxMs, baseMs * scale);
  const jitter = scaled * jitterFrac * (rand() * 2 - 1);
  return Math.max(1, Math.round(scaled + jitter));
}

/**
 * The evidence repair runs on: per-CID read demand and per-holder failure
 * streaks. In-memory and lossy on purpose — local observations of local use,
 * which no relay can bias and which stay bounded by what this node does.
 */
export class CustodySignals {
  /**
   * Reads per CID as a sliding window: a ring of `DEMAND_BUCKETS` counters,
   * advanced lazily on touch (no timer). Not an exponential decay, because the
   * sum must be a real rate — it is rendered.
   */
  private readonly demand = new Map<string, { buckets: number[]; startBucket: number }>();
  private readonly failures = new Map<string, number>();

  /** Which absolute bucket `now` falls in. */
  private bucketIndex(now: number): number {
    return Math.floor(now / (demandWindowMs() / DEMAND_BUCKETS));
  }

  /** Roll the ring forward to `now`, zeroing passed buckets; undefined if never read. */
  private advance(cid: string, now: number): { buckets: number[]; startBucket: number } | undefined {
    const e = this.demand.get(cid);
    if (!e) return undefined;
    const idx = this.bucketIndex(now);
    const elapsed = idx - e.startBucket;
    if (elapsed <= 0) return e;
    if (elapsed >= DEMAND_BUCKETS) {
      e.buckets.fill(0);
    } else {
      for (let k = 1; k <= elapsed; k++) e.buckets[(e.startBucket + k) % DEMAND_BUCKETS] = 0;
    }
    e.startBucket = idx;
    return e;
  }

  private key(cid: string, pub: string): string {
    return `${cid} ${pub}`;
  }

  /** Mean service time per CID (EWMA) — the other input to `concurrentReads`. */
  private readonly latencyMs = new Map<string, number>();
  /** Mean bytes per read per CID (EWMA) — what a read draws from a holder's bandwidth. */
  private readonly readBytes = new Map<string, number>();

  /** A successful read of this CID — demand, which feeds `replicaTarget`. */
  recordRead(cid: string, now: number = Date.now(), serviceMs?: number, bytes?: number): void {
    const idx = this.bucketIndex(now);
    let e = this.advance(cid, now);
    if (!e) {
      e = { buckets: new Array(DEMAND_BUCKETS).fill(0), startBucket: idx };
      this.demand.set(cid, e);
    }
    e.buckets[idx % DEMAND_BUCKETS]! += 1;
    if (serviceMs !== undefined && serviceMs > 0) {
      const prev = this.latencyMs.get(cid);
      // EWMA 0.3: tracks a change in conditions; one slow fetch does not rewrite it.
      this.latencyMs.set(cid, prev === undefined ? serviceMs : prev * 0.7 + serviceMs * 0.3);
    }
    if (bytes !== undefined && bytes > 0) {
      const prev = this.readBytes.get(cid);
      this.readBytes.set(cid, prev === undefined ? bytes : prev * 0.7 + bytes * 0.3);
    }
  }

  /** Measured service time and size of a read of `cid` — undefined fields are unmeasured. */
  readShape(cid: string): { serviceMs?: number; bytesPerRead?: number } {
    return { serviceMs: this.latencyMs.get(cid), bytesPerRead: this.readBytes.get(cid) };
  }

  /**
   * Concurrent readers, DERIVED by Little's Law (`L = λ × W`) rather than
   * counted: an in-flight gauge that leaks a decrement reports phantom load
   * forever and conscripts replicas. 0 means "no evidence", not "no demand".
   */
  concurrentReads(cid: string, now: number = Date.now()): number {
    const perWindow = this.reads(cid, now);
    const serviceMs = this.latencyMs.get(cid);
    if (perWindow <= 0 || !serviceMs || serviceMs <= 0) return 0;
    const ratePerMs = perWindow / demandWindowMs();
    return ratePerMs * serviceMs;
  }

  /** Reads in the last `demandWindowMs()` — a rate, and it falls again. */
  reads(cid: string, now: number = Date.now()): number {
    const e = this.advance(cid, now);
    if (!e) return 0;
    let sum = 0;
    for (const b of e.buckets) sum += b;
    return sum;
  }

  /** This CID's current assigned-holder target, given its current read rate. */
  targetFor(cid: string, now: number = Date.now()): number {
    return replicaTarget(this.reads(cid, now));
  }

  /**
   * Drop CIDs whose demand fell to zero; returns how many. The map is keyed by
   * CIDs any peer can make us read, so something must remove entries
   * (SCREENING.md §1).
   */
  sweepDemand(now: number = Date.now()): number {
    let removed = 0;
    for (const cid of [...this.demand.keys()]) {
      if (this.reads(cid, now) === 0) {
        this.demand.delete(cid);
        this.latencyMs.delete(cid);
        this.readBytes.delete(cid);
        removed++;
      }
    }
    return removed;
  }

  /** A holder served the bytes: clears its CONSECUTIVE-failure streak. */
  recordSuccess(cid: string, pub: string): void {
    this.failures.delete(this.key(cid, pub));
  }

  /** A holder failed to serve. Returns the new consecutive-failure count. */
  recordFailure(cid: string, pub: string): number {
    const k = this.key(cid, pub);
    const n = (this.failures.get(k) ?? 0) + 1;
    this.failures.set(k, n);
    return n;
  }

  /** Failures in a row so far. */
  failuresOf(cid: string, pub: string): number { return this.failures.get(this.key(cid, pub)) ?? 0; }

  /** Has this holder failed often enough to lose the assignment? */
  shouldEvict(cid: string, pub: string): boolean {
    return (this.failures.get(this.key(cid, pub)) ?? 0) >= FAILURES_BEFORE_EVICTION;
  }

  /** Drop every signal for a CID (deleted, replaced, or no longer tracked). */
  forget(cid: string): void {
    this.demand.delete(cid);
    this.latencyMs.delete(cid);
    this.readBytes.delete(cid);
    const prefix = `${cid} `;
    for (const k of this.failures.keys()) if (k.startsWith(prefix)) this.failures.delete(k);
  }

  clear(): void {
    this.demand.clear();
    this.latencyMs.clear();
    this.readBytes.clear();
    this.failures.clear();
  }
}
