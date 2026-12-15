import { sign as engineSign } from '../engine/core/keys';
import { keyBlobTs, verifyKeyBlobSig } from '../engine/core/key-blob-sig';
import { shamirSplit, shamirCombine } from '../core/shamir';
import type { TrajectoryProof, RecoveryAction } from '../core/recovery-challenge';

/**
 * Client side of the pinVersion=3 custody split (ARCHITECTURE.md §10.3,
 * SUPERNODE.md). With ≥2 attesters the secret is Shamir 2-of-n split, so no
 * single relay holds the third key factor; with one (LOCAL_ONLY) it falls back
 * to a legacy full-secret record. Release needs a per-relay trajectory proof
 * (recovery-challenge.ts).
 *
 * The share/secret is radioactive: never logged, never persisted outside
 * pin-crypto's device cache, ECDH-wrapped on the wire.
 */

/** What a relay returns from /recovery-share/release. */
interface WrappedShare { ephPub: string; iv: string; ct: string; x?: number; ts?: number }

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
  /**
   * Optional live descriptor, letting a relay that never attested this account
   * derive the nid from its OWN face DB and become a custodian (how an account
   * heals onto a relay that was down at creation). Unsigned by design: tampering
   * can only mis-bind or be refused on a relay holding nothing yet, and an
   * existing binding is never overwritten.
   */
  descriptor?: number[],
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
      ...(descriptor ? { descriptor } : {}),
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
 * A relay that never attested the account refuses (409) unless a live
 * descriptor is passed, so only creation/recovery can extend custody onto it.
 */
export async function refreshShareRedundancy(
  bases: readonly string[],
  accountId: string,
  network: string,
  secret: Uint8Array,
  enginePriv: string,
  descriptor?: number[],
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
    return storeOnRelay(base, accountId, network, hex(s.data), s.x, enginePriv, ts, timeoutMs, descriptor);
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

/** A relay's drawn recovery challenge, kept with the base that issued it. */
export interface RelayRecoveryChallenge {
  base: string;
  challengeId: string;
  sequence: RecoveryAction[];
}

/**
 * Fetch a release challenge from each base, keeping relay↔challenge pairing.
 * `want` caps how many relays we will perform for (2 covers Shamir k=2; a
 * legacy full-share account completes after the first release anyway).
 */
export async function fetchRecoveryChallenges(
  bases: readonly string[],
  network: string,
  want = 2,
  timeoutMs = 6_000,
): Promise<RelayRecoveryChallenge[]> {
  const out: RelayRecoveryChallenge[] = [];
  for (const base of bases) {
    if (out.length >= want) break;
    try {
      const res = await postJson(base, '/recovery-share/challenge', network, {}, timeoutMs);
      if (!res.ok) continue;
      const { challengeId, sequence } = await res.json() as { challengeId?: string; sequence?: RecoveryAction[] };
      if (challengeId && Array.isArray(sequence) && sequence.length) out.push({ base, challengeId, sequence });
    } catch { /* relay unreachable — try the next */ }
  }
  return out;
}

export interface ReleaseFailure {
  /** Longest server-side lockout seen across relays, if any said "locked". */
  retryAfterS?: number;
  /** Human-readable reason from the last relay that answered. */
  reason: string;
}

export type ReleaseResult =
  | { ok: true; secret: Uint8Array }
  | ({ ok: false } & ReleaseFailure);

/**
 * Release the recovery secret using per-relay trajectory proofs.
 *
 * `proofs` maps each challenged relay's base to the proof for ITS sequence —
 * one camera session performs the concatenation, the caller slices it up.
 * Completes on the first legacy full-secret release, or on two same-generation
 * Shamir shares with distinct x (mixing generations is refused — combining
 * across splits yields silent garbage, which is worse than failing).
 */
export async function releaseRecoveryShare(
  challenges: readonly RelayRecoveryChallenge[],
  proofs: ReadonlyMap<string, TrajectoryProof>,
  accountId: string,
  network: string,
  timeoutMs = 8_000,
): Promise<ReleaseResult> {
  let lastReason = 'no relay reachable';
  let retryAfterS: number | undefined;
  const shares: { x: number; data: Uint8Array; ts: number }[] = [];

  for (const ch of challenges) {
    const proof = proofs.get(ch.base);
    if (!proof) continue;
    try {
      // Fresh ephemeral per relay — reusing one across relays would let a
      // malicious relay correlate attempts, and keys are cheap.
      const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
      const ephPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));

      const res = await postJson(ch.base, '/recovery-share/release', network, {
        accountId, challengeId: ch.challengeId, proof, ephPub: hex(ephPubRaw),
      }, timeoutMs);
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { error?: string; retryAfterS?: number };
        lastReason = err.error || `release ${res.status}`;
        if (typeof err.retryAfterS === 'number') retryAfterS = Math.max(retryAfterS ?? 0, err.retryAfterS);
        continue;
      }

      const wrapped = await res.json() as WrappedShare;
      if (!wrapped?.ephPub || !wrapped.iv || !wrapped.ct) { lastReason = 'malformed release response'; continue; }
      const relayPub = await crypto.subtle.importKey(
        'raw', unhex(wrapped.ephPub) as unknown as BufferSource, { name: 'ECDH', namedCurve: 'P-256' }, false, [],
      );
      const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: relayPub }, eph.privateKey, 256);
      // SHA-256 of the ECDH x-coordinate — must mirror wrapShareForClient exactly.
      const aesRaw = await crypto.subtle.digest('SHA-256', bits);
      const aes = await crypto.subtle.importKey('raw', aesRaw, { name: 'AES-GCM' }, false, ['decrypt']);
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: unhex(wrapped.iv) as unknown as BufferSource }, aes, unhex(wrapped.ct) as unknown as BufferSource,
      );
      const data = new Uint8Array(plain);
      if (data.length !== 32) { lastReason = 'bad share length'; continue; }

      if (!wrapped.x) return { ok: true, secret: data };   // legacy full-secret record

      shares.push({ x: wrapped.x, data, ts: wrapped.ts ?? 0 });
      const partner = shares.find(s => s.x !== wrapped.x && s.ts === (wrapped.ts ?? 0));
      if (partner) {
        return { ok: true, secret: shamirCombine({ x: partner.x, data: partner.data }, { x: wrapped.x, data }) };
      }
      lastReason = 'one share obtained — need a second relay';
    } catch (e) {
      lastReason = (e as Error).message || 'relay unreachable';
    }
  }
  return { ok: false, reason: lastReason, retryAfterS };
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
