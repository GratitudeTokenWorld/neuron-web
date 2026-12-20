/**
 * When to drop a WebRTC connection that never opened. smoke keeps one
 * RTCPeerConnection per peer and removes it only on ICE "disconnected" — never
 * on "failed", and never when negotiation stalled (a lost description, or both
 * sides' candidates lost: MEASURED in T9 traces, 2026-12-20, ICE never left
 * "new"). Every later dial to that peer then reuses the dead connection and
 * times out, in both directions, until a page reload. Dropping it lets the next
 * dial negotiate afresh.
 */

/** smoke's own wait for a data channel to open (`webrtc.mjs` → connect). */
export const DIAL_TIMEOUT_MS = 4_000;

/** A failure older than this says nothing about the connection there is now. */
export const STALE_FAILURE_MS = 10 * 60_000;

/** smoke's dial timeout — the channel never opened — as opposed to a slow or failed answer on an open one. */
export function isDialTimeout(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /^Connection to '[^']+' timed out$/.test(msg);
}

export class DialHealth {
  /** Peer → start of the earliest dial that timed out with no channel opened since. */
  readonly #failingSince = new Map<string, number>();
  /** Peer → when its connection was dropped: dials started before it used the old one. */
  readonly #droppedAt = new Map<string, number>();
  #lastPrune = 0;

  /** A channel to `peer` opened: whatever failed before was negotiation still in progress. */
  opened(peer: string): void {
    this.#failingSince.delete(peer);
  }

  /**
   * A dial to `peer` begun at `startedAt` timed out at `now`. True when the
   * connection should be dropped: a dial begun a whole dial window after the
   * first failure also failed, so negotiation had ≥ 2 windows and got nowhere
   * (a healthy connection opens a channel in milliseconds; a fresh one took
   * ~2 s through the relay). Dials of one burst share one connection and count once.
   */
  timedOut(peer: string, startedAt: number, now: number): boolean {
    this.#prune(now);
    if ((this.#droppedAt.get(peer) ?? -Infinity) >= startedAt) return false;
    const since = this.#failingSince.get(peer);
    if (since === undefined || startedAt < since) {
      this.#failingSince.set(peer, Math.min(startedAt, since ?? Infinity));
      return false;
    }
    if (startedAt - since < DIAL_TIMEOUT_MS) return false;
    this.#failingSince.delete(peer);
    this.#droppedAt.set(peer, now);
    return true;
  }

  get tracked(): number { return this.#failingSince.size + this.#droppedAt.size; }

  /** The removers: a drop matters only to dials in flight, a failure only while recent. */
  #prune(now: number): void {
    if (now - this.#lastPrune < DIAL_TIMEOUT_MS) return;
    this.#lastPrune = now;
    for (const [p, t] of this.#droppedAt) if (now - t > 2 * DIAL_TIMEOUT_MS) this.#droppedAt.delete(p);
    for (const [p, t] of this.#failingSince) if (now - t > STALE_FAILURE_MS) this.#failingSince.delete(p);
  }
}
