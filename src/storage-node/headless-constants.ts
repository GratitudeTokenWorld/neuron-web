/**
 * The build constants (vite.config.ts `define`) for the app's node running in plain Node. The relays are the only
 * setting, and the baked production relays its only default. Every development switch keeps its production value:
 * nothing here can set one, and a start refuses if anything else did.
 */
import { bakedBootstrapAddrs, relayListError } from '../network/p2p/relay-info';
import { REQUIRED_ATTESTERS, DEV_ATTESTERS, DEV_RECALL_AFTER_MS } from '../ledger/engine/types';
import { storageTiming, STORAGE_TIMING_PROFILES } from '../engine/content/provider-ledger';
import { TEST_FACE_BUILD } from '../core/test-face';
import { ConfigError } from './program-config';

/** vite.config.ts BOOTSTRAP_ADDRS without LOCAL_ONLY (headless-constants.test.ts keeps the two equal). */
export const PRODUCTION_RELAYS: readonly string[] = [
  '/dns4/185-104-183-235.nip.io/tcp/443/wss/http-path/relay-ws/p2p/12D3KooWLoXkh2mhAUqqvs4WUQZR1YAsGnXSUbvqFYhFBA1cBrLR',
  '/dns4/185-104-183-48.nip.io/tcp/443/wss/http-path/relay-ws/p2p/12D3KooWKDVLaCfdw5m348MDP7hDkAikuHmRDFALjNuQgn4rbg18',
  '/dns4/185-104-181-19.nip.io/tcp/443/wss/http-path/relay-ws/p2p/12D3KooWCt27jbQe4rMaDqwP7a8NdiZNerh9txF8KWwUEp5EePVD',
];

/** Each development switch and the one value a server runs it at; absent reads as that value too. */
const PRODUCTION_VALUES: Record<string, unknown> = {
  __REQUIRED_ATTESTERS__: 2, __DEV_ATTESTERS__: [], __RECALL_AFTER_MS__: undefined, __STORAGE_TIMING__: 'normal', __TEST_FACE__: false,
};

/**
 * Sets the relays as the baked list and checks every switch, as globals and as the modules already loaded read
 * them (a module keeps what it read at load). Throws, setting nothing, on any problem.
 */
export function installServerConstants(relays: readonly string[] = PRODUCTION_RELAYS): void {
  const bad = relayListError(relays);
  if (bad) throw new ConfigError(`${bad}: not started`);
  const g = globalThis as Record<string, unknown>;
  for (const [name, value] of Object.entries(PRODUCTION_VALUES)) {
    if (g[name] !== undefined && JSON.stringify(g[name]) !== JSON.stringify(value)) {
      throw new ConfigError(`${name} is set to a development value: not started`);
    }
  }
  const effective = [
    REQUIRED_ATTESTERS !== 2 && 'attester quorum',
    DEV_ATTESTERS.length > 0 && 'development attester',
    DEV_RECALL_AFTER_MS !== undefined && 'recall horizon',
    storageTiming() !== STORAGE_TIMING_PROFILES.normal && 'storage clock',
    TEST_FACE_BUILD && 'synthetic face',
  ].filter(Boolean);
  if (effective.length) throw new Error(`development value in force (${effective.join(', ')}): not started`);
  g.__BOOTSTRAP_ADDRS__ = [...relays];
  if (JSON.stringify(bakedBootstrapAddrs()) !== JSON.stringify(relays)) throw new Error('relays not in force: not started');
}
