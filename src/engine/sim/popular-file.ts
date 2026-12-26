/**
 * How many copies does a very popular file need? (Lucian, 2026-12-21: "we may
 * need way more copies for big demand files".)
 *
 * Three separate questions, because a copy nobody can find serves nobody:
 *  1. **Finding** — the chance that the peers a reader asks include a holder,
 *     without a list and with the owner's signed one (D32 (a)).
 *  2. **Waste** — bytes sent per byte read. A read asks up to 8 peers for the
 *     whole block at once and cannot cancel the losers (network/smoke-store.ts
 *     → `retrieveWithSource`), so this is up to 8.
 *  3. **Capacity** — copies needed so the slowest reader of a crowd waits at
 *     most a target, with and without readers passing the file on.
 *
 * Fluid model, one-second steps, first come first served. Inputs are ASSUMED
 * unless a test measures them; nothing here comes from real traffic.
 */

/** Chance that at least one of `asked` distinct providers, drawn at random from `providers`, is one of `copies` holders. */
export function findChance(providers: number, copies: number, asked: number): number {
  let miss = 1;
  for (let i = 0; i < Math.min(asked, providers); i++) {
    miss *= Math.max(0, providers - copies - i) / (providers - i);
  }
  return 1 - miss;
}

export interface ListedRead {
  providers: number;
  copies: number;
  /** ASSUMED share of the listed holders that answer but no longer have the file (the offline ones presence already removes). */
  stale: number;
  askedListed: number;
  /** Peers asked without a list, as before D32 (a). */
  askedToday: number;
}

/**
 * D32 (a): the chance a FIRST block read finds a holder when the owner's list
 * is asked besides the peers asked today. A repeat does better: failed entries
 * have been dropped (network/storage/listed-holders.ts).
 */
export function listFindChance(r: ListedRead): number {
  const live = r.copies - Math.round(r.copies * r.stale);
  const missList = 1 - findChance(r.copies, live, r.askedListed);
  return 1 - missList * (1 - findChance(r.providers, live, r.askedToday));
}

export interface Crowd {
  /** People who open the file. */
  readers: number;
  /** Arrivals decay from a burst with this time constant, seconds: a post reaching its followers. */
  tauSec: number;
  fileBytes: number;
  /** Upload speed of one holder, or of one reader, bytes/s. */
  uplink: number;
  /** Fastest one reader can receive, bytes/s. */
  downlink: number;
  /** Bytes sent per byte read. */
  sentPerRead: number;
  /** Share of its upload a reader gives to passing the file on (0 = readers do not serve). */
  readerShare: number;
  /** How long a reader stays online after its own read, seconds. */
  staySec: number;
}

export interface CrowdResult {
  /** Longest any reader waited, seconds. */
  worstWaitSec: number;
  /** Share of all bytes that the leased holders sent. */
  holderShare: number;
}

export function serveCrowd(c: Crowd, copies: number): CrowdResult {
  const minSec = c.fileBytes / c.downlink;
  let arrived = 0, done = 0, worst = 0, fromHolders = 0;
  const arrivedAt: number[] = [], doneAt: number[] = [];
  let oldest = 0;                       // the second whose arrivals are being completed
  for (let t = 0; t < 200_000 && done < c.readers - 0.5; t++) {
    arrived = c.readers * (1 - Math.exp(-(t + 1) / c.tauSec));
    if (t > 20 * c.tauSec) arrived = c.readers;
    arrivedAt.push(arrived);
    const left = t - Math.ceil(c.staySec);
    const online = done - (left >= 0 ? doneAt[left]! : 0);
    const holders = copies * c.uplink;
    const supply = (holders + online * c.uplink * c.readerShare) / c.sentPerRead;
    const waiting = arrived - done;
    const served = Math.min(supply, waiting * c.downlink) / c.fileBytes;
    const now = Math.min(waiting, served);
    if (supply > 0) fromHolders += now * Math.min(1, holders / c.sentPerRead / supply);
    done += now;
    doneAt.push(done);
    while (oldest < t && arrivedAt[oldest]! <= done) oldest++;
    worst = Math.max(worst, t - oldest);
  }
  return { worstWaitSec: Math.max(worst, minSec), holderShare: fromHolders / Math.max(1, done) };
}

/** Fewest copies that keep the worst wait at or under `maxWaitSec`. */
export function copiesNeeded(c: Crowd, maxWaitSec: number, ceiling = 1 << 24): number {
  let lo = 1, hi = 1;
  while (serveCrowd(c, hi).worstWaitSec > maxWaitSec) { lo = hi + 1; hi *= 2; if (hi > ceiling) return Infinity; }
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (serveCrowd(c, mid).worstWaitSec <= maxWaitSec) hi = mid; else lo = mid + 1;
  }
  return hi;
}

/**
 * Copies of the file one reader passes on before leaving. Above 1 the audience
 * carries itself whatever its size; below 1 holders carry the rest.
 */
export function passOnRatio(c: Pick<Crowd, 'uplink' | 'readerShare' | 'staySec' | 'fileBytes' | 'sentPerRead'>): number {
  return (c.uplink * c.readerShare * c.staySec) / (c.fileBytes * c.sentPerRead);
}
