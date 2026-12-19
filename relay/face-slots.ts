/**
 * Provisional attestation state. A verify spends a face slot AND claims the
 * username, but most attempts never become an account. The username stays
 * PROVISIONAL until the open block is archived and is released after
 * FACE_USE_TTL_MS. The face slot is NOT released: it is bound to the account
 * key it was attested for (F1, D0 — releasing it let one face stockpile
 * attestations for fresh keys), and only that key may reuse it. Owns
 * `pendingFaceUses`.
 */

import { usernameRegistry, markUsernamesDirty, usernamesDirty, saveUsernames } from './usernames.js';

export interface PendingFaceUse { nid: string; username: string; at: number; network: string }

export const pendingFaceUses = new Map<string, PendingFaceUse>();   // accountId → { nid, username, at, network }
export const FACE_USE_TTL_MS = 5 * 60 * 1000;

export function releaseStaleFaceUses(now = Date.now()) {
  for (const [accountId, use] of pendingFaceUses) {
    if (now - use.at < FACE_USE_TTL_MS) continue;
    pendingFaceUses.delete(accountId);
    // Only release the name if it is still held by THIS abandoned attempt.
    const claim = use.username && usernameRegistry.get(use.username);
    if (claim && claim.accountId === accountId) {
      usernameRegistry.delete(use.username);
      markUsernamesDirty();
      console.log(`[Attester] released unused username "${use.username}"`);
    }
  }
  if (usernamesDirty()) saveUsernames().catch(() => {});
}
