/**
 * Username uniqueness (attester-enforced): a name belongs to the first HUMAN
 * (nid) attested for it on that network. Owns the registry and its dirty bit.
 */

import { USERNAMES_FILE } from './config.js';
import { atomicWrite, readStoredList } from './persist.js';
import { forgetNetwork } from './network-keys.js';

export interface UsernameClaim { accountId: string; nid?: string }

/** {@link nameKey} → who holds the name. */
export const usernameRegistry = new Map<string, UsernameClaim>();
/** The same name on another network is another person's to take. `username` is lowercased. */
export const nameKey = (network: string, username: string) => `${network}:${username}`;
let usernameDirty = false;

export function markUsernamesDirty() { usernameDirty = true; }
export function usernamesDirty() { return usernameDirty; }

export async function loadUsernames() {
  for (const [key, claim] of await readStoredList<[string, UsernameClaim]>(USERNAMES_FILE)) {
    if (!/^(testnet|mainnet):./.test(key) || !claim?.accountId) throw new Error(`${USERNAMES_FILE} holds a name of no network`);
    usernameRegistry.set(key, claim);
  }
  console.log(`[Attester] Loaded ${usernameRegistry.size} username(s)`);
}
export async function saveUsernames() {
  if (!usernameDirty) return;
  usernameDirty = false;
  await atomicWrite(USERNAMES_FILE, JSON.stringify([...usernameRegistry.entries()]));
}

/** Wipe: free the names. */
export function clearUsernames(network?: string) { forgetNetwork(network, usernameRegistry); usernameDirty = true; }
