/**
 * Single-use challenge sessions for both gates: attestation (`/face-verify`)
 * and recovery release (`/recovery-share`). One map, so a session's `type`
 * decides which gate may spend it. Owns `challengeSessions`.
 */

import { drawRecoverySequence } from '../src/core/recovery-challenge.js';

// ── Face-verify session store ─────────────────────────────────────────────────
// The client performs every expression plus a head turn in random order; this
// draw only picks the turn DIRECTION (and is the per-attestation session nonce).
const CHALLENGE_TYPES = ['look-left', 'look-right'];
// 15 min, not 5: the challenge precedes the whole capture flow (framing, depth
// sweep, five actions, three samples), and a careful run passed 5 min → opaque 400.
export const CHALLENGE_TTL_MS = 15 * 60 * 1000;

/**
 * Hard ceiling on live sessions. The map is keyed by ids WE mint, but how many
 * get minted is the caller's choice: the per-IP limits (rate-limit.ts) are
 * friction, not a bound — an IPv6 /64 is 2^64 buckets. At the ceiling, NEW
 * sessions are refused (503) rather than the oldest evicted: an in-flight
 * session is a person mid-way through a capture flow of up to 15 minutes, and
 * a flood must not be able to throw that work away; a refused challenge is an
 * immediate, retryable error. ~200 B each → ~2 MB at the cap.
 */
export const MAX_CHALLENGE_SESSIONS = 10_000;

export interface ChallengeSession {
  type: string; createdAt: number; ip: string;
  /** Recovery sessions only: the ordered action draw. */
  sequence?: string[];
}

/**
 * challengeId → session. Single use is enforced by DELETING a session the
 * moment it is spent (consumeChallenge), so a used session holds no memory;
 * an unspent one is removed by expiry on the next insert (pruneExpired).
 */
export const challengeSessions = new Map<string, ChallengeSession>();

/**
 * Drop expired sessions from the FRONT of the map. Sessions are inserted in
 * createdAt order with one TTL, so the expired ones are always a prefix and
 * this is amortised O(1) per insert — no scan, no timer. (It replaced a prune
 * that ran only when size % 200 === 0: a delete could step the size off the
 * multiple and the prune then never ran.)
 */
export function pruneExpired(now = Date.now()) {
  for (const [id, s] of challengeSessions) {
    if (now - s.createdAt <= CHALLENGE_TTL_MS) break;
    challengeSessions.delete(id);
  }
}

/** Is there room for one more session? Prunes first, so expiry frees room. */
export function hasChallengeCapacity(now = Date.now()) {
  pruneExpired(now);
  return challengeSessions.size < MAX_CHALLENGE_SESSIONS;
}

/** Spend a session: it is gone from the map the moment it is used. */
export function consumeChallenge(challengeId: string) {
  challengeSessions.delete(challengeId);
}

/** null = at capacity (MAX_CHALLENGE_SESSIONS); the caller answers 503. */
export function issueChallenge(ip: string, now = Date.now()) {
  if (!hasChallengeCapacity(now)) return null;
  const challengeId = globalThis.crypto.randomUUID();
  const type = CHALLENGE_TYPES[Math.floor(Math.random() * CHALLENGE_TYPES.length)];
  challengeSessions.set(challengeId, { type, createdAt: now, ip });
  return { challengeId, type, expiresAt: now + CHALLENGE_TTL_MS };
}

/**
 * Draw THIS relay's single-use ordered action sequence (3 of 5 ≈ 1-in-60):
 * a still photo or a replayed packet fails on the order. null = at capacity.
 */
export function issueRecoveryChallenge(ip: string, now = Date.now()) {
  if (!hasChallengeCapacity(now)) return null;
  const challengeId = globalThis.crypto.randomUUID();
  const sequence = drawRecoverySequence();
  challengeSessions.set(challengeId, { type: 'recovery', sequence, createdAt: now, ip });
  // Logged, so "did the client reach the gate?" is answerable here.
  console.log(`[Recovery] challenge drawn ${sequence.join('→')} ip=${ip}`);
  return { challengeId, sequence, expiresAt: now + CHALLENGE_TTL_MS };
}
