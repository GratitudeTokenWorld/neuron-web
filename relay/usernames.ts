/**
 * Username uniqueness (attester-enforced): a name belongs to the first HUMAN
 * (nid) attested for it. Owns the registry and its dirty bit.
 */

import { promises as fs } from 'fs';
import { USERNAMES_FILE } from './config.js';
import { atomicWrite } from './persist.js';

export interface UsernameClaim { accountId: string; nid?: string }

export const usernameRegistry = new Map<string, UsernameClaim>(); // username (lowercased) → { accountId, nid }
let usernameDirty = false;

export function markUsernamesDirty() { usernameDirty = true; }
export function usernamesDirty() { return usernameDirty; }

export async function loadUsernames() {
  try {
    for (const [u, v] of JSON.parse(await fs.readFile(USERNAMES_FILE, 'utf8'))) {
      // username → { accountId, nid }. Normalize the old string-only format.
      usernameRegistry.set(u, typeof v === 'string' ? { accountId: v, nid: undefined } : v);
    }
    console.log(`[Attester] Loaded ${usernameRegistry.size} username(s)`);
  } catch { /* none yet */ }
}
export async function saveUsernames() {
  if (!usernameDirty) return;
  usernameDirty = false;
  await atomicWrite(USERNAMES_FILE, JSON.stringify([...usernameRegistry.entries()]));
}

/** Wipe: free every name. */
export function clearUsernames() { usernameRegistry.clear(); usernameDirty = true; }
