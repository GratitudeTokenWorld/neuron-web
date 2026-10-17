/**
 * ICE servers for smoke's own WebRTC stack (libp2p's circuit relay does nothing
 * for it). STUN alone cannot cross symmetric NAT (every mobile carrier), so TURN
 * credentials are minted, time-limited, by a relay (`GET /turn-credentials`) —
 * the shared secret never reaches the bundle (CLOUD.md → TURN). Cached until
 * shortly before expiry; STUN-only is the fallback, never no connectivity.
 * A plain `turn:` URL is fine from HTTPS — mixed-content rules skip ICE servers.
 * STUN is our own relays' coturn (3478), never a third party: every ICE
 * candidate gathering would otherwise report each client's IP to one company.
 */

declare const __BOOTSTRAP_ADDRS__: string[] | undefined;
const RELAY_STUN_PORT = 3478;

/** Cache lifetime when no relay reports a ttl. */
export const ICE_CACHE_DEFAULT_MS = 10 * 60_000;

/** `stun:<host>:3478` for each distinct relay host in `/ip4|ip6|dns|dns4|dns6/<host>/…` multiaddrs. */
export function stunServersFromBootstrap(addrs: readonly string[]): RTCIceServer[] {
  const urls = new Set<string>();
  for (const a of addrs) {
    const m = /^\/(ip4|ip6|dns|dns4|dns6)\/([^/]+)\//.exec(a);
    if (!m) continue;
    const host = m[1] === 'ip6' ? `[${m[2]}]` : m[2]!;
    urls.add(`stun:${host}:${RELAY_STUN_PORT}`);
  }
  return urls.size > 0 ? [{ urls: [...urls] }] : [];
}

/** How soon to re-ask for TURN when no relay minted credentials. */
export const ICE_RETRY_NO_TURN_MS = 30_000;

/** When a cache built at `now` expires: the default, or 90% of the shortest ttl (seconds). */
export function iceCacheUntil(now: number, ttlsSec: readonly number[]): number {
  let until = now + ICE_CACHE_DEFAULT_MS;
  for (const ttl of ttlsSec) if (ttl) until = Math.min(until, now + ttl * 900);   // 90% of ttl, in ms
  return until;
}

type TurnReply = { urls?: string[]; username?: string; credential?: string; ttl?: number };

/** Our STUN, then whatever TURN credentials the configured relays mint, cached to `iceCacheUntil`. */
export class IceServerCache {
  #bases: string[] = [];
  #cache: { servers: RTCIceServer[]; until: number } | null = null;

  constructor(
    private readonly stun: readonly RTCIceServer[],
    private readonly fetchFn: (url: string, init: RequestInit) => Promise<Response> = (u, i) => fetch(u, i),
    private readonly now: () => number = Date.now,
  ) {}

  setBases(bases: readonly string[]): void {
    this.#bases = bases.filter(Boolean);
    this.#cache = null;                       // re-mint against the new set
  }

  async servers(): Promise<RTCIceServer[]> {
    const now = this.now();
    if (this.#cache && this.#cache.until > now) return this.#cache.servers;
    const servers: RTCIceServer[] = [...this.stun];
    const ttls: number[] = [];
    await Promise.all(this.#bases.map(async (base) => {
      try {
        const res = await this.fetchFn(`${base}/turn-credentials`, { signal: AbortSignal.timeout(4000) });
        if (!res.ok) return;
        const c = await res.json() as TurnReply;
        if (!c.urls?.length || !c.username || !c.credential) return;
        servers.push({ urls: c.urls, username: c.username, credential: c.credential });
        if (c.ttl) ttls.push(c.ttl);
      } catch { /* this relay serves no TURN — another may */ }
    }));
    // No TURN minted (every relay down or TURN-less): retry soon rather than
    // pinning a STUN-only list — symmetric-NAT peers have no path without TURN.
    const minted = servers.length > this.stun.length;
    this.#cache = { servers, until: minted || this.#bases.length === 0 ? iceCacheUntil(now, ttls) : now + ICE_RETRY_NO_TURN_MS };
    return servers;
  }
}

const shared = new IceServerCache(stunServersFromBootstrap(
  typeof __BOOTSTRAP_ADDRS__ !== 'undefined' && Array.isArray(__BOOTSTRAP_ADDRS__) ? __BOOTSTRAP_ADDRS__ : []));

/** Relay HTTP bases to mint TURN credentials from. Set by the node on start. */
export function setTurnCredentialBases(bases: readonly string[]): void {
  shared.setBases(bases);
}

export function iceServers(): Promise<RTCIceServer[]> {
  return shared.servers();
}
