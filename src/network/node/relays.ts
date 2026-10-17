/**
 * The relays a node queries and keeps alive: the HTTP bases archive queries go
 * to (and the base → multiaddr map that lets a query's per-base outcome reach
 * the relay registry), plus the periodic liveness pass.
 */

/** How often the known-relay table is re-checked (dial or confirm each entry). */
export const RELAY_LIVENESS_INTERVAL_MS = 5 * 60 * 1000;

export interface RelayBaseSources {
  /** Addresses from the community relay registry. */
  knownRelayAddrs(): Iterable<string>;
  /** Baked bootstrap multiaddrs. */
  bootstrapAddrs(): Iterable<string>;
  /** Multiaddr → HTTP base ('' when it has none). */
  httpBase(addr: string): string;
  /** ⚠ DEV ONLY (dev-relay-proxy.ts): proxied bases; empty in builds. */
  devBases(): Iterable<string>;
}

export interface RelayOutcomeSink {
  recordRelaySeen(addr: string): void;
  markRelayFailed(addr: string): Promise<void>;
}

/** Owns the HTTP base → multiaddr map; rebuilt on every `bases()` call. */
export class RelayBases {
  private readonly baseAddr = new Map<string, string>();

  constructor(private readonly src: RelayBaseSources, private readonly sink: RelayOutcomeSink) {}

  /** Relay HTTP bases for archive queries: known relays + baked bootstraps + '' (same-origin). */
  bases(): string[] {
    const addrs = new Set<string>();
    for (const a of this.src.knownRelayAddrs()) if (a) addrs.add(a);
    for (const a of this.src.bootstrapAddrs()) addrs.add(a);
    const bases = new Set<string>(['']);
    this.baseAddr.clear();
    for (const a of addrs) {
      const base = this.src.httpBase(a);
      if (base) this.baseAddr.set(base, a);
      bases.add(base);
    }
    // ⚠ DEV ONLY, REMOVE BEFORE PRODUCTION (dev-relay-proxy.ts): proxied bases
    // for the HTTPS tunnel, where raw-IP `http://` is mixed content. Empty in builds.
    for (const b of this.src.devBases()) bases.add(b);
    return [...bases];
  }

  /**
   * Feed an archive query's per-base outcome into the relay registry, so a dead
   * base is retired after RELAY_FAIL_EVICT consecutive failures instead of being
   * queried forever. The same-origin base ('') has no addr and is never reported.
   */
  report(base: string, ok: boolean): void {
    const addr = this.baseAddr.get(base);
    if (!addr) return;
    if (ok) this.sink.recordRelaySeen(addr);
    else void this.sink.markRelayFailed(addr);
  }
}

export interface RelayLivenessDeps {
  relays(): Iterable<{ addr: string; peerId: string; announcerPub: string }>;
  connectedPeerIds(): Iterable<string>;
  dial(addr: string): Promise<void>;
  upsert(addr: string, announcerPub: string): Promise<void>;
  markFailed(addr: string): Promise<void>;
}

/**
 * One liveness pass: a connected relay is confirmed, an unconnected one is
 * dialled — confirmed on success, failure-counted otherwise. Sequential, so a
 * large table costs time rather than a dial burst.
 */
export async function checkRelayLivenessWith(deps: RelayLivenessDeps): Promise<void> {
  const connected = new Set(deps.connectedPeerIds());
  for (const r of deps.relays()) {
    if (connected.has(r.peerId)) {
      await deps.upsert(r.addr, r.announcerPub);
    } else {
      try {
        await deps.dial(r.addr);
        await deps.upsert(r.addr, r.announcerPub);
      } catch {
        await deps.markFailed(r.addr);
      }
    }
  }
}
