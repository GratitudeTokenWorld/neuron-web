/**
 * Receipts are nominations, never evidence (DECISIONS.md 2026-12-19, D7).
 * A storage receipt — a holder's "I cached it" or a reader's "it served me" —
 * is signed by a key, and keys are free: counted as evidence, ten fake
 * providers kept themselves "live" and repair placed no real copy
 * (docs/research/2026-09-26/C-liveness-timestamps.md, Q3: 13–40 of 40 objects
 * lost). So a receipt only queues the named holder for the OWNER's own probe
 * (fetch + hash check); the probe's result is the evidence.
 *
 * Keyed by an own CID and a provider an outsider names, so it is bounded three
 * ways: the caller admits only tracked CIDs and providers it already has a
 * reason to probe (assigned, or a confirmed holder); at most
 * `MAX_NOMINATIONS_PER_CID` per CID; at most `MAX_PROBES_IN_FLIGHT` probes at
 * once. Each (CID, provider) is probed at most once per cooldown, and an entry
 * is removed once its cooldown has passed (`sweep`) or its CID is untracked.
 */

import { MAX_CONFIRMED_PER_CID } from './confirmed-holders';
import { spotCheckBaseMs } from './types';

/** Entries per own CID — the confirmed-set cap, since only assigned or confirmed holders are nominated. */
export const MAX_NOMINATIONS_PER_CID = MAX_CONFIRMED_PER_CID;

/**
 * Probes at once, node-wide. ASSUMED, not measured: one root fetch each, and a
 * publish's ~10 holders confirm within seconds of each other; the rest queue.
 */
export const MAX_PROBES_IN_FLIGHT = 8;

/**
 * The least time between two probes of one (CID, provider): bounds the fetches
 * a stranger's receipts can make the owner do. A fraction of the timing
 * profile (SCREENING.md §8): 5 min at production timing, 5 s under `fast`.
 */
export const nominationCooldownMs = (): number => Math.max(5_000, spotCheckBaseMs() / 12);

/** One nominated (CID, provider). */
export interface Nomination {
  /**
   * The holder's OWN receipt said it holds the CID for this owner (requester =
   * provider, `ownerPub` = the tracked owner). Only a bound nomination may be
   * admitted as a holder; a reader's receipt can only prompt a probe.
   */
  bound: boolean;
  /** Address from the holder's own fresh signed receipt — routing only; the probe's hash check is the proof. */
  addr?: string;
  /** That receipt's signed time (the provider's clock — T3), so an older address never overwrites a newer one. */
  addrTs?: number;
  state: 'queued' | 'probing' | 'cooling';
  /** When the last probe finished (cooling), else when nominated. */
  at: number;
}

export interface NominationDeps {
  /** Is this an own CID we track custody for? Anything else is not ours to probe. */
  isTracked: (cid: string) => boolean;
  /** The owner's own probe of `pub` for `cid`; it records whatever it observed. */
  probe: (cid: string, pub: string, n: Readonly<Nomination>) => Promise<void>;
  cooldownMs?: () => number;
}

export class Nominations {
  private readonly byCid = new Map<string, Map<string, Nomination>>();
  /** Queued (CID, provider) pairs in arrival order; each also has a `queued` entry above. */
  private readonly queue: Array<[string, string]> = [];
  /** Resolvers waiting on a queued or running probe, per entry. */
  private readonly waiters = new Map<Nomination, Array<() => void>>();
  private inFlight = 0;

  constructor(private readonly deps: NominationDeps) {}

  private cooldown(): number {
    return (this.deps.cooldownMs ?? nominationCooldownMs)();
  }

  /**
   * Nominate `pub` for `cid`. Returns a promise that settles once the probe this
   * nomination joined has finished, or `undefined` when it starts or joins no
   * probe (untracked CID, cooling down, or the CID's entries are full).
   */
  nominate(
    cid: string, pub: string, opts: { bound: boolean; addr?: string; addrTs?: number }, now: number = Date.now(),
  ): Promise<void> | undefined {
    if (!this.deps.isTracked(cid)) return undefined;
    let forCid = this.byCid.get(cid);
    let n = forCid?.get(pub);
    if (n) {
      // A holder's own word upgrades a reader's; never the reverse.
      if (opts.bound) {
        n.bound = true;
        if (opts.addr && (opts.addrTs ?? -Infinity) > (n.addrTs ?? -Infinity)) { n.addr = opts.addr; n.addrTs = opts.addrTs; }
      }
      if (n.state === 'cooling') {
        if (now - n.at < this.cooldown()) return undefined;
        n.state = 'queued';
        this.queue.push([cid, pub]);
      }
    } else {
      if (forCid && forCid.size >= MAX_NOMINATIONS_PER_CID) return undefined;
      if (!forCid) this.byCid.set(cid, (forCid = new Map()));
      n = { bound: opts.bound, addr: opts.addr, addrTs: opts.addrTs, state: 'queued', at: now };
      forCid.set(pub, n);
      this.queue.push([cid, pub]);
    }
    const entry = n;
    const done = new Promise<void>(resolve => {
      const list = this.waiters.get(entry) ?? [];
      list.push(resolve);
      this.waiters.set(entry, list);
    });
    this.pump();
    return done;
  }

  /** Did `pub`'s own receipt say it holds `cid` for this owner, still remembered here? */
  isBound(cid: string, pub: string): boolean {
    return this.byCid.get(cid)?.get(pub)?.bound === true;
  }

  private pump(): void {
    while (this.inFlight < MAX_PROBES_IN_FLIGHT && this.queue.length > 0) {
      const [cid, pub] = this.queue.shift()!;
      const n = this.byCid.get(cid)?.get(pub);
      if (!n || n.state !== 'queued') continue;
      n.state = 'probing';
      this.inFlight++;
      void this.deps.probe(cid, pub, n)
        .catch(() => { /* the probe records its own outcome; nothing to add here */ })
        .finally(() => {
          this.inFlight--;
          n.state = 'cooling';
          n.at = Date.now();
          for (const resolve of this.waiters.get(n) ?? []) resolve();
          this.waiters.delete(n);
          this.pump();
        });
    }
  }

  /** The remover: entries whose cooldown has passed, and every entry of a CID no longer tracked. */
  sweep(now: number = Date.now()): void {
    const cooldown = this.cooldown();
    for (const [cid, forCid] of [...this.byCid]) {
      if (!this.deps.isTracked(cid)) { this.forgetCid(cid); continue; }
      for (const [pub, n] of [...forCid]) {
        if (n.state === 'cooling' && now - n.at >= cooldown) forCid.delete(pub);
      }
      if (forCid.size === 0) this.byCid.delete(cid);
    }
  }

  /** Forget a CID's entries now (it was untracked); a running probe finishes and is dropped. */
  forgetCid(cid: string): void {
    const forCid = this.byCid.get(cid);
    if (!forCid) return;
    this.byCid.delete(cid);
    for (const n of forCid.values()) if (n.state === 'queued') this.release(n);
    this.dropQueued(c => c === cid);
  }

  clear(): void {
    for (const forCid of this.byCid.values()) {
      for (const n of forCid.values()) if (n.state === 'queued') this.release(n);
    }
    this.byCid.clear();
    this.queue.length = 0;
  }

  /** A queued entry that will never be probed: settle whoever waits on it. */
  private release(n: Nomination): void {
    n.state = 'cooling';
    for (const resolve of this.waiters.get(n) ?? []) resolve();
    this.waiters.delete(n);
  }

  private dropQueued(match: (cid: string) => boolean): void {
    for (let i = this.queue.length - 1; i >= 0; i--) if (match(this.queue[i]![0])) this.queue.splice(i, 1);
  }

  /** Sizes, for tests and the scale invariant's "what removes it" check. */
  sizes(): { cids: number; entries: number; queued: number; inFlight: number } {
    let entries = 0;
    for (const m of this.byCid.values()) entries += m.size;
    return { cids: this.byCid.size, entries, queued: this.queue.length, inFlight: this.inFlight };
  }
}
