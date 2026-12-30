/**
 * One relay serves two networks and only the testnet is ever reset, so every
 * store names the network in its keys and a reset takes that network's entries
 * alone (ARCHITECTURE.md §13 S62).
 */

/** Empties `maps`, keyed `network` or `network:…` / `network …`, of one network's entries; of all without one (tests). */
export function forgetNetwork(network: string | undefined, ...maps: Pick<Map<string, unknown>, 'keys' | 'delete' | 'clear'>[]): void {
  for (const m of maps) {
    if (network === undefined) { m.clear(); continue; }
    for (const k of m.keys()) if (ofNetwork(k, network)) m.delete(k);
  }
}

export const ofNetwork = (key: string, network: string): boolean =>
  key.startsWith(network) && (key.length === network.length || key[network.length] === ':' || key[network.length] === ' ');
