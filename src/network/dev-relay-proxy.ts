/**
 * ⚠ DEV-SERVER ONLY — MUST BE REMOVED BEFORE ANY SHIPPED BUILD, TESTNET INCLUDED.
 *
 * Proxies each raw-IP relay under a same-origin path so a phone on the HTTPS
 * tunnel can reach `http://` relays without mixed-content blocking. It must not
 * ship: routing every attestation through the page's own origin collapses
 * 2-of-N attestation to trusting one server. Real fix: TLS on the relays plus a
 * real `faceVerifyUrl`. Dev-only via `vite.config.ts` (`command === 'serve'`),
 * pinned by `dev-relay-proxy.test.ts`. CLAUDE.md → *Remove before production*.
 */

export interface DevRelayProxy {
  /** The relay's libp2p peer id — how the client matches a candidate to a path. */
  peerId: string;
  /** Same-origin path the dev server serves this relay under. */
  path: string;
  /** Where the dev server forwards to (the relay's HTTP API). */
  target: string;
}

/**
 * Map bootstrap multiaddrs to same-origin proxy routes.
 *
 * Only raw-IP `ws` addrs are proxied: a `/dns4/…` relay already resolves to a
 * real hostname and can be served over TLS, so it needs no workaround and must
 * not get one. The relay's HTTP API is its ws port + 2 (docs/SUPERNODE.md), the
 * same derivation `relayHttpBase` uses.
 */
export function deriveDevRelayProxies(bootstrapAddrs: readonly string[]): DevRelayProxy[] {
  const out: DevRelayProxy[] = [];
  for (const addr of bootstrapAddrs) {
    const ip = addr.match(/\/ip4\/([\d.]+)\/tcp\/(\d+)\/ws(\/|$)/);
    const peer = addr.match(/\/p2p\/([A-Za-z0-9]+)/);
    if (!ip || !peer) continue;
    out.push({
      peerId: peer[1]!,
      path: `/dev-relay/${out.length}`,
      target: `http://${ip[1]}:${Number(ip[2]) + 2}`,
    });
  }
  return out;
}

/** peerId → same-origin base, the shape baked into the client. */
export function devRelayBases(proxies: readonly DevRelayProxy[]): Record<string, string> {
  return Object.fromEntries(proxies.map(p => [p.peerId, p.path]));
}

// ── Runtime lookups (client side) ────────────────────────────────────────────
// `{}` in every build, so all of this is inert outside the dev server.

declare const __DEV_RELAY_BASES__: Record<string, string> | undefined;

function bakedBases(): Record<string, string> {
  return typeof __DEV_RELAY_BASES__ !== 'undefined' && __DEV_RELAY_BASES__ ? __DEV_RELAY_BASES__ : {};
}

/** The same-origin base a given relay is proxied under, if any. */
export function devRelayBaseFor(peerId: string | undefined): string | undefined {
  return peerId ? bakedBases()[peerId] : undefined;
}

/**
 * Every proxied relay base — used for the archive queries too, not just
 * attestation: without it a phone on the tunnel silently sees only the
 * same-origin dev relay's archive.
 */
export function allDevRelayBases(): string[] {
  return Object.values(bakedBases());
}
