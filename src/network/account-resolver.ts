import { verify as engineVerify } from '../engine/core/keys';
import { decodeBlock, verifyBlock, type Block } from '../engine/core/block';
import { hexToBytes, type Hex } from '../engine/core/hash';
import type { CounterpartyPacket, MintProof } from '../engine/core/counterparty-proof';
import type { FileRecord } from '../engine/content/file-index';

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

/** The exact payload the account owner signs (same as node.ts signAccountData). */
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
 * Resolve one account record from a set of relay HTTP bases, in parallel.
 * Returns the best VERIFIED record (highest `_version` among valid responses),
 * or null if no relay returned a verifiable record. Unreachable relays and
 * 404s are skipped silently — any single healthy relay suffices.
 */
export async function resolveAccountFromRelays(
  bases: readonly string[],
  query: ResolveQuery,
  network: string,
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
): Promise<AccountRecord | null> {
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

  let best: AccountRecord | null = null;
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    const rec = r.value;
    if (!rec || !rec.pub || !rec.username) continue;
    if (!verifyAccountRecordSig(rec)) continue; // forged/unsigned → useless
    // The username asked for must be the one the record binds (a relay must not
    // answer "alice" with a valid record for "mallory").
    if ('username' in query && String(rec.username).toLowerCase() !== query.username.trim().toLowerCase()) continue;
    if ('pub' in query && rec.pub !== query.pub) continue;
    if (!best) { best = rec; continue; }
    if (rec.pub === best.pub) {
      // Same account from two relays → the owner's monotonic counter ranks them.
      if (Number(rec._version ?? 0) > Number(best._version ?? 0)) best = rec;
    } else if (Number(rec.createdAt ?? 0) > Number(best.createdAt ?? 0)) {
      // DIFFERENT accounts claiming one username (a pre-reset registration
      // still served). `_version` is per-BROWSER and meaningless across
      // accounts — comparing it once misrouted a payment. Newest `createdAt` wins.
      best = rec;
    }
  }
  return best;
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
  sends: PendingSendHint[];
}

/**
 * Offline-transfer discovery (GET /pending-sends): which send/nft-send blocks
 * are addressed to `pub`, so an offline or freshly recovered recipient learns
 * what to claim. O(own inbound), union across relays. A HINT only — each send
 * is then proven via `/head-proof`, so a lying relay wastes a request at worst.
 */
export async function fetchPendingSends(
  bases: readonly string[],
  pub: string,
  network: string,
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
): Promise<PendingSendsResult> {
  const results = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await fetchFn(`${base}/pending-sends?pub=${encodeURIComponent(pub)}&network=${encodeURIComponent(network)}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`pending-sends ${res.status}`);
      return (await res.json()) as { headIndex?: number; sends?: PendingSendHint[] } | PendingSendHint[];
    }),
  );
  const byHash = new Map<string, PendingSendHint>();
  let headIndex = -1;
  for (const r of results) {
    if (r.status !== 'fulfilled' || !r.value) continue;
    // Tolerate the pre-headIndex relay shape (bare array) during rollout.
    const body = Array.isArray(r.value) ? { headIndex: -1, sends: r.value } : r.value;
    headIndex = Math.max(headIndex, Number(body.headIndex ?? -1));
    for (const hint of body.sends ?? []) {
      if (!hint || typeof hint.sender !== 'string' || typeof hint.blockHash !== 'string') continue;
      byHash.set(hint.blockHash, hint);
    }
  }
  return { headIndex, sends: [...byHash.values()] };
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
        `${base}/providers?network=${encodeURIComponent(network)}&limit=${encodeURIComponent(String(limit))}`,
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
    for (const hex of r.value?.blocks ?? []) {
      try {
        const block = decodeBlock(hexToBytes(hex));
        byHash.set(block.hash, block);   // union across relays, deduped
      } catch { /* undecodable row — the fold would reject it anyway */ }
    }
  }
  return [...byHash.values()];
}

/**
 * File-record lookup (GET /files) — the union across relays (ARCHITECTURE.md
 * §8.5). Records are returned UNVERIFIED; `foldFileRecords` verifies them.
 * `archiveTotals` stays per-relay on purpose (live files only): summing relays
 * double-counts, and no node knows a network total — present each as what one
 * archive can see.
 */
export async function fetchFileRecords(
  bases: readonly string[],
  network: string,
  query: { cid?: string; owner?: string; withdrawn?: boolean; limit?: number } = {},
  fetchFn: typeof fetch = (...args) => fetch(...args),
  timeoutMs = 5_000,
  onBaseResult?: BaseResultReporter,
): Promise<{ records: FileRecord[]; archiveTotals: number[] }> {
  const params = new URLSearchParams({ network });
  if (query.cid) params.set('cid', query.cid);
  if (query.owner) params.set('owner', query.owner);
  if (query.withdrawn) params.set('withdrawn', '1');
  if (query.limit !== undefined) params.set('limit', String(query.limit));

  const results = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await fetchFn(`${base}/files?${params.toString()}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`files ${res.status}`);
      return (await res.json()) as { records?: FileRecord[]; total?: number };
    }),
  );

  // Union, newest-per-CID. A relay serving a stale announcement must not
  // outrank another relay's newer withdrawal of the same file.
  const byCid = new Map<string, FileRecord>();
  const archiveTotals: number[] = [];
  for (const [i, r] of results.entries()) {
    onBaseResult?.(bases[i]!, r.status === 'fulfilled');
    if (r.status !== 'fulfilled') continue;
    if (typeof r.value?.total === 'number') archiveTotals.push(r.value.total);
    for (const rec of r.value?.records ?? []) {
      if (!rec || typeof rec.cid !== 'string') continue;
      const prev = byCid.get(rec.cid);
      if (!prev || Number(rec.timestamp) > Number(prev.timestamp)) byCid.set(rec.cid, rec);
    }
  }
  return { records: [...byCid.values()], archiveTotals };
}

/**
 * G2 — fetch a counterparty proof packet (GET /head-proof): sender's open + head
 * + send with two RFC-6962 audit paths. Verified in the ledger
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
        openHex?: string; headHex?: string; sendHex?: string; openProof?: Hex[]; sendProof?: Hex[];
      };
    }),
  );
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    const p = r.value;
    if (!p?.openHex || !p.headHex || !p.sendHex || !Array.isArray(p.openProof) || !Array.isArray(p.sendProof)) continue;
    try {
      return {
        openBlock: decodeBlock(hexToBytes(p.openHex)),
        headBlock: decodeBlock(hexToBytes(p.headHex)),
        sendBlock: decodeBlock(hexToBytes(p.sendHex)),
        openInclusionProof: p.openProof,
        sendInclusionProof: p.sendProof,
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
        openHex?: string; headHex?: string; mintHex?: string; openProof?: Hex[]; mintProof?: Hex[];
      };
    }),
  );
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    const p = r.value;
    if (!p?.openHex || !p.headHex || !p.mintHex || !Array.isArray(p.openProof) || !Array.isArray(p.mintProof)) continue;
    try {
      return {
        openBlock: decodeBlock(hexToBytes(p.openHex)),
        headBlock: decodeBlock(hexToBytes(p.headHex)),
        mintBlock: decodeBlock(hexToBytes(p.mintHex)),
        openInclusionProof: p.openProof,
        mintInclusionProof: p.mintProof,
      };
    } catch { /* malformed — try the next relay */ }
  }
  return null;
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
      return (await res.json()) as { blockHex?: string };
    }),
  );
  for (const r of results) {
    if (r.status !== 'fulfilled' || !r.value?.blockHex) continue;
    try {
      const block = decodeBlock(hexToBytes(r.value.blockHex));
      if (block.hash === hash && verifyBlock(block)) return block;
    } catch { /* malformed — try the next relay */ }
  }
  return null;
}
