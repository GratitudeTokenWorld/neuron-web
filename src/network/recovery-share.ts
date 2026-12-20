import { sign as engineSign } from '../engine/core/keys';
import { keyBlobTs, verifyKeyBlobSig } from '../engine/core/key-blob-sig';
import { shamirSplit, shamirCombine } from '../core/shamir';
import type { WrappedShare } from './judge-client';

/**
 * Client side of the pinVersion=3 custody split (ARCHITECTURE.md §10.3,
 * SUPERNODE.md). With ≥2 attesters the secret is Shamir 2-of-n split, so no
 * single relay holds the third key factor; with one (LOCAL_ONLY) it falls back
 * to a legacy full-secret record. Release (D14): each custodian releases its
 * share only on its own judgement of a live session (relay/judge/, purpose
 * 'recovery'), wrapped to the attempt's ephemeral key; this module unwraps
 * and combines (combineReleasedShares).
 *
 * The share/secret is radioactive: never logged, never persisted outside
 * pin-crypto's device cache, ECDH-wrapped on the wire.
 */

const hex = (b: Uint8Array): string => Array.from(b).map(x => x.toString(16).padStart(2, '0')).join('');
const unhex = (s: string): Uint8Array => Uint8Array.from(s.match(/.{2}/g)!.map(x => parseInt(x, 16)));

async function postJson(base: string, path: string, network: string, body: unknown, timeoutMs: number): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-network': network },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Store one share (or the full secret, x undefined) on one relay, signed. */
async function storeOnRelay(
  base: string,
  accountId: string,
  network: string,
  shareHex: string,
  x: number | undefined,
  enginePriv: string,
  ts: number,
  timeoutMs: number,
): Promise<boolean> {
  try {
    // x rides inside the signed payload — a MITM must not be able to strip or
    // renumber a share coordinate (silent reconstruction corruption).
    const payload = x !== undefined
      ? `recovery-share:${accountId}:${network}:${x}:${shareHex}:${ts}`
      : `recovery-share:${accountId}:${network}:${shareHex}:${ts}`;
    const sig = engineSign(payload, enginePriv);
    const res = await postJson(base, '/recovery-share', network, {
      accountId, share: shareHex, ts, sig,
      ...(x !== undefined ? { x } : {}),
    }, timeoutMs);
    return res.ok;
  } catch {
    return false;
  }
}

export interface StoreShareResult {
  /** Relays that accepted their share. */
  stored: number;
  /** 'shamir' = 2-of-n split; 'full' = single-custodian legacy record. */
  mode: 'shamir' | 'full';
}

/**
 * Distribute the recovery secret across the relay bases. ≥2 bases → Shamir
 * split with ONE ts for the whole fan-out: relays keep newest-ts-wins, and
 * shares from different splits combine into garbage (shamir.test.ts).
 * The CALLER judges `stored` sufficiency (creation demands ≥2 in shamir mode).
 */
export async function storeRecoveryShare(
  bases: readonly string[],
  accountId: string,
  network: string,
  secret: Uint8Array,
  enginePriv: string,
  timeoutMs = 6_000,
): Promise<StoreShareResult> {
  const ts = Date.now();
  if (bases.length < 2) {
    const ok = bases.length === 1
      && await storeOnRelay(bases[0], accountId, network, hex(secret), undefined, enginePriv, ts, timeoutMs);
    return { stored: ok ? 1 : 0, mode: 'full' };
  }
  const shares = shamirSplit(secret, bases.length);
  const results = await Promise.all(
    bases.map((base, i) => storeOnRelay(base, accountId, network, hex(shares[i].data), shares[i].x, enginePriv, ts, timeoutMs)),
  );
  return { stored: results.filter(Boolean).length, mode: 'shamir' };
}

// ── Share refresh (redundancy repair) ────────────────────────────────────────
// A share set fixed at creation degrades monotonically (2-of-2 if only two
// attesters were up), so whenever the client legitimately holds the secret it
// re-splits across every reachable attester (SUPERNODE.md → share sets self-heal).

/** One relay's answer to "do you hold a share for this account?" */
export interface ShareStatus {
  base: string;
  has: boolean;
  x: number | null;
  ts: number;
}

export interface RefreshPlan {
  /** Bases holding a share from the CURRENT (newest) split. */
  holders: string[];
  /** True when re-splitting would strictly increase the custodian count. */
  shouldRefresh: boolean;
  reason: string;
}

/**
 * Decide whether to re-split — pure, because getting this wrong DESTROYS
 * redundancy. Only ever EXPAND (a smaller re-split during an outage overwrites
 * good custodians), and count only CURRENT-generation holders (older splits
 * cannot combine with the current one).
 */
export function planShareRefresh(statuses: readonly ShareStatus[]): RefreshPlan {
  const reachable = statuses.map(s => s.base);
  const held = statuses.filter(s => s.has);
  const newestTs = held.reduce((m, s) => Math.max(m, s.ts), 0);
  const holders = held.filter(s => s.ts === newestTs).map(s => s.base);
  if (reachable.length < 2) {
    return { holders, shouldRefresh: false, reason: 'fewer than 2 relays reachable — cannot maintain k=2' };
  }
  if (reachable.length <= holders.length) {
    return { holders, shouldRefresh: false, reason: `already spread across ${holders.length} custodian(s)` };
  }
  return {
    holders,
    shouldRefresh: true,
    reason: `${holders.length} custodian(s) for ${reachable.length} reachable relays`,
  };
}

/** Ask every base whether it holds a share (no secret material crosses). */
async function fetchShareStatuses(
  bases: readonly string[],
  accountId: string,
  network: string,
  timeoutMs = 5_000,
): Promise<ShareStatus[]> {
  const results = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await fetch(
        `${base}/recovery-share/status?accountId=${encodeURIComponent(accountId)}&network=${encodeURIComponent(network)}`,
        { signal: AbortSignal.timeout(timeoutMs) },
      );
      if (!res.ok) throw new Error(`status ${res.status}`);
      const body = await res.json() as { has?: boolean; x?: number | null; ts?: number };
      return { base, has: !!body.has, x: body.x ?? null, ts: Number(body.ts ?? 0) };
    }),
  );
  // Unreachable relays are absent, never counted as non-holders — a transient
  // outage must not look like lost redundancy.
  return results.flatMap(r => (r.status === 'fulfilled' ? [r.value] : []));
}

export interface RefreshResult {
  refreshed: boolean;
  /** Custodians holding a usable, current-generation share afterwards. */
  custodians: number;
  reason: string;
}

/**
 * Split the targets into the two groups the write order depends on — pure so
 * the ORDER is unit-testable. A stale-generation holder counts as a non-holder:
 * it has nothing usable to lose, so it is safe to write first.
 */
export function orderRefreshTargets(
  statuses: readonly ShareStatus[],
  plan: RefreshPlan,
): { nonHolders: string[]; holders: string[] } {
  const holderSet = new Set(plan.holders);
  return {
    nonHolders: statuses.map(s => s.base).filter(b => !holderSet.has(b)),
    holders: statuses.map(s => s.base).filter(b => holderSet.has(b)),
  };
}

/**
 * Repair redundancy: re-split the secret across every reachable attester.
 *
 * ⚠ WRITE ORDER IS THE SAFETY PROPERTY. A new-generation share invalidates the
 * old one on that relay, so a partial "write to everyone" can leave neither
 * generation with 2 holders (broke a live account in dev, 2026-08-15).
 * Invariant: at every moment the old OR the new generation has ≥2 holders.
 *  1. Non-holders first (nothing to lose); if NONE accepts, abort untouched.
 *  2. Then convert holders one at a time — all of them, so the next session
 *     sees one consistent generation.
 * A relay that never attested the account refuses (409): custody extends only
 * onto relays that judged or checked its open (no client descriptor binds one).
 */
export async function refreshShareRedundancy(
  bases: readonly string[],
  accountId: string,
  network: string,
  secret: Uint8Array,
  enginePriv: string,
  timeoutMs = 6_000,
): Promise<RefreshResult> {
  const statuses = await fetchShareStatuses(bases, accountId, network, timeoutMs);
  const plan = planShareRefresh(statuses);
  if (!plan.shouldRefresh) {
    return { refreshed: false, custodians: plan.holders.length, reason: plan.reason };
  }
  const { nonHolders, holders } = orderRefreshTargets(statuses, plan);
  const targets = [...nonHolders, ...holders];
  const ts = Date.now();
  const shares = shamirSplit(secret, targets.length);
  const shareFor = new Map(targets.map((b, i) => [b, shares[i]]));
  const write = (base: string) => {
    const s = shareFor.get(base)!;
    return storeOnRelay(base, accountId, network, hex(s.data), s.x, enginePriv, ts, timeoutMs);
  };

  // ── phase 1: relays with nothing to lose ──
  let newGen = 0;
  for (const base of nonHolders) if (await write(base)) newGen++;
  if (newGen === 0) {
    return {
      refreshed: false,
      custodians: plan.holders.length,
      reason: `no new custodian accepted a share (a relay that never attested this account cannot hold one) — existing set left untouched`,
    };
  }

  // ── phase 2: convert current holders, sequentially ──
  for (const base of holders) if (await write(base)) newGen++;

  if (newGen < 2) {
    // Only reachable when the account was ALREADY below threshold.
    return { refreshed: false, custodians: newGen, reason: `only ${newGen} custodian(s) accepted — account was already below threshold` };
  }
  return { refreshed: true, custodians: newGen, reason: `re-split across ${newGen} of ${targets.length} relays` };
}

export interface ReleaseFailure {
  /** Longest server-side lockout seen across relays, if any said "locked". */
  retryAfterS?: number;
  /** Human-readable reason. */
  reason: string;
}

export type ReleaseResult =
  | { ok: true; secret: Uint8Array }
  | ({ ok: false } & ReleaseFailure);

/** Open one released share with the attempt's ephemeral key — mirrors relay/recovery.ts wrapShareForClient. */
export async function unwrapShare(w: WrappedShare, eph: { privateKey: CryptoKey }): Promise<Uint8Array | null> {
  try {
    const relayPub = await crypto.subtle.importKey(
      'raw', unhex(w.ephPub) as unknown as BufferSource, { name: 'ECDH', namedCurve: 'P-256' }, false, [],
    );
    const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: relayPub }, eph.privateKey, 256);
    // SHA-256 of the ECDH x-coordinate.
    const aes = await crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', bits), { name: 'AES-GCM' }, false, ['decrypt']);
    const plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unhex(w.iv) as unknown as BufferSource }, aes, unhex(w.ct) as unknown as BufferSource,
    ));
    return plain.length === 32 ? plain : null;
  } catch { return null; }
}

/**
 * The recovery secret from the shares the custodians released (judge first,
 * then checker). A legacy full-secret record (no x) completes alone; Shamir
 * shares need two of one split — same `ts`, distinct x — because shares from
 * different splits combine into silent garbage, worse than failing.
 */
export async function combineReleasedShares(released: readonly WrappedShare[], eph: { privateKey: CryptoKey }): Promise<ReleaseResult> {
  const shares: { x: number; data: Uint8Array; ts: number }[] = [];
  let reason = released.length ? 'one share obtained — need a second custodian' : 'no custodian released a share';
  for (const w of released) {
    if (!w?.ephPub || !w.iv || !w.ct) { reason = 'malformed release'; continue; }
    const data = await unwrapShare(w, eph);
    if (!data) { reason = 'a released share did not open with this attempt\'s key'; continue; }
    if (!w.x) return { ok: true, secret: data };
    const partner = shares.find(s => s.x !== w.x && s.ts === w.ts);
    if (partner) return { ok: true, secret: shamirCombine({ x: partner.x, data: partner.data }, { x: w.x, data }) };
    if (shares.some(s => s.x !== w.x)) reason = 'the shares are from different splits (a refresh was interrupted) — retry';
    shares.push({ x: w.x, data, ts: w.ts });
  }
  return { ok: false, reason };
}

/**
 * Store the OWNER-SIGNED blob on every relay base (replaces the removed
 * keyblobs gossip, G3). Best-effort: local IDB is primary; relay copies serve
 * wiped-device recovery, and the next blob update retries any relay that missed
 * this one. Relays refuse a blob without a valid `sig` (403) — sign with
 * `signKeyBlob` first (Libp2pNetwork.saveKeyBlob does).
 */
export async function storeKeyBlobOnRelays(
  bases: readonly string[],
  blob: Record<string, unknown>,
  network: string,
  timeoutMs = 6_000,
): Promise<number> {
  const results = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await postJson(base, '/keyblob', network, { blob }, timeoutMs);
      if (!res.ok) throw new Error(`keyblob store ${res.status}`);
    }),
  );
  return results.filter(r => r.status === 'fulfilled').length;
}

/**
 * Pick the blob to recover from among the relays' answers — pure, because a
 * wrong pick is a failed recovery. Only answers whose owner signature verifies
 * (and that answer the question asked) count: a relay can withhold a blob, not
 * forge or alter one. Within ONE pub the newest `ts` wins. Across DIFFERENT
 * pubs under one username a signature settles nothing (anyone can sign a blob
 * naming any username), and `ts` is signer-chosen, so:
 *  - `expectedPub` (the /resolve owner) decides when the caller has it;
 *  - otherwise the pub most relays answered with, newest `ts` only as the
 *    tie-break — recovery still proceeds when relays disagree, and a wrong blob
 *    cannot be opened by the owner's face+PIN+share anyway (denial, not theft).
 */
export function pickVerifiedKeyBlob(
  answers: readonly (Record<string, unknown> | null | undefined)[],
  query: { username: string } | { pub: string },
  network: string,
  expectedPub?: string,
): Record<string, unknown> | null {
  const wantName = 'username' in query ? query.username.trim().toLowerCase() : undefined;
  const wantPub = 'pub' in query ? query.pub : expectedPub;
  const byPub = new Map<string, { blob: Record<string, unknown>; votes: number }>();
  for (const blob of answers) {
    if (!blob || typeof blob !== 'object' || !verifyKeyBlobSig(blob, network)) continue;
    if (wantName !== undefined && blob.username !== wantName) continue;
    if (wantPub !== undefined && blob.pub !== wantPub) continue;
    const seen = byPub.get(String(blob.pub));
    if (!seen) byPub.set(String(blob.pub), { blob, votes: 1 });
    else { seen.votes++; if (keyBlobTs(blob) > keyBlobTs(seen.blob)) seen.blob = blob; }
  }
  let best: { blob: Record<string, unknown>; votes: number } | null = null;
  for (const c of byPub.values()) {
    if (!best || c.votes > best.votes || (c.votes === best.votes && keyBlobTs(c.blob) > keyBlobTs(best.blob))) best = c;
  }
  if (byPub.size > 1) {
    console.warn(`[keyblob] relays answered with ${byPub.size} different accounts for one name — using the most-attested`);
  }
  return best?.blob ?? null;
}

/**
 * Fetch the key blob for a username (or pub) from the relays. Plain GET with
 * query params only — no preflight, mirroring /resolve. Every answer is
 * signature-verified before it can be chosen (pickVerifiedKeyBlob).
 */
export async function fetchKeyBlobFromRelays(
  bases: readonly string[],
  query: { username: string } | { pub: string },
  network: string,
  timeoutMs = 6_000,
  expectedPub?: string,
  fetchFn: typeof fetch = (...args) => fetch(...args),
): Promise<Record<string, unknown> | null> {
  const param = 'username' in query
    ? `username=${encodeURIComponent(query.username.trim().toLowerCase())}`
    : `pub=${encodeURIComponent(query.pub)}`;
  const results = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await fetchFn(`${base}/keyblob?${param}&network=${encodeURIComponent(network)}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`keyblob ${res.status}`);
      return (await res.json()) as Record<string, unknown>;
    }),
  );
  return pickVerifiedKeyBlob(
    results.map(r => (r.status === 'fulfilled' ? r.value : null)), query, network, expectedPub,
  );
}
