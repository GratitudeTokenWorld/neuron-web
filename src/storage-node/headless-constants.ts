/**
 * The build constants (vite.config.ts `define`) for the app's node running in plain Node. The relays are the only
 * setting, and the baked production relays its only default. Every development switch keeps its production value:
 * nothing here can set one, and a start refuses if anything else did.
 */
import { relayHttpBase } from '../network/account-resolver';
import { bakedBootstrapAddrs, peerIdFromMultiaddr } from '../network/p2p/relay-info';
import { REQUIRED_ATTESTERS, DEV_ATTESTERS, DEV_RECALL_AFTER_MS } from '../ledger/engine/types';
import { storageTiming, STORAGE_TIMING_PROFILES } from '../engine/content/provider-ledger';
import { TEST_FACE_BUILD } from '../core/test-face';
import { ConfigError } from './program-config';

/** vite.config.ts BOOTSTRAP_ADDRS without LOCAL_ONLY (headless-constants.test.ts keeps the two equal). */
export const PRODUCTION_RELAYS: readonly string[] = [
  '/dns4/185-104-183-235.nip.io/tcp/443/wss/http-path/relay-ws/p2p/12D3KooWAMF9ayzQ5ZzyamP3kfmpW5M5amx5UYPrqeX9TJ8qEKMR',
  '/dns4/185-104-181-173.nip.io/tcp/443/wss/http-path/relay-ws/p2p/12D3KooWFnPycrNLF6BLmpS2VikcjRoyYLPqShEpZnhyajkFXWJQ',
];

/** Each development switch and the one value a server runs it at; absent reads as that value too. */
const PRODUCTION_VALUES: Record<string, unknown> = {
  __REQUIRED_ATTESTERS__: 2, __DEV_ATTESTERS__: [], __RECALL_AFTER_MS__: undefined, __STORAGE_TIMING__: 'normal', __TEST_FACE__: false,
};

/** Why `relays` cannot be a server's relay list, or undefined. */
export function relayListError(relays: unknown): string | undefined {
  if (!Array.isArray(relays) || relays.length === 0) return 'no relays given';
  if (new Set(relays).size !== relays.length) return 'a relay is listed twice';
  for (const r of relays) {
    if (typeof r !== 'string' || !peerIdFromMultiaddr(r)) return `${String(r)} names no /p2p/ peer ID`;
    // A server dials relays over WebSockets and asks them over HTTP (askRelays, headless-relay-heads.ts).
    if (!relayHttpBase(r) || !/\/wss?(\/|$)/.test(r)) return `${r} is not a WebSocket relay address`;
  }
  return undefined;
}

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
