/**
 * Face-slot accounting (abandoned attempts must not burn a slot). A verify
 * spends a face slot AND claims the username, but most attempts never become an
 * account. Both stay PROVISIONAL until the open block is archived and are
 * released after FACE_USE_TTL_MS. Owns `pendingFaceUses`.
 */

import { faceDB, saveFaceDB } from './face.js';
import { usernameRegistry, markUsernamesDirty, usernamesDirty, saveUsernames } from './usernames.js';

export interface PendingFaceUse { nid: string; username: string; at: number; network: string }

export const pendingFaceUses = new Map<string, PendingFaceUse>();   // accountId → { nid, username, at, network }
export const FACE_USE_TTL_MS = 5 * 60 * 1000;

export function releaseStaleFaceUses(now = Date.now()) {
  // Local: saveFaceDB() has no module-level dirty bit.
  let faceDbDirty = false;
  for (const [accountId, use] of pendingFaceUses) {
    if (now - use.at < FACE_USE_TTL_MS) continue;
    pendingFaceUses.delete(accountId);
    const entry = faceDB().find(e => e.nid === use.nid && e.network === use.network);
    if (entry && entry.count > 0) {
      entry.count--;
      faceDbDirty = true;
      console.log(`[Attester] released unused face slot for acct=${String(accountId).slice(0, 12)}… → ${entry.count}`);
    }
    // Only release the name if it is still held by THIS abandoned attempt.
    const claim = use.username && usernameRegistry.get(use.username);
    if (claim && claim.accountId === accountId) {
      usernameRegistry.delete(use.username);
      markUsernamesDirty();
      console.log(`[Attester] released unused username "${use.username}"`);
    }
  }
  if (faceDbDirty) saveFaceDB().catch(() => {});
  if (usernamesDirty()) saveUsernames().catch(() => {});
}
