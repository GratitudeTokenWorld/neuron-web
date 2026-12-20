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
   * (failure-domain.ts). Fed free by existing spot checks and reads; `deviceId`
   * is only a hint.
   */
  private readonly correlation = new FailureCorrelation();
  private cache?: { map: Map<string, string>; at: number };

  constructor(private readonly deps: {
    /** Every known provider key — inference runs once over these, not per CID. */
    knownProviders: () => Iterable<string>;
    providerOf: (pub: string) => { deviceId?: string } | undefined;
    /** The human behind a key (EngineLedger.rootOf): one person's devices are ONE copy, never several. */
    rootOf?: (pub: string) => string;
    hasSubs?: (pub: string) => boolean;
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
   * Fallback failure domain: `deviceId` when declared, else the pub. Known
   * ceiling: one operator's many machines or VMs look independent here; that
   * needs evidence we do not collect (ASN, topology, attested hardware).
   */
  private providerDomain(pub: string): string {
    const p = this.deps.providerOf(pub);
    return p?.deviceId ? `dev:${p.deviceId}` : `pub:${pub}`;
  }

  /**
   * Inferred failure domains (failure-domain.ts): self-asserted `deviceId` may
   * only MERGE holders; observed co-failure separates them. CACHED node-wide —
   * per-CID inference cost 41 ms a call (SCREENING.md §1e), and week-long
   * co-failure history cannot change materially within a quarter tick.
   */
  domainOf(): (pub: string) => string {
    const now = Date.now();
    const ttl = STORAGE_TICK_MS / 4;
    if (!this.cache || now - this.cache.at > ttl) {
      this.cache = {
        at: now,
        map: inferDomains({
          holders: [...this.deps.knownProviders()],
          correlation: this.correlation,
          declared: pub => {
            const p = this.deps.providerOf(pub);
            const root = this.deps.rootOf?.(pub) ?? pub;
            const hints = p?.deviceId ? [`dev:${p.deviceId}`] : [];
            // A sub-account's device, and the main's own key when it has devices, share one human's group.
            if (root !== pub || this.deps.hasSubs?.(pub)) hints.push(`human:${root}`);
            return hints;
          },
        }),
      };
    }
    const map = this.cache.map;
    // An unknown holder still gets a stable identity.
    return pub => map.get(pub) ?? this.providerDomain(pub);
  }

  /**
   * Live-lease holders, counted by failure DOMAIN — the ONLY count that may
   * satisfy a redundancy target (ARCHITECTURE.md §8.2 rule 3). Domains, not
   * keys — must agree with `planRepair` and `selectProviders`.
   */
  liveHolderCount(confirmed: Iterable<string>, isLive: (pub: string) => boolean): number {
    const live = liveHolders(confirmed, isLive);
    const domain = this.domainOf();
    return new Set(live.map(domain)).size;
  }
}
