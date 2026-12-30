/**
 * Relay discovery at startup: the same-origin `/relay-info`, the network's
 * aggregated reset epoch, the bootstrap list, and what to do about a generation
 * mismatch. The fetchers are thin; the decisions are pure and tested.
 */

import { relayHttpBase } from '../account-resolver.js';
import { lsLoadRelayAddrs } from './known-relays';
import { kv } from '../kv';

export interface RelayInfo {
  peerId: string;
  bootstrapAddr: string;
  signingPub?: string;
  faceVerifyUrl?: string;
  operators?: string[];   // accountIds allowed to reset the network
  generation?: number;    // relay's current reset epoch
}

// Injected at build time via vite.config.ts define; empty array when not set.
declare const __BOOTSTRAP_ADDRS__: string[] | undefined;

/**
 * The relays baked into this build (vite.config.ts `__BOOTSTRAP_ADDRS__`). These
 * ARE the attesters, so identity flows reach them without waiting for gossip —
 * a fresh browser knows no relays yet.
 */
export function bakedBootstrapAddrs(): string[] { return chosen ? [...chosen] : builtInRelays(); }

/** Those of the build itself, whatever an app chose: a face or a recovery share goes to no other (app/attesters.ts). */
export function builtInRelays(): string[] {
  return (typeof __BOOTSTRAP_ADDRS__ !== 'undefined' && Array.isArray(__BOOTSTRAP_ADDRS__))
    ? [...__BOOTSTRAP_ADDRS__] : [];
}

let chosen: readonly string[] | undefined;

/** An app's own list instead of the baked one (NeuronChainAPI's `relays`), before its node is built. Who may attest stays baked: trusted-attesters.ts. */
export function useRelays(addrs: readonly string[]): void {
  const bad = relayListError(addrs);
  if (bad) throw new Error(bad);
  if (chosen && JSON.stringify(chosen) !== JSON.stringify(addrs)) throw new Error('other relays are in use in this program');
  chosen = [...addrs];
}

/** Why `relays` cannot be a relay list, or undefined. */
export function relayListError(relays: unknown): string | undefined {
  if (!Array.isArray(relays) || relays.length === 0) return 'no relays given';
  if (new Set(relays).size !== relays.length) return 'a relay is listed twice';
  for (const r of relays) {
    if (typeof r !== 'string' || !peerIdFromMultiaddr(r)) return `${String(r)} names no /p2p/ peer ID`;
    // Relays are dialled over WebSockets and asked over HTTP at an address relayHttpBase can derive.
    if (!/^\/(dns[46]\/[^/]+\/.*wss?|ip4\/[^/]+\/tcp\/\d+\/ws)(\/|$)/.test(r)) return `${r} is not a WebSocket relay address`;
  }
  return undefined;
}

declare const __SERVED_BY_A_RELAY__: boolean | undefined;
/**
 * The origin of this page as a relay's base, first in every list of them: a relay serves the app. False in the package
 * (scripts/build-lib.mts): an app's own web server is no relay, and its answers are not asked for.
 */
export const OWN_ORIGIN: readonly string[] = typeof __SERVED_BY_A_RELAY__ !== 'undefined' && !__SERVED_BY_A_RELAY__ ? [] : [''];

/** Extract `/p2p/<peerId>` from a multiaddr, or '' when absent. */
export function peerIdFromMultiaddr(addr: string): string {
  return addr.match(/\/p2p\/([A-Za-z0-9]+)/)?.[1] ?? '';
}

/**
 * Whether to refuse dialling `addr` from this page. A relay also lists its own loopback address, and libp2p tries every
 * address it knows when a relay does not answer (a phone waking up): on a public page that is a call to the visitor's OWN
 * device, for which Chrome asks "access other apps and services on this device". Only a local (http) page may go there.
 */
export function denyDial(addr: string, pageProtocol: string): boolean {
  return pageProtocol === 'https:'
    && /^\/(ip4\/(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\.|ip6\/(::1?\/|::ffff:|f[cd]|fe[89ab])|dns[46]?\/([^/]+\.)?localhost\/)/i.test(addr);
}

/** The same-origin relay's dial address as seen from `loc` (the page's location). */
export function bootstrapAddrFor(loc: { hostname: string; port: string; protocol: string }, peerId: string): string {
  const host = loc.hostname;
  const isLocal = host === 'localhost' || host === '127.0.0.1';
  const port = loc.port || (loc.protocol === 'https:' ? '443' : '80');
  const wsProto = loc.protocol === 'https:' ? 'wss' : 'ws';
  return isLocal
    ? `/dns4/localhost/tcp/9090/ws/p2p/${peerId}`
    : `/dns4/${host}/tcp/${port}/${wsProto}/http-path/relay-ws/p2p/${peerId}`;
}

/**
 * Fetch the same-origin relay's peer ID and bootstrap address from /relay-info.
 * The peer ID is required (@libp2p/bootstrap silently skips addrs without
 * /p2p/<id>), and the addr becomes a gossipsub directPeer.
 *
 * Retries matter: after a testnet reset the page can reload before the relay
 * has started, and without them the node starts fully isolated. start() also
 * makes one background dial 3 s later if these are exhausted.
 */
export async function fetchRelayInfo(retries = 5, delayMs = 1500): Promise<RelayInfo | null> {
  if (typeof window === 'undefined' || !OWN_ORIGIN.length) return null;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch('/relay-info', { signal: AbortSignal.timeout(4000) });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const json = await res.json() as { peerId?: string; signingPub?: string; faceVerifyUrl?: string; ready?: boolean; operators?: string[]; generation?: number };
      if (!json.peerId) throw new Error('no peerId');
      // Not dialable until the relay reports ready=true; an absent `ready`
      // (older relays) counts as ready.
      if (json.ready === false && i < retries - 1) throw new Error('relay p2p not ready');
      const bootstrapAddr = bootstrapAddrFor(window.location, json.peerId);
      return { peerId: json.peerId, bootstrapAddr, signingPub: json.signingPub, faceVerifyUrl: json.faceVerifyUrl, operators: json.operators, generation: json.generation };
    } catch {
      if (i < retries - 1) await new Promise(r => setTimeout(r, delayMs));
    }
  }
  return null;
}

export interface NetworkStatus { generation: number; operators: string[] }

/**
 * The NETWORK's reset view, aggregated across the same-origin relay and the
 * baked relays — reading one relay split the brain twice (SUPERNODE.md → Resets).
 *  - `generation` is the MAX epoch; −1 when NO relay answered, so callers skip
 *    snap-down decisions on silence.
 *  - `operators` is the UNION — only a UX gate; every relay still verifies a
 *    reset signature against ITS OWN list.
 */
export function aggregateNetworkStatus(
  primary: { generation?: number; operators?: string[] } | undefined,
  answers: ReadonlyArray<{ generation?: number; operators?: string[] }>,
): NetworkStatus {
  let generation = typeof primary?.generation === 'number' ? primary.generation : -1;
  const operators = new Set<string>(primary?.operators ?? []);
  for (const a of answers) {
    if (typeof a.generation === 'number') generation = Math.max(generation, a.generation);
    for (const op of a.operators ?? []) operators.add(op);
  }
  return { generation, operators: [...operators] };
}

export async function fetchNetworkStatus(primary?: { generation?: number; operators?: string[] }): Promise<NetworkStatus> {
  const results = await Promise.allSettled(
    bakedBootstrapAddrs().map(async (addr) => {
      const base = relayHttpBase(addr);
      if (!base) throw new Error('same-origin (already covered by primary)');
      const res = await fetch(`${base}/relay-info`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) throw new Error(`status ${res.status}`);
      return await res.json() as { generation?: number; operators?: string[] };
    }),
  );
  const answers = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
  return aggregateNetworkStatus(primary, answers);
}

/** One relay a server was given, as it answered (askRelays). */
export interface ServerRelayAnswer {
  addr: string;
  /** From the address: the ID the noise handshake will hold the relay to. */
  peerId: string;
  /** Its /relay-info, when it answered under the peer ID its address names. */
  info?: { generation?: number; operators?: string[]; signingPub?: string };
  /** It answered under another peer ID: a stale address, or not that relay. */
  mismatch?: true;
}

/**
 * A server has no page and no same-origin relay: it asks each relay it was given (baked or
 * operator-configured) for its identity and epoch, one request per relay.
 */
export async function askRelays(
  addrs: readonly string[], fetchFn: typeof fetch = (...a) => fetch(...a), timeoutMs = 4000,
): Promise<ServerRelayAnswer[]> {
  return Promise.all(addrs.map(async (addr): Promise<ServerRelayAnswer> => {
    const peerId = peerIdFromMultiaddr(addr);
    const base = relayHttpBase(addr);
    if (!peerId || !base) return { addr, peerId };
    try {
      const res = await fetchFn(`${base}/relay-info`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { addr, peerId };
      const json = await res.json() as { peerId?: string; generation?: number; operators?: string[]; signingPub?: string };
      if (json.peerId !== peerId) return { addr, peerId, mismatch: true };
      return { addr, peerId, info: { generation: json.generation, operators: json.operators, signingPub: json.signingPub } };
    } catch { return { addr, peerId }; }
  }));
}

/**
 * A server's gossip direct peers and network epoch from its relays' answers. An unreached relay
 * stays a direct peer (gossipsub keeps dialling it); one that answered as another peer does not,
 * and neither does its epoch. The epoch is the one a majority of ALL the relays given state, −1 when none has that:
 * a server acts on no smaller number, so one relay can neither stop it nor renumber it.
 */
export function serverRelayView(answers: readonly ServerRelayAnswer[]): {
  directPeers: { peerId: string; addr: string }[]; status: NetworkStatus;
} {
  const named = answers.filter(a => a.peerId && !a.mismatch);
  const infos = named.flatMap(a => a.info ? [a.info] : []);
  const stated = infos.map(i => i.generation).find((g): g is number =>
    Number.isSafeInteger(g) && infos.filter(i => i.generation === g).length * 2 > answers.length);
  return {
    directPeers: named.map(a => ({ peerId: a.peerId, addr: a.addr.replace(`/p2p/${a.peerId}`, '') })),
    status: { generation: stated ?? -1, operators: aggregateNetworkStatus(undefined, infos).operators },
  };
}

export type GenerationAction = 'reset' | 'snap-down' | 'none';

/**
 * Behind the network → adopt + wipe (a device that missed a reset while offline).
 * ABOVE it → snap down without a wipe: such a device drops all inbound gossip, and
 * it is mis-numbered, not behind. Testnet only; silence (−1) never snaps down.
 */
export function generationAction(network: string, local: number, networkGeneration: number): GenerationAction {
  if (network !== 'testnet') return 'none';
  if (networkGeneration > local) return 'reset';
  if (networkGeneration >= 0 && networkGeneration < local) return 'snap-down';
  return 'none';
}

/** Bootstrap multiaddrs, in precedence order: operator override, baked, cached community relays. */
export function chooseBootstrapList(i: {
  custom: string[] | null; baked: string[]; cached: string[]; relayInfo: RelayInfo | null; inBrowser: boolean;
}): string[] {
  if (i.custom && i.custom.length > 0) return i.custom;
  if (i.baked.length > 0) return i.relayInfo ? [i.relayInfo.bootstrapAddr, ...i.baked] : i.baked;
  // Community relays cached from previous sessions
  const community = i.cached.filter(a => !i.relayInfo || a !== i.relayInfo.bootstrapAddr);
  if (i.relayInfo) return [i.relayInfo.bootstrapAddr, ...community];
  if (community.length > 0) return community;
  if (!i.inBrowser) return [`/dns4/localhost/tcp/9090/ws`];
  return [];
}

/** Bootstrap relay multiaddresses - always includes /p2p/<peerId> suffix. */
export function buildBootstrapList(relayInfo: RelayInfo | null): string[] {
  const inBrowser = typeof window !== 'undefined';
  let custom: string[] | null = null;
  if (inBrowser) {
    try {
      const raw = kv().get('neuronchain_bootstrap');
      if (raw) {
        const parsed = JSON.parse(raw) as string[];
        if (Array.isArray(parsed)) custom = parsed;
      }
    } catch { /* ignore */ }
  }
  const baked = bakedBootstrapAddrs();
  return chooseBootstrapList({ custom, baked, cached: baked.length > 0 ? [] : lsLoadRelayAddrs(), relayInfo, inBrowser });
}
