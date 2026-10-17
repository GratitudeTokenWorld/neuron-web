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

export interface ChallengeSession {
  type: string; createdAt: number; ip: string; used: boolean;
  /** Recovery sessions only: the ordered action draw. */
  sequence?: string[];
}

/** challengeId → { type, createdAt, ip, used } */
export const challengeSessions = new Map<string, ChallengeSession>();

/**
 * Drop expired sessions — only every 200th insert, so the scan is amortised
 * off the common path (the size check is the caller's, as it always was).
 */
function pruneEveryTwoHundred(now: number) {
  if (challengeSessions.size % 200 === 0) {
    for (const [id, s] of challengeSessions) {
      if (now - s.createdAt > CHALLENGE_TTL_MS) challengeSessions.delete(id);
    }
  }
}

export function issueChallenge(ip: string) {
  const challengeId = globalThis.crypto.randomUUID();
  const type = CHALLENGE_TYPES[Math.floor(Math.random() * CHALLENGE_TYPES.length)];
  const now = Date.now();
  challengeSessions.set(challengeId, { type, createdAt: now, ip, used: false });
  pruneEveryTwoHundred(now);
  return { challengeId, type, expiresAt: now + CHALLENGE_TTL_MS };
}

/**
 * Draw THIS relay's single-use ordered action sequence (3 of 5 ≈ 1-in-60):
 * a still photo or a replayed packet fails on the order.
 */
export function issueRecoveryChallenge(ip: string) {
  const challengeId = globalThis.crypto.randomUUID();
  const sequence = drawRecoverySequence();
  const now = Date.now();
  challengeSessions.set(challengeId, { type: 'recovery', sequence, createdAt: now, ip, used: false });
  // Logged, so "did the client reach the gate?" is answerable here.
  console.log(`[Recovery] challenge drawn ${sequence.join('→')} ip=${ip}`);
  pruneEveryTwoHundred(now);
  return { challengeId, sequence, expiresAt: now + CHALLENGE_TTL_MS };
}
