/**
 * Failure domains of holders, and the live-holder count that depends on them.
 * Owns the co-failure history (failure-domain.ts) and the node-wide domain
 * cache built from it.
 */

import { STORAGE_TICK_MS } from '../../engine/content/provider-ledger';
import { liveHolders } from '../../engine/content/custody';
import { FailureCorrelation, inferDomains } from '../../engine/content/failure-domain';

export class FailureDomains {
  /**
   * Observed co-failure between holders — how independence is judged
   * (failure-domain.ts). Fed free by existing spot checks and reads.
   */
  private readonly correlation = new FailureCorrelation();
  private cache?: { map: Map<string, string>; at: number };

  constructor(private readonly deps: {
    /** Every known provider and holder, held or discovered — inference runs once over these, not per CID. */
    knownProviders: () => Iterable<string>;
    providerOf: (pub: string) => object | undefined;
    /** The attested human behind a key, or undefined while it is not shown (holder-proofs.ts): one person's devices are ONE copy. */
    humanOf: (pub: string) => string | undefined;
    /** Backing keys the holder has PROVEN it belongs to. */
    groupsOf?: (pub: string) => Iterable<string>;
    /**
     * Holders kept but not counted for now: paused longer than a lease (D33.3). Asked on every lookup, never cached,
     * and outside `declared`, so a holder that resumes counts at once and still merges with its human's other keys.
     */
    uncounted?: (pub: string) => boolean;
  }) {}

  /**
   * One observation of a KNOWN provider (`providerOf`). Receipts can name any
   * key, and the history is keyed by it, so an unknown name records nothing —
   * it could not be placed or counted anyway (SCREENING.md §1).
   */
  record(pub: string, ok: boolean, now: number = Date.now()): void {
    if (!this.deps.providerOf(pub)) return;
    this.correlation.record(pub, ok, now);
  }

  forget(pub: string): void {
    this.correlation.forget(pub);
  }

  /**
   * The co-failure history's remover: holders silent for the retention window
   * (`FailureCorrelation.sweep`) and providers no longer known. Without it only
   * CALIBRATED providers were ever forgotten. Returns how many were dropped.
   */
  sweep(now: number = Date.now()): number {
    let removed = this.correlation.sweep(now);
    for (const pub of this.correlation.holders()) {
      if (!this.deps.providerOf(pub)) { this.correlation.forget(pub); removed++; }
    }
    if (removed > 0) this.invalidate();
    return removed;
  }

  /** Holders with co-failure history (tests, the scale invariant). */
  trackedHolders(): number {
    return this.correlation.holders().length;
  }

  /** Drop the cached inference, so the next lookup rebuilds it. */
  invalidate(): void {
    this.cache = undefined;
  }

  /**
   * Inferred failure domains (failure-domain.ts): proven hints and observed
   * co-failure merge holders; a `deviceId` anyone may copy does not. Undefined
   * for a holder whose human is not shown: it counts for nothing (D33.2); so does one
   * paused longer than a lease (D33.3).
   * CACHED node-wide — per-CID inference cost 41 ms a call (SCREENING.md §1e),
   * and week-long co-failure history cannot change materially within a quarter
   * tick; new proofs and newly known holders rebuild it.
   */
  domainOf(): (pub: string) => string | undefined {
    return pub => {
      if (this.deps.humanOf(pub) === undefined || this.deps.uncounted?.(pub)) return undefined;
      return this.inferred().get(pub) ?? this.inferred(pub).get(pub);
    };
  }

  private inferred(missing?: string): Map<string, string> {
    const now = Date.now();
    if (!this.cache || missing !== undefined || now - this.cache.at > STORAGE_TICK_MS / 4) {
      this.cache = {
        at: now,
        map: inferDomains({
          // `missing` joins the holders the cache already had, or two unlisted ones would evict each other for ever.
          holders: [...new Set([...this.deps.knownProviders(), ...(missing !== undefined ? [...(this.cache?.map.keys() ?? []), missing] : [])])],
          correlation: this.correlation,
          declared: pub => {
            const human = this.deps.humanOf(pub);
            return [...(human !== undefined ? [`human:${human}`] : []), ...[...(this.deps.groupsOf?.(pub) ?? [])].map(g => `backing:${g}`)];
          },
        }),
      };
    }
    return this.cache.map;
  }

  /**
   * Live-lease holders, counted by failure DOMAIN — the ONLY count that may
   * satisfy a redundancy target (ARCHITECTURE.md §8.2 rule 3). Domains, not
   * keys — must agree with `planRepair` and `selectProviders`.
   */
  liveHolderCount(confirmed: Iterable<string>, isLive: (pub: string) => boolean): number {
    const live = liveHolders(confirmed, isLive);
    const domain = this.domainOf();
    return new Set(live.map(domain).filter(d => d !== undefined)).size;
  }
}
