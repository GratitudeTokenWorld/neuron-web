import { MAX_SUBS_PER_PARENT, parseName } from '../engine/core/sub-accounts';
import { verify as engineVerify } from '../engine/core/keys';
import { verifyBlock, type Block } from '../engine/core/block';
import { blockFromBase64 } from '../engine/core/block-codec';
import { bytesToHex, type Hex } from '../engine/core/hash';
import type { CheckpointStart, EarlierBlock } from '../ledger/engine/checkpoint-start';
import { MAX_PACKET_HISTORY, type ClosedSegment, type CounterpartyPacket, type MintProof } from '../engine/core/counterparty-proof';
import { FILE_QUERY_LIMIT_MAX, isWellFormedFileRecord, type FileRecord } from '../engine/content/file-index';
import { MAX_LISTS_PER_ANSWER } from '../engine/content/holder-list';
import { presenceRepostMs } from '../engine/content/presence';

/**
 * Verified archive queries (client side) — the G1/G2/G3/file-index replacement
 * for global gossip: ask the relays on demand, verify every answer locally,
 * take the union (ARCHITECTURE.md §7). Account records are self-signed, so a
 * relay can serve but not forge one; unsigned records are REJECTED because a
 * resolved record authorizes a transfer target.
 */

/** The gossiped/served account record shape (app-layer, legacy field names). */
export interface AccountRecord {
  pub: string;
  username: string;
  createdAt: number;
  faceMapHash: string;
  _sig?: string;
  _version?: number;
  [key: string]: unknown;
}

/** The exact payload the account owner signs (same as node/account-records.ts signAccountData). */
export function accountRecordPayload(acc: AccountRecord): string {
  return `account:${acc.pub}:${acc.username}:${acc.createdAt}:${acc.faceMapHash}`;
}

/** True iff the record carries a valid self-signature by `pub`. */
export function verifyAccountRecordSig(acc: AccountRecord): boolean {
  if (!acc || !acc._sig || !acc.pub) return false;
  try {
    return engineVerify(String(acc._sig), accountRecordPayload(acc), String(acc.pub));
  } catch {
    return false;
  }
}

/**
 * HTTP base for a relay's `/relay-info` + `/face-verify/*` + `/resolve`
 * endpoints, derived from its multiaddr. Two shapes:
 *  - `/dns4/<host>/…/wss/…`  → `https://<host>`      (nginx-fronted production relay)
 *  - `/ip4/<ip>/tcp/<p>/ws`  → `http://<ip>:<p+2>`   (bare dev relay; HTTP is PORT+2)
 * Empty string ⇒ same-origin relay → use the relative path (Vite/nginx proxy).
 */
export function relayHttpBase(addr: string | undefined): string {
  if (!addr) return '';
  const dns = addr.match(/\/dns[46]\/([^/]+)\//);
  if (dns) {
    if (typeof window !== 'undefined' && dns[1] === window.location.hostname) return ''; // origin → relative
    return `https://${dns[1]}`;
  }
  const ip = addr.match(/\/ip4\/([^/]+)\/tcp\/(\d+)\/ws(\/|$)/);
  if (ip) return `http://${ip[1]}:${Number(ip[2]) + 2}`;
  return '';
}

/**
 * The libp2p address of a relay behind a TLS proxy on 443 (scripts/setup-relay-box.sh
 * → Caddy): `wss://<host>/relay-ws` → the relay's ws port. `relayHttpBase` maps it
 * back to `https://<host>`, which the same proxy forwards to the HTTP API, so one
 * hostname carries both. Append `/p2p/<peerId>` to make it dialable.
 */
export function tlsRelayAddr(host: string): string {
  return `/dns4/${host}/tcp/443/wss/http-path/relay-ws`;
}

/**
 * HTTP base for a relay reached over RAW TCP — the `PEER_RELAYS` shape.
 *
 * Deliberately separate from `relayHttpBase`, which returns '' for a tcp
 * address on purpose: that function feeds the CLIENT's archive fan-out, and
 * every base it returns is one more request per `/resolve`, `/providers` and
 * `/files` (fan-in read from the asking side). Teaching it about tcp would
 * quietly widen every client's query set to addresses only node peers dial.
 *
 * Relays have the opposite need: their peers are configured as tcp multiaddrs
 * and they must reach those peers' HTTP APIs to backfill record stores. A relay
 * listens on PORT (ws), PORT+1 (tcp) and PORT+2 (http), so the HTTP API is one
 * past a tcp address — the same port a ws address reaches by adding two.
 */
export function peerRelayHttpBase(addr: string | undefined): string {
  if (!addr) return '';
  const dns = addr.match(/\/dns[46]\/([^/]+)\//);
  if (dns) return `https://${dns[1]}`;
  const ws = addr.match(/\/ip4\/([^/]+)\/tcp\/(\d+)\/ws(\/|$)/);
  if (ws) return `http://${ws[1]}:${Number(ws[2]) + 2}`;
  const tcp = addr.match(/\/ip4\/([^/]+)\/tcp\/(\d+)(\/p2p\/|$)/);
  if (tcp) return `http://${tcp[1]}:${Number(tcp[2]) + 1}`;
  return '';
}

/**
 * Told whether each base answered, so a caller can retire one that never does.
 * The known-relay set is persisted and expand-only, so without this a dead base
 * costs a full timeout on every archive query forever (SCREENING.md §1c). Feeds
 * `Libp2pNetwork.markRelayFailed`, which otherwise sees only dial failures.
 */
export type BaseResultReporter = (base: string, ok: boolean) => void;

export type ResolveQuery = { username: string } | { pub: string };

/** A compressed-point P-256 pub key hex — how we tell a pub from a username. */
export function looksLikeAccountPub(identifier: string): boolean {
  return /^0[23][0-9a-f]{64}$/i.test(identifier);
}

/**
 * A resolution with its evidence. `conflict` lists the distinct pubs the
 * answering relays bound the name to when they DISAGREED (then `record` is
 * null); empty when they agreed or nobody answered.
 */
export interface ResolveOutcome {
  record: AccountRecord | null;
  conflict: string[];
}

/**
 * Resolve one account record from a set of relay HTTP bases, in parallel.
 * Returns the VERIFIED record, or null if no relay returned one OR the relays
 * disagree about which account owns a username. Unreachable relays and 404s are
 * skipped silently — any single healthy relay suffices.
 *
 * Use `resolveAccountDetailed` to tell "nobody knows" from "they disagree": a
 * caller that falls back to a cached mapping on null should not do so on a
 * conflict, since the cache may be the very binding being contested.
 */
export async function resolveAccountFromRelays(
  bases: readonly string[],
  query: ResolveQuery,
  network: string,
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
): Promise<AccountRecord | null> {
  return (await resolveAccountDetailed(bases, query, network, fetchFn, timeoutMs)).record;
}

/**
 * Who owns a username is decided by AGREEMENT, never by a field the signer
 * chose (SCREENING.md → S15). A self-signed account record proves only that
 * its key signed it: anyone can mint one for any name with a fresh keypair and
 * any `createdAt`, so ranking DIFFERENT pubs by `createdAt` let one relay — or
 * one honest relay that archived a gossiped forgery — redirect a name, and with
 * it every payment addressed to that name. The relays' username registry is
 * first-come and attested, so honest attesters agree; a disagreement is
 * therefore either an attack or a stale archive, and in both cases routing value
 * by the name would be a guess. Ambiguous ⇒ null.
 *
 * Ceiling, stated honestly: this turns a redirect into a denial whenever ANY
 * answering relay disagrees, but if the attacker controls EVERY answer (a single
 * reachable relay, or an eclipse) the forged record still resolves. Closing that
 * needs the client to check the account's open-block personhood attestations
 * against attester keys it trusts — the record alone cannot carry it.
 *
 * Same-pub records are still ranked by the owner's monotonic `_version`, which
 * is meaningful only within one signer.
 */
export async function resolveAccountDetailed(
  bases: readonly string[],
  query: ResolveQuery,
  network: string,
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
): Promise<ResolveOutcome> {
  const param = 'username' in query
    ? `username=${encodeURIComponent(query.username.trim().toLowerCase())}`
    : `pub=${encodeURIComponent(query.pub)}`;
  // Plain GET with query params only — no custom headers, so cross-origin
  // requests to the bare-IP dev relays need no CORS preflight.
  const results = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await fetchFn(`${base}/resolve?${param}&network=${encodeURIComponent(network)}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`resolve ${res.status}`);
      return (await res.json()) as AccountRecord;
    }),
  );

  // pub → that account's freshest verified record. More than one key = the
  // relays disagree about who owns the name.
  const byPub = new Map<string, AccountRecord>();
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    const rec = r.value;
    if (!rec || typeof rec !== 'object' || !rec.pub || !parseName(String(rec.username))) continue;   // a name is shown to people: letters, digits, hyphens and one dot
    if (!verifyAccountRecordSig(rec)) continue; // forged/unsigned → not an answer, so not a dissent
    // The username asked for must be the one the record binds (a relay must not
    // answer "alice" with a valid record for "mallory").
    if ('username' in query && String(rec.username).toLowerCase() !== query.username.trim().toLowerCase()) continue;
    if ('pub' in query && rec.pub !== query.pub) continue;
    const seen = byPub.get(rec.pub);
    // Same account from two relays → the owner's monotonic counter ranks them.
    if (!seen || Number(rec._version ?? 0) > Number(seen._version ?? 0)) byPub.set(rec.pub, rec);
  }
  if (byPub.size > 1) {
    // DIFFERENT accounts claiming one name. Never rank them: `createdAt` is
    // signer-chosen (the S15 redirect) and `_version` is per-BROWSER (it once
    // misrouted a payment). Logged, so a contested name is visible, not silent.
    const conflict = [...byPub.keys()];
    console.warn(`[resolve] relays disagree on the owner of ${'username' in query ? `"${query.username}"` : 'a pub'}: `
      + `${conflict.map(p => `${p.slice(0, 12)}…`).join(', ')} — treating as unresolved`);
    return { record: null, conflict };
  }
  return { record: byPub.values().next().value ?? null, conflict: [] };
}

/** One row of a relay's answer to "which sends are addressed to this account?" */
export interface PendingSendHint {
  sender: string;
  blockHash: string;
  shard: number;
  type: 'send' | 'nft-send';
}

export interface PendingSendsResult {
  /**
   * The archives' highest index for the asking account (max across relays; −1
   * if unknown). SAFETY GATE: a client whose local head is BEHIND this must
   * finish syncing its own chain before claiming anything — a receive built on
   * a stale head forks the claimant's own chain, which is indistinguishable
   * from a deliberate double-spend and freezes the account network-wide.
   */
  headIndex: number;
  /** How far the relay that has least of it holds the asking account's chain without a gap; absent if none said. */
  whole?: number;
  sends: PendingSendHint[];
  /** What the relays name as the asking account's devices; each is to be shown by its first block (node/own-devices.ts). */
  devices?: string[];
}

/** relay/block-queries.ts → MAX_SENDS_NAMED. */
export const SENDS_NAMED_MAX = 50;

/**
 * Offline-transfer discovery (GET /pending-sends): which send/nft-send blocks
 * are addressed to `pub`, so an offline or freshly recovered recipient learns
 * what to claim. O(own inbound), union across relays. A HINT only — each send
 * is then proven via `/head-proof`, so a lying relay wastes a request at worst. Relays list what is
 * unclaimed, at most 200; `named` (at most SENDS_NAMED_MAX): claimed ones this device still has to have shown.
 */
export async function fetchPendingSends(
  bases: readonly string[],
  pub: string,
  network: string,
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
  named: readonly string[] = [],
): Promise<PendingSendsResult> {
  const of = named.slice(0, SENDS_NAMED_MAX).map(h => `&of=${encodeURIComponent(h)}`).join('');
  const results = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await fetchFn(`${base}/pending-sends?pub=${encodeURIComponent(pub)}&network=${encodeURIComponent(network)}${of}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`pending-sends ${res.status}`);
      return (await res.json()) as { headIndex?: number; whole?: number; sends?: PendingSendHint[]; devices?: unknown } | PendingSendHint[];
    }),
  );
  const byHash = new Map<string, PendingSendHint>(), devices = new Set<string>();
  let headIndex = -1, whole: number | undefined;
  for (const r of results) {
    if (r.status !== 'fulfilled' || !r.value) continue;
    // Tolerate the pre-headIndex relay shape (bare array) during rollout.
    const body = Array.isArray(r.value) ? { headIndex: -1, whole: undefined, sends: r.value, devices: undefined } : r.value;
    headIndex = Math.max(headIndex, Number(body.headIndex ?? -1));
    if (Number.isSafeInteger(body.whole)) whole = Math.min(whole ?? Infinity, Math.max(-1, body.whole!));
    for (const hint of body.sends ?? []) {
      if (!hint || typeof hint.sender !== 'string' || typeof hint.blockHash !== 'string') continue;
      byHash.set(hint.blockHash, hint);
    }
    // No more than an account may have, of each relay: one that lies crowds out no other.
    if (Array.isArray(body.devices)) for (const d of body.devices.slice(0, MAX_SUBS_PER_PARENT)) if (typeof d === 'string' && /^0[23][0-9a-f]{64}$/.test(d)) devices.add(d);
  }
  return { headIndex, ...(whole !== undefined && { whole }), sends: [...byHash.values()], ...(devices.size > 0 && { devices: [...devices] }) };
}

/**
 * Storage-provider discovery (GET /providers) — the union across relays
 * (ARCHITECTURE.md §8.4). Relays serve the providers' own signed blocks; decoded
 * here, verified in `foldProviderBlocks`, so a lying relay wastes a fetch and
 * the union means one relay cannot hide a provider.
 */
export async function fetchProviders(
  bases: readonly string[],
  network: string,
  limit = 20,
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
  onBaseResult?: BaseResultReporter,
): Promise<Block[]> {
  const results = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await fetchFn(
        // A fresh salt per relay per ask (T4): each page is a different slice of
        // the relay's ring, so the union widens and no registrant owns the top.
        `${base}/providers?network=${encodeURIComponent(network)}&limit=${encodeURIComponent(String(limit))}`
          + `&salt=${bytesToHex(crypto.getRandomValues(new Uint8Array(16)))}`,
        { signal: AbortSignal.timeout(timeoutMs) },
      );
      if (!res.ok) throw new Error(`providers ${res.status}`);
      return (await res.json()) as { blocks?: string[] };
    }),
  );
  const byHash = new Map<string, Block>();
  for (const [i, r] of results.entries()) {
    onBaseResult?.(bases[i]!, r.status === 'fulfilled');
    if (r.status !== 'fulfilled') continue;
    for (const b64 of r.value?.blocks ?? []) {
      try {
        const block = blockFromBase64(b64);
        byHash.set(block.hash, block);   // union across relays, deduped
      } catch { /* undecodable row — the fold would reject it anyway */ }
    }
  }
  return [...byHash.values()];
}

/** Accounts one `/providers?pub=…` GET may name — relay/routes-archive.ts → MAX_GENESIS_QUERY. */
export const GENESIS_QUERY_MAX = 50;

/**
 * The genesis blocks that show which human is behind each of `pubs`
 * (GET /providers?pub=…): its own, and its main's for a sub-account. EVERY
 * relay is asked and each one's answer returned apart, so one that hides or
 * falsifies a genesis is worked around. UNVERIFIED — storage/holder-proofs.ts checks each. A relay older than
 * this answers a page of providers instead, which carries no `genesis`. At
 * most GENESIS_QUERY_MAX accounts are asked about; never throws.
 */
export async function fetchProviderGenesis(
  bases: readonly string[],
  network: string,
  pubs: readonly string[],
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
  onBaseResult?: BaseResultReporter,
): Promise<string[][]> {
  const asked = [...new Set(pubs)].slice(0, GENESIS_QUERY_MAX);
  if (asked.length === 0) return [];
  const params = new URLSearchParams({ network, limit: '1' });
  for (const p of asked) params.append('pub', p);
  return Promise.all(bases.map(async (base) => {
    try {
      const res = await fetchFn(`${base}/providers?${params.toString()}`, { signal: AbortSignal.timeout(timeoutMs) });
      onBaseResult?.(base, res.ok);
      const body = res.ok ? (await res.json()) as { genesis?: unknown } | null : null;
      // A device's genesis and its main's: more than that per account is not an answer.
      return Array.isArray(body?.genesis) ? body.genesis.slice(0, 2 * asked.length).filter((t): t is string => typeof t === 'string') : [];
    } catch { onBaseResult?.(base, false); return []; }
  }));
}

/** Accounts one /presence GET may name — relay/presence.ts → MAX_PRESENCE_QUERY. */
export const PRESENCE_QUERY_MAX = 64;

/**
 * Presence beacons for `pubs` (GET /presence), the union across relays — how a
 * node learns where a provider or uploader can be reached, now that beacons no
 * longer ride a global topic (DECISIONS.md D8). UNVERIFIED: the caller checks
 * each signature (storage/presence-routing.ts). Asked in pages of
 * PRESENCE_QUERY_MAX; never throws. `onBeacons` gets each relay's page as it
 * arrives, so a hung relay holds back only its own.
 */
export async function fetchPresence(
  bases: readonly string[],
  network: string,
  pubs: readonly string[],
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
  onBaseResult?: BaseResultReporter,
  onBeacons?: (beacons: unknown[]) => void,
  /** What a relay counted that these got to keep lately (relay/day-pay.ts → gotAnswer); as unverified as the rest. */
  onGot?: (got: unknown, asked: readonly string[]) => void,
): Promise<unknown[]> {
  const unique = [...new Set(pubs)];
  const pages: string[][] = [];
  for (let i = 0; i < unique.length; i += PRESENCE_QUERY_MAX) pages.push(unique.slice(i, i + PRESENCE_QUERY_MAX));
  const out: unknown[] = [];
  await Promise.all(bases.map(async (base) => {
    let ok = pages.length === 0;
    for (const page of pages) {
      const params = new URLSearchParams({ network });
      for (const p of page) params.append('pub', p);
      try {
        const res = await fetchFn(`${base}/presence?${params.toString()}`, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) continue;
        const body = (await res.json()) as { beacons?: unknown; got?: unknown };
        onGot?.(body.got, page);
        // A relay answers at most one beacon per account named; more is not an answer.
        if (Array.isArray(body.beacons)) {
          const beacons = body.beacons.slice(0, page.length);
          out.push(...beacons);
          onBeacons?.(beacons);
        }
        ok = true;
      } catch { /* unreachable — absent from the union */ }
    }
    if (pages.length > 0) onBaseResult?.(base, ok);
  }));
  return out;
}

/**
 * When a relay answers 404 — it has not archived this account's attested open
 * yet (relay/presence.ts, S40) — the same envelope is re-posted to THAT relay
 * after each of these delays, until one is taken. ASSUMED: an open's gossip or
 * the relay's peer backfill lands within seconds; the last retry leaves well
 * inside one re-post period, after which the next period's beacon takes over.
 */
export const PRESENCE_NOT_YET_RETRY_MS: readonly number[] = [15_000, 60_000, 5 * 60_000];

/**
 * Hand this account's signed beacon to every relay (POST /presence), where
 * askers find it. Returns how many relays took it now; a relay that answered
 * "no attested open here yet" (404) is retried in the background on
 * `retryDelaysMs` (only those shorter than a re-post period). Never throws.
 */
export async function postPresence(
  bases: readonly string[],
  network: string,
  envelope: unknown,
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
  retryDelaysMs: readonly number[] = PRESENCE_NOT_YET_RETRY_MS.filter(d => d < presenceRepostMs()),
): Promise<number> {
  const post = async (base: string): Promise<'taken' | 'not-yet' | 'failed'> => {
    try {
      const res = await fetchFn(`${base}/presence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-network': network },
        body: JSON.stringify(envelope),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404) return 'not-yet';
      return res.ok ? 'taken' : 'failed';
    } catch { return 'failed'; }
  };
  const retry = (base: string, attempt: number) => {
    if (attempt >= retryDelaysMs.length) return;
    const t = setTimeout(() => {
      void post(base).then(r => { if (r === 'not-yet') retry(base, attempt + 1); });
    }, retryDelaysMs[attempt]);
    (t as { unref?: () => void }).unref?.();
  };
  const results = await Promise.all(bases.map(post));
  results.forEach((r, i) => { if (r === 'not-yet') retry(bases[i], 0); });
  return results.filter(r => r === 'taken').length;
}

/** Providers one /calibration GET may name — relay/calibration.ts → MAX_CALIBRATION_QUERY. */
export const CALIBRATION_QUERY_MAX = 64;

/**
 * Signed calibration results about `providers` (GET /calibration), the union
 * across relays, with the open block of each prober they name (DECISIONS.md
 * D11). UNVERIFIED: the caller checks every signature and every open
 * (storage/calibration-book.ts). Asked in pages of CALIBRATION_QUERY_MAX;
 * never throws.
 */
export async function fetchCalibration(
  bases: readonly string[],
  network: string,
  providers: readonly string[],
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
  onBaseResult?: BaseResultReporter,
): Promise<{ results: unknown[]; opens: Map<string, unknown[]> }> {
  const unique = [...new Set(providers)];
  const pages: string[][] = [];
  for (let i = 0; i < unique.length; i += CALIBRATION_QUERY_MAX) pages.push(unique.slice(i, i + CALIBRATION_QUERY_MAX));
  const results: unknown[] = [];
  // Every relay's candidate per prober, not the first: one relay serving a
  // bogus open must not hide the real one another relay holds.
  const opens = new Map<string, unknown[]>();
  await Promise.all(bases.map(async (base) => {
    let ok = pages.length === 0;
    for (const page of pages) {
      const params = new URLSearchParams({ network });
      for (const p of page) params.append('provider', p);
      try {
        const res = await fetchFn(`${base}/calibration?${params.toString()}`, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) continue;
        const body = (await res.json()) as { results?: unknown; opens?: unknown };
        // A relay holds at most MAX_PROBERS_PER_PROVIDER (8) per provider; more is not an answer.
        if (Array.isArray(body.results)) results.push(...body.results.slice(0, page.length * 8));
        if (body.opens && typeof body.opens === 'object') {
          for (const [k, v] of Object.entries(body.opens as Record<string, unknown>).slice(0, page.length * 8)) {
            opens.set(k, [...(opens.get(k) ?? []), v]);
          }
        }
        ok = true;
      } catch { /* unreachable — absent from the union */ }
    }
    if (pages.length > 0) onBaseResult?.(base, ok);
  }));
  return { results, opens };
}

/** Hand a signed calibration result and the prober's open to every relay (POST /calibration). Returns how many took it; never throws. */
export async function postCalibration(
  bases: readonly string[],
  network: string,
  body: unknown,
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
): Promise<number> {
  const results = await Promise.allSettled(bases.map(async (base) => {
    const res = await fetchFn(`${base}/calibration`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-network': network },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`calibration ${res.status}`);
  }));
  return results.filter(r => r.status === 'fulfilled').length;
}

/** The seats each relay says this device has today (relay/day-checks.ts), unverified; `ask` is its signed question. */
export async function fetchSeats(bases: readonly string[], network: string, ask: { pub: string; ts: number; sig: string }): Promise<unknown[]> {
  const q = new URLSearchParams({ network, pub: ask.pub, ts: String(ask.ts), sig: ask.sig });
  const all = await Promise.all(bases.map(b => fetch(`${b}/seats?${q}`, { signal: AbortSignal.timeout(8_000) })
    .then(async r => (r.ok ? (await r.json() as { seats?: unknown } | null)?.seats : undefined)).catch(() => undefined)));
  return all.filter(a => a !== undefined);
}

/** JSON to one relay; its answer, also of a refusal. Undefined: none, or it cannot say now. */
async function toldRelay(base: string, path: string, network: string, body: unknown, timeoutMs = 8_000): Promise<Record<string, unknown> | undefined> {
  try {
    const r = await fetch(`${base}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': network }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.status === 429 || r.status >= 500 || r.status === 404) return undefined;
    const said = await r.json() as unknown;
    return said && typeof said === 'object' ? said as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** Hand a checker's signed result to every relay; true once each has answered. */
export async function postCheckResult(bases: readonly string[], network: string, result: unknown): Promise<boolean> {
  const said = await Promise.all(bases.map(b => toldRelay(b, '/check-result', network, result)));
  return said.length > 0 && said.every(s => s !== undefined);
}

/**
 * Hand an owner-signed holder list to every relay (POST /holders, D32 (a)).
 * Returns how many stored it; never throws. A relay that kept a newer list of
 * this owner (`stored: false`) does not count: the clock stepped back, and this
 * set is not out. No retry here: the publisher's tick is it.
 */
export async function postHolderList(
  bases: readonly string[],
  network: string,
  list: unknown,
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
): Promise<number> {
  const results = await Promise.allSettled(bases.map(async (base) => {
    const res = await fetchFn(`${base}/holders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-network': network },
      body: JSON.stringify(list),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`holders ${res.status}`);
    if (((await res.json()) as { stored?: unknown } | null)?.stored !== true) throw new Error('holders: not stored');
  }));
  return results.filter(r => r.status === 'fulfilled').length;
}

/** A relay's row as a record, nothing else of it: a field nobody knows, nested deep enough, makes whoever writes it out throw. */
function knownFields(v: unknown): FileRecord[] {
  if (!isWellFormedFileRecord(v)) return [];
  const { cid, uploaderPub, timestamp, upTo, removed, sizeBytes, mimeType, slices, formAt, signature } = v;
  return [{
    cid, uploaderPub, timestamp, sizeBytes, signature, ...(upTo !== undefined && { upTo }), ...(removed !== undefined && { removed }),
    ...(mimeType !== undefined && { mimeType }), ...(slices !== undefined && { slices }), ...(formAt !== undefined && { formAt }),
  }];
}

/**
 * File-record lookup (GET /files) — the union across relays (ARCHITECTURE.md
 * §8.5). Records are returned UNVERIFIED; `foldFileRecords` verifies them.
 * `archiveTotals` stays per-relay on purpose (live files only): summing relays
 * double-counts, and no node knows a network total — present each as what one
 * archive can see.
 *
 * Never throws: a relay that is unreachable, or answers with anything but a list, is just absent from the union. `answered`
 * counts the bases that DID answer, so a caller can tell "no records" from "no
 * archive reachable" — an empty result alone cannot (a full withdrawal check
 * once recorded itself complete with every relay down).
 *
 * `holders` (with a `cid`) also asks for the owners' holder lists, as unverified
 * as the rest: `verifiedHolderLists` checks them. At most MAX_LISTS_PER_ANSWER
 * are taken from each relay, so none can fill the answer.
 */
export async function fetchFileRecords(
  bases: readonly string[],
  network: string,
  query: { cid?: string; owner?: string; withdrawn?: boolean; limit?: number; holders?: boolean } = {},
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
  onBaseResult?: BaseResultReporter,
): Promise<{ records: FileRecord[]; archiveTotals: number[]; answered: number; lists: unknown[] }> {
  const params = new URLSearchParams({ network });
  if (query.cid) params.set('cid', query.cid);
  if (query.owner) params.set('owner', query.owner);
  if (query.withdrawn) params.set('withdrawn', '1');
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cid && query.holders) params.set('holders', '1');

  const results = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await fetchFn(`${base}/files?${params.toString()}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`files ${res.status}`);
      const said = (await res.json()) as { records?: unknown; total?: unknown; lists?: unknown } | null;
      if (!Array.isArray(said?.records)) throw new Error('files: no list');
      return { ...said, records: (said.records as unknown[]).slice(0, FILE_QUERY_LIMIT_MAX + MAX_LISTS_PER_ANSWER).flatMap(knownFields) };
    }),
  );

  // Union, deduplicated but NOT collapsed. These rows are unverified, and a
  // timestamp orders only its own signer's records (SCREENING.md §15, S14):
  // keeping the newest per CID across uploaders let anyone sign a later
  // announcement for a CID and hide the owner's tombstone from every holder,
  // and even keeping the newest per (CID, uploader) here — before the signature
  // is checked — would let one relay's forged, future-dated row for the owner
  // hide another relay's genuine withdrawal. So every distinct row survives and
  // the verified fold (`newestPerUploader` in file-index.ts) picks the newest
  // per (CID, uploader) after verifying. Bounded: bases × the per-query limit.
  const seen = new Set<string>();
  const records: FileRecord[] = [];
  const archiveTotals: number[] = [];
  const lists: unknown[] = [];
  let answered = 0;
  for (const [i, r] of results.entries()) {
    onBaseResult?.(bases[i]!, r.status === 'fulfilled');
    if (r.status !== 'fulfilled') continue;
    answered++;
    if (typeof r.value.total === 'number') archiveTotals.push(r.value.total);
    if (query.holders && Array.isArray(r.value.lists)) lists.push(...r.value.lists.slice(0, MAX_LISTS_PER_ANSWER));
    for (const rec of r.value.records) {
      const key = JSON.stringify(rec);   // all of it: a relay may send the genuine row with one field changed, which fails its check later
      if (seen.has(key)) continue;   // the same row from several archives
      seen.add(key);
      records.push(rec);
    }
  }
  return { records, archiveTotals, answered, lists };
}

/** The segment parts of a proof answer, decoded; malformed ones throw, and are checked in the verifier (light-verify.ts). */
const baseOf = (base: unknown): { base?: Block } => (base === undefined ? {} : { base: blockFromBase64(base as string) });
function closedSegment(c: unknown): ClosedSegment {
  const { checkpoint, start } = c as { checkpoint: string; start: number };
  return { checkpoint: blockFromBase64(checkpoint), start };
}

/**
 * G2 — fetch a counterparty proof packet (GET /head-proof): sender's open + head
 * + send + its chain since the latest checkpoint, with two RFC-6962 audit paths. Verified in the ledger
 * (registerVerifiedSend → verifyPacket). First packet that decodes, else null
 * (the caller falls back to the chain pull).
 */
export async function fetchHeadProof(
  bases: readonly string[],
  senderId: string,
  sendBlockHash: string,
  network: string,
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
): Promise<CounterpartyPacket | null> {
  const results = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await fetchFn(
        `${base}/head-proof?pub=${encodeURIComponent(senderId)}&send=${encodeURIComponent(sendBlockHash)}&network=${encodeURIComponent(network)}`,
        { signal: AbortSignal.timeout(timeoutMs) },
      );
      if (!res.ok) throw new Error(`head-proof ${res.status}`);
      return (await res.json()) as {
        open?: string; head?: string; send?: string; history?: unknown; anchorParent?: unknown; custody?: unknown;
        base?: unknown; sendClosed?: unknown; openProof?: Hex[]; sendProof?: Hex[];
      };
    }),
  );
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    const p = r.value;
    if (!p?.open || !p.head || !p.send || !Array.isArray(p.history) || p.history.length === 0
      || p.history.length > MAX_PACKET_HISTORY
      || !Array.isArray(p.openProof) || !Array.isArray(p.sendProof)) continue;
    try {
      return {
        openBlock: blockFromBase64(p.open),
        headBlock: blockFromBase64(p.head),
        sendBlock: blockFromBase64(p.send),
        history: p.history.map(h => blockFromBase64(h as string)),
        ...(typeof p.anchorParent === 'string' ? { anchorParent: blockFromBase64(p.anchorParent) } : {}),
        ...(p.custody && typeof p.custody === 'object' ? { custody: p.custody as CounterpartyPacket['custody'] } : {}),   // checked in verifyPacket
        ...baseOf(p.base),
        openInclusionProof: p.openProof,
        sendInclusionProof: p.sendProof,
        ...(p.sendClosed !== undefined ? { sendClosed: closedSegment(p.sendClosed) } : {}),
      };
    } catch { /* malformed — try the next relay */ }
  }
  return null;
}

/**
 * G2 for NFTs — fetch a token's mint proof (GET /token) against the MINTER's
 * chain, which proves what the token IS once it has moved. Verified in the
 * ledger (registerVerifiedMint → verifyMintProof).
 */
export async function fetchMintProof(
  bases: readonly string[],
  tokenId: string,
  network: string,
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
): Promise<MintProof | null> {
  const results = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await fetchFn(
        `${base}/token?id=${encodeURIComponent(tokenId)}&network=${encodeURIComponent(network)}`,
        { signal: AbortSignal.timeout(timeoutMs) },
      );
      if (!res.ok) throw new Error(`token ${res.status}`);
      return (await res.json()) as {
        open?: string; head?: string; mint?: string; base?: unknown; mintClosed?: unknown; openProof?: Hex[]; mintProof?: Hex[];
      };
    }),
  );
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    const p = r.value;
    if (!p?.open || !p.head || !p.mint || !Array.isArray(p.openProof) || !Array.isArray(p.mintProof)) continue;
    try {
      return {
        openBlock: blockFromBase64(p.open),
        headBlock: blockFromBase64(p.head),
        mintBlock: blockFromBase64(p.mint),
        ...baseOf(p.base),
        openInclusionProof: p.openProof,
        mintInclusionProof: p.mintProof,
        ...(p.mintClosed !== undefined ? { mintClosed: closedSegment(p.mintClosed) } : {}),
      };
    } catch { /* malformed — try the next relay */ }
  }
  return null;
}

/**
 * What a node needs to hold an account from its latest permanent checkpoint on
 * (GET /checkpoint-start; ARCHITECTURE §4.6). Each base's answer that decodes is
 * handed to `accept` — `EngineLedger.startFromCheckpoint`, which verifies it —
 * until one is taken: a relay that answers first with a bad one hides no other.
 */
export async function fetchCheckpointStart(
  bases: readonly string[], pub: string, network: string, accept: (s: CheckpointStart) => boolean | Promise<boolean>,
  fetchFn: typeof fetch = (...args) => fetch(...args), timeoutMs = 10_000,
): Promise<CheckpointStart | null> {
  return firstAccepted(bases, `/checkpoint-start?network=${encodeURIComponent(network)}&pub=${encodeURIComponent(pub)}`, p => ({
    genesis: blockFromBase64(p.genesis as string), checkpoint: blockFromBase64(p.checkpoint as string),
    parent: blockFromBase64(p.parent as string), state: String(p.state), refs: (p.refs as string[]).map(blockFromBase64),
  }), accept, fetchFn, timeoutMs);
}

/** One block from before such a start (GET /checkpoint-earlier); `accept` = `EngineLedger.showEarlierBlock`. */
export async function fetchEarlierBlock(
  bases: readonly string[], hash: string, network: string, accept: (e: EarlierBlock) => boolean,
  fetchFn: typeof fetch = (...args) => fetch(...args), timeoutMs = 5_000,
): Promise<EarlierBlock | null> {
  return firstAccepted(bases, `/checkpoint-earlier?network=${encodeURIComponent(network)}&hash=${encodeURIComponent(hash)}`, p => ({
    block: blockFromBase64(p.block as string), closedBy: blockFromBase64(p.closedBy as string), proof: p.proof as Hex[],
  }), accept, fetchFn, timeoutMs);
}

async function firstAccepted<T>(
  bases: readonly string[], path: string, parse: (body: Record<string, unknown>) => T, accept: (x: T) => boolean | Promise<boolean>,
  fetchFn: typeof fetch, timeoutMs: number,
): Promise<T | null> {
  const results = await Promise.allSettled(bases.map(async (base) => {
    const res = await fetchFn(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`${path.slice(1, path.indexOf('?'))} ${res.status}`);
    return parse(await res.json() as Record<string, unknown>);
  }));
  for (const r of results) if (r.status === 'fulfilled' && await accept(r.value)) return r.value;
  return null;
}

/**
 * Which of these sends (at most SENDS_NAMED_MAX) were taken, by what the relays archive (GET /claims). Only the recipient's own signature
 * says so, so a relay can keep a claim back and cannot make one up.
 */
export async function fetchTakenSends(
  bases: readonly string[], sends: readonly { hash: string; recipient?: string }[], network: string,
  fetchFn: typeof fetch = (...args) => fetch(...args), timeoutMs = 5_000,
): Promise<Set<string>> {
  const open = new Map(sends.slice(0, SENDS_NAMED_MAX).map(s => [s.hash, s.recipient])), taken = new Set<string>();
  if (open.size === 0) return taken;
  const of = [...open.keys()].map(h => `&of=${encodeURIComponent(h)}`).join('');
  const answers = await Promise.allSettled(bases.map(async base => {
    const res = await fetchFn(`${base}/claims?network=${encodeURIComponent(network)}${of}`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? (await res.json() as { claims?: unknown }).claims : undefined;
  }));
  for (const a of answers) for (const text of a.status === 'fulfilled' && Array.isArray(a.value) ? a.value.slice(0, SENDS_NAMED_MAX) : []) {
    try {
      const b = blockFromBase64(String(text));
      if ((b.type === 'receive' || b.type === 'nft-receive') && b.sourceHash && !taken.has(b.sourceHash) && b.accountId === open.get(b.sourceHash) && verifyBlock(b)) taken.add(b.sourceHash);
    } catch { /* malformed: another relay may have it */ }
  }
  return taken;
}

/**
 * Explorer block lookup (GET /block) for blocks outside the local view. Verified
 * here (content hash + signature, and the hash must be the one asked for).
 */
export async function fetchBlockByHash(
  bases: readonly string[],
  hash: string,
  network: string,
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
): Promise<Block | null> {
  const results = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await fetchFn(`${base}/block?hash=${encodeURIComponent(hash)}&network=${encodeURIComponent(network)}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`block ${res.status}`);
      return (await res.json()) as { block?: string };
    }),
  );
  for (const r of results) {
    if (r.status !== 'fulfilled' || typeof r.value?.block !== 'string') continue;
    try {
      const block = blockFromBase64(r.value.block);
      if (block.hash === hash && verifyBlock(block)) return block;
    } catch { /* malformed — try the next relay */ }
  }
  return null;
}
