/**
 * Provisional attestation state, and when a face slot may be given back.
 *
 * A verify spends a face slot AND claims the username, but many attempts never
 * become an account. The username stays PROVISIONAL until the open block is
 * archived and is released after FACE_USE_TTL_MS (releaseStaleFaceUses; owns
 * `pendingFaceUses`).
 *
 * The slot is bound to the account key it was attested for (F1, D0) and is
 * given back only when that key provably can never open (releaseUnopenedSlots):
 * an attestation is a capability — T5 bounds its window, not when an open
 * using it is published (ARCHITECTURE.md §10.2) — so "no open arrived in time"
 * proves nothing, and a slot freed on a clock let one face stockpile pairs.
 * What does prove it: an open needs one `personhood-judged` and k − 1
 * `personhood-spotcheck` from k DIFFERENT attesters whose windows overlap, a
 * checker signs only on a judge receipt younger than MAX_ATTESTATION_TTL_MS,
 * and receipts cannot be re-issued for a released key without a new judged
 * session here. So a binding whose window has closed is dead once every other
 * attester has signed what it holds for the key, none has a session in flight,
 * and the spotchecks are fewer than k − 1. At k = 2 a checker's binding is
 * never given back: this relay signed the one that is needed.
 * ARCHITECTURE.md §10.2 → *Face slots*.
 */

import { nameKey, usernameRegistry, markUsernamesDirty, usernamesDirty, saveUsernames } from './usernames.js';
import { MAX_ATTESTATION_TTL_MS } from '../src/engine/core/attestation.js';
import { sign, verify } from '../src/engine/core/keys.js';
import {
  bindSlot, faceForAccount, freeSlotIndex, markSlotComplete, provisionalBindings, releasedFaceForAccount, saveFaceDB,
  slotMeta, unbindSlot, type FaceEntry,
} from './face.js';
import type { AttesterKey } from './identity-keys.js';
import { ofNetwork } from './network-keys.js';

/** Ask every peer relay's `/judge/held` (each answer is verified by the caller; a dead peer answers nothing). */
export function peerHeldAsker(bases: readonly string[]): ReleaseDeps['ask'] {
  return async (network, accountId) => {
    const answers = await Promise.all(bases.map(async (base) => {
      try {
        const res = await fetch(`${base}/judge/held?account=${accountId}`, { headers: { 'x-network': network }, signal: AbortSignal.timeout(5_000) });
        return res.ok ? await res.json() as unknown : null;
      } catch { return null; }
    }));
    return answers.filter(a => a !== null);
  };
}

export interface PendingFaceUse { nid: string; username: string; at: number; network: string }

export const pendingFaceUses = new Map<string, PendingFaceUse>();   // `${network}:${accountId}` →
/**
 * As long as the attestation itself can be used (T5): a judged creation runs
 * judge → spot-check (which may queue) → PIN → share store, and the share
 * store finds the human through this entry. Was 5 min before D14.
 */
export const FACE_USE_TTL_MS = MAX_ATTESTATION_TTL_MS;

export function releaseStaleFaceUses(now = Date.now()) {
  for (const [key, use] of pendingFaceUses) {
    if (now - use.at < FACE_USE_TTL_MS) continue;
    pendingFaceUses.delete(key);
    // Only release the name if it is still held by THIS abandoned attempt.
    releaseNameOf(key.slice(use.network.length + 1), use.network, use.username);
  }
  if (usernamesDirty()) saveUsernames().catch(() => {});
}

function releaseNameOf(accountId: string, network: string, username: string) {
  const key = nameKey(network, username), claim = username && usernameRegistry.get(key);
  if (claim && claim.accountId === accountId) {
    usernameRegistry.delete(key);
    markUsernamesDirty();
    console.log(`[Attester] released unused username "${username}"`);
  }
}

// ── Giving a slot back ──────────────────────────────────────────────────────

/** A peer's clock may run behind ours: a checker refuses a receipt from 60 s in its future (service.ts). */
export const RELEASE_SKEW_MS = 60_000;
/**
 * At most one slot given back per face per day. Exact with honest peers; with a
 * LYING peer (it says "no spotcheck" for a pair it completed) the honest
 * relay's per-face bound is FACE_MAX + 1 a day instead of FACE_MAX — the cost
 * of not locking a human out for good after one failed attempt (ARCHITECTURE §10.2).
 */
export const FACE_RELEASE_SPACING_MS = 24 * 60 * 60 * 1000;
/** Peer questions per sweep: the sweep's work is bounded whatever the backlog. */
export const RELEASE_ASKS_PER_SWEEP = 16;

/** A peer attester's signed statement about one account key (`GET /judge/held`). */
export interface HeldAnswer {
  attesterPub: string;
  network: string;
  accountId: string;
  /** It holds — or may hold — the spotcheck half for this key (a legacy binding of unknown role says yes). */
  spotcheck: boolean;
  /** It holds any binding for this key. */
  any: boolean;
  /** A judge or spot session for this key is queued or running there: its verdict is not in yet. */
  inflight: boolean;
  /** Its clock when it answered: covers the window only if later than the window's close. */
  at: number;
  sig: string;
}

const ACCOUNT_RE = /^0[23][0-9a-f]{64}$/;

export function heldPayload(a: Omit<HeldAnswer, 'sig'>): string {
  return ['neuron-slot-held-v1', a.network, a.accountId, a.spotcheck ? 1 : 0, a.any ? 1 : 0, a.inflight ? 1 : 0, a.at, a.attesterPub].join('\n');
}

/** This relay's answer about `accountId` — what a peer asks before giving its judge slot back. */
export function heldAnswer(network: string, accountId: string, inflight: boolean, attester: AttesterKey, now = Date.now()): HeldAnswer {
  const face = faceForAccount(network, accountId);
  const role = face ? slotMeta(face, accountId).role : undefined;
  const body = { attesterPub: attester.pub, network, accountId, spotcheck: !!face && role !== 'judge', any: !!face, inflight, at: now };
  return { ...body, sig: sign(heldPayload(body), attester.priv) };
}

/** A well-formed answer signed by its named attester (who that may be is the caller's check). */
export function verifyHeld(x: unknown): x is HeldAnswer {
  const a = x as HeldAnswer | null;
  if (!a || typeof a !== 'object') return false;
  if (typeof a.attesterPub !== 'string' || typeof a.network !== 'string' || typeof a.accountId !== 'string'
    || typeof a.spotcheck !== 'boolean' || typeof a.any !== 'boolean' || typeof a.inflight !== 'boolean'
    || typeof a.at !== 'number' || !Number.isFinite(a.at) || typeof a.sig !== 'string') return false;
  return verify(a.sig, heldPayload(a), a.attesterPub);
}

export interface ReleaseDeps {
  /** Signatures an open needs in this network (k). Absent: 2. */
  quorum?: (network: string) => number;
  /** The attesters whose signature could complete a set with ours: the pick set minus this relay. */
  others: (network: string) => readonly string[];
  /** Every peer's answer about the key, unverified (verified here). */
  ask: (network: string, accountId: string) => Promise<unknown[]>;
  /** The account's attested open is archived here. */
  hasOpen: (network: string, accountId: string) => boolean;
  now?: () => number;
  log?: (m: string) => void;
}

type Verdict = 'free' | 'complete' | 'wait';

/**
 * What the peers' answers prove about a binding dated `at`, of `role`, where an open needs `k` signatures. A checker held its judge's signed
 * receipt, so it counts spotchecks alone: a judge that now denies its own gains nothing. An unknown role counts whatever a peer holds.
 */
export function judgePeers(network: string, accountId: string, at: number, role: 'judge' | 'checker' | undefined, others: readonly string[], answers: unknown[], k = 2): Verdict {
  let spotchecks = role === 'checker' ? 1 : 0;
  if (spotchecks >= k - 1) return 'complete';
  for (const pub of others) {
    // Signed after the window closed by its own clock: no spotcheck on our receipt can come later.
    const a = answers.find((x): x is HeldAnswer => verifyHeld(x) && x.attesterPub === pub
      && x.network === network && x.accountId === accountId && x.at > at + MAX_ATTESTATION_TTL_MS);
    if (!a) return 'wait';                       // unreachable, stale or forged: fail closed
    if (a.inflight) return 'wait';
    if (role === undefined ? a.any : a.spotcheck && ++spotchecks >= k - 1) return 'complete';
  }
  return 'free';
}

let suspended: string | null = null;
/** A completion mark not yet written: re-derived from the archive if lost, so it waits for the sweep's save. */
let marksDirty = false;
/** Set when an open turns up for a key whose slot was given back: a peer's statement was false. */
export function releasesSuspended(): string | null { return suspended; }
/** Tests only. */
export function resetReleaseSuspension() { suspended = null; }

/**
 * One sweep: give back every provisional slot that provably never became —
 * and can never become — an account. Returns how many were freed.
 */
export async function releaseUnopenedSlots(d: ReleaseDeps): Promise<number> {
  if (suspended) return 0;
  const now = () => d.now?.() ?? Date.now();
  const log = d.log ?? ((m: string) => console.log(m));
  let asked = 0, freed = 0, changed = false;
  const k = d.quorum ?? (() => 2);
  for (const [acct, face] of provisionalBindings(k)) {
    const m = slotMeta(face, acct);
    if (d.hasOpen(face.network, acct)) { markSlotComplete(face, acct); changed = true; continue; }
    if (now() < m.at + MAX_ATTESTATION_TTL_MS + RELEASE_SKEW_MS) continue;
    if (face.releasedAt !== undefined && now() - face.releasedAt < FACE_RELEASE_SPACING_MS) continue;
    if (asked >= RELEASE_ASKS_PER_SWEEP) break;
    asked++;
    const role = m.role === 'complete' ? undefined : m.role;
    const others = d.others(face.network);
    let answers: unknown[] = [];
    try { answers = others.length ? await d.ask(face.network, acct) : []; } catch { answers = []; }
    const verdict = judgePeers(face.network, acct, m.at, role, others, answers, k(face.network));
    if (verdict === 'wait') continue;
    // Re-read after the await: a retry may have re-dated it, its open may have landed, another release may have run.
    const now2 = slotMeta(face, acct);
    if (!face.bound || !Object.hasOwn(face.bound, acct) || now2.at !== m.at || now2.role !== m.role) continue;
    if (verdict === 'complete' || d.hasOpen(face.network, acct)) { markSlotComplete(face, acct); changed = true; continue; }
    if (suspended || (face.releasedAt !== undefined && now() - face.releasedAt < FACE_RELEASE_SPACING_MS)) continue;
    unbindSlot(face, acct, now());
    const use = pendingFaceUses.get(`${face.network}:${acct}`);
    pendingFaceUses.delete(`${face.network}:${acct}`);
    releaseUsernamesOf(acct, face.network, use?.username);
    changed = true; freed++;
    log(`[Attester] released face slot acct=${acct.slice(0, 12)}… (face now holds ${face.count}) — `
      + `${role === 'judge' ? 'judged here, too few spot-checks' : role === 'checker' ? 'spot-checked here, too few others did' : 'no peer attested it'} (${others.length} peer(s) signed), no open`);
  }
  if (changed || marksDirty) { marksDirty = false; await saveFaceDB().catch(() => {}); }
  if (usernamesDirty()) saveUsernames().catch(() => {});
  return freed;
}

function releaseUsernamesOf(accountId: string, network: string, username?: string) {
  if (username) { releaseNameOf(accountId, network, username); return; }
  for (const [key, claim] of usernameRegistry) {
    if (claim.accountId === accountId && ofNetwork(key, network)) releaseNameOf(accountId, network, key.slice(network.length + 1));
  }
}

/**
 * The archive admitted `accountId`'s open: its slot is held for good. An open
 * for a key whose slot was given back means a peer said "no spotcheck" for a
 * pair it had completed — logged, the slot re-taken (the count may pass
 * FACE_MAX: it is what exists), and every further release stopped.
 */
export function noteOpenArchived(network: string, accountId: string, now = Date.now()) {
  if (!ACCOUNT_RE.test(accountId)) return;
  const rel = releasedFaceForAccount(network, accountId);
  if (rel) {
    if (!suspended) console.error(`[Attester] ⚠ an open arrived for acct=${accountId.slice(0, 12)}… whose face slot was given back `
      + 'on peers\' signed word that its pair never completed — a peer statement was false; slot releases suspended');
    suspended = `open for released ${accountId.slice(0, 12)}…`;
    if (!faceForAccount(network, accountId)) bindSlot(rel, accountId, freeSlotIndex(rel), 'complete', now, true);
    saveFaceDB().catch(() => {});
    return;
  }
  const face: FaceEntry | undefined = faceForAccount(network, accountId);
  if (face && slotMeta(face, accountId).role !== 'complete' && slotMeta(face, accountId).role !== 'checker') {
    markSlotComplete(face, accountId);
    marksDirty = true;
  }
}
