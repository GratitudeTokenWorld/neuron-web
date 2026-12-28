/**
 * Which holder lost which own file in the last day. A device that takes a file, drops it and says so each hour would
 * cost its owner an upload an hour if it were asked again first. In memory: O(own files × their holders), gone in a day.
 */

/** Not asked first for this long. ASSUMED. */
export const DROPPED_MS = 24 * 60 * 60 * 1000;

export class DroppedCopies {
  private readonly at = new Map<string, Map<string, number>>();

  note(cid: string, pub: string, now = Date.now()): void {
    const by = this.at.get(cid) ?? new Map<string, number>();
    this.at.set(cid, by);
    by.set(pub, now);
  }

  of(cid: string, now = Date.now()): Set<string> {
    return new Set([...this.at.get(cid) ?? []].filter(([, t]) => now - t < DROPPED_MS).map(([pub]) => pub));
  }

  sweep(now: number): void {
    for (const [cid, by] of this.at) {
      for (const [pub, t] of by) if (now - t >= DROPPED_MS) by.delete(pub);
      if (by.size === 0) this.at.delete(cid);
    }
  }
}
