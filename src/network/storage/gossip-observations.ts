/**
 * What receipts leave behind on this node: the per-provider window of this
 * node's OWN spot-check receipts behind the displayed score (a stranger's no
 * longer count — DECISIONS.md D7), and holder addresses per own CID for
 * targeted retrieval, from any receipt (routing only). Both are keyed by values
 * a receipt carries (`providerPub`, `cid`, `providerSmokeAddr` — the reader's
 * word on a third-party receipt), so each is admitted only for parties we
 * already know, capped, and swept (SCREENING.md §1;
 * docs/research/2026-09-26/D-presence-topology.md).
 */

import { MAX_REPLICA_TARGET } from '../../engine/content/custody';
import { appendWindowed } from './receipts';
import type { StorageReceipt } from './types';

/** Receipts kept per provider inside one window — enough for a score, bounded whatever arrives. */
export const MAX_SCORE_RECEIPTS_PER_PROVIDER = 256;

/**
 * Holder addresses kept per own CID. Twice the replica cap: holders churn, and
 * "ever confirmed" outgrows "live" before repair catches up.
 */
export const MAX_ADDRS_PER_CID = 2 * MAX_REPLICA_TARGET;

export interface GossipObservationDeps {
  /** A provider held on chain or discovered — anything else is a name an outsider made up. */
  isKnownProvider: (pub: string) => boolean;
  /** Is this an own CID we track custody for? */
  isTracked: (cid: string) => boolean;
  /** The address we already hold for a provider (chain/discovery + presence). */
  knownAddrOf: (pub: string) => string | undefined;
  /** How long a receipt stays in the score window. */
  windowMs: () => number;
}

export class GossipObservations {
  /** This node's own spot-check receipts per KNOWN provider, one window rolling, capped. */
  private readonly receipts = new Map<string, StorageReceipt[]>();
  /** Holder addresses per TRACKED CID, most recently seen last, capped. */
  private readonly cidAddrs = new Map<string, Set<string>>();

  constructor(private readonly deps: GossipObservationDeps) {}

  /**
   * Add an own spot-check receipt to its provider's window; returns the window,
   * or undefined when the provider is unknown (nothing is stored for it).
   */
  recordScore(receipt: StorageReceipt, now: number = Date.now()): StorageReceipt[] | undefined {
    if (!this.deps.isKnownProvider(receipt.providerPub)) return undefined;
    const list = appendWindowed(this.receipts.get(receipt.providerPub), receipt, now - this.deps.windowMs());
    // Newest arrivals win: the window is display-only, so an outsider flooding
    // it can skew a score but not grow it.
    const kept = list.length > MAX_SCORE_RECEIPTS_PER_PROVIDER
      ? list.slice(list.length - MAX_SCORE_RECEIPTS_PER_PROVIDER)
      : list;
    this.receipts.set(receipt.providerPub, kept);
    return kept;
  }

  receiptsFor(pub: string): StorageReceipt[] {
    return this.receipts.get(pub) || [];
  }

  /**
   * The address a success receipt may teach us, or undefined. `providerSmokeAddr`
   * is signed by the REQUESTER, who is not the provider on a third-party
   * receipt, so it is believed only for a known provider, and only when it is
   * the address we already hold for it (a self-receipt has just set that — see
   * `StorageManager.handleReceipt`). A free-form address from any signed
   * receipt used to become a read route and a fallback peer.
   */
  routableAddr(receipt: StorageReceipt): string | undefined {
    const addr = receipt.providerSmokeAddr;
    if (typeof addr !== 'string' || !addr) return undefined;
    if (!this.deps.isKnownProvider(receipt.providerPub)) return undefined;
    return this.deps.knownAddrOf(receipt.providerPub) === addr ? addr : undefined;
  }

  /** Remember a holder address for an own CID; ignored for CIDs we do not track. */
  learnAddr(cid: string, addr: string): void {
    if (!this.deps.isTracked(cid)) return;
    let set = this.cidAddrs.get(cid);
    if (!set) this.cidAddrs.set(cid, (set = new Set()));
    set.delete(addr);              // re-insert: most recently confirmed last
    set.add(addr);
    while (set.size > MAX_ADDRS_PER_CID) set.delete(set.values().next().value as string);
  }

  addrsFor(cid: string): Set<string> | undefined {
    return this.cidAddrs.get(cid);
  }

  forgetCid(cid: string): void {
    this.cidAddrs.delete(cid);
  }

  /**
   * Carry an old CID's holders to its replacement. The owner calls this before
   * it starts tracking `newCid`, so the tracked check is skipped here; `sweep`
   * still removes it if tracking never follows.
   */
  moveCid(oldCid: string, newCid: string): void {
    const old = this.cidAddrs.get(oldCid);
    if (!old) return;
    this.cidAddrs.delete(oldCid);
    const set = this.cidAddrs.get(newCid) ?? new Set<string>();
    for (const a of old) { set.delete(a); set.add(a); }
    while (set.size > MAX_ADDRS_PER_CID) set.delete(set.values().next().value as string);
    this.cidAddrs.set(newCid, set);
  }

  /**
   * Removers: windows past their cutoff, providers no longer known, CIDs no
   * longer tracked. Runs on the existing observation sweep.
   */
  sweep(now: number = Date.now()): void {
    const cutoff = now - this.deps.windowMs();
    for (const [pub, list] of [...this.receipts]) {
      const kept = this.deps.isKnownProvider(pub) ? list.filter(r => r.timestamp > cutoff) : [];
      if (kept.length === 0) this.receipts.delete(pub);
      else if (kept.length !== list.length) this.receipts.set(pub, kept);
    }
    for (const cid of [...this.cidAddrs.keys()]) {
      if (!this.deps.isTracked(cid)) this.cidAddrs.delete(cid);
    }
  }

  clear(): void {
    this.receipts.clear();
    this.cidAddrs.clear();
  }

  /** Sizes, for tests and the scale invariant's "what removes it" check. */
  sizes(): { providers: number; cids: number } {
    return { providers: this.receipts.size, cids: this.cidAddrs.size };
  }
}
