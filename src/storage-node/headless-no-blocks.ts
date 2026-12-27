import { SmokeStore } from '../network/smoke-store';

/**
 * A content store that holds no blocks, for a server node until its block store is wired (block-store.ts): it reads
 * as empty and stopped, so storage paths skip it, and any other method throws rather than pretend to have stored.
 */
export function noBlocks(): SmokeStore {
  const fixed: Record<string, unknown> = {
    start: async () => {}, stop: async () => {}, isStarted: () => false,
    getSmokeHostname: async () => undefined, addPeerFallback: () => {}, getAllPeerFallbacks: () => [],
    setProviderClassifier: () => {}, setBlockPushHandler: () => {},
    listCached: async () => [], isCached: async () => false, hasLocalBlock: async () => false,
    storageUsedBytes: async () => 0, getClaims: async () => null, cascadeOf: async () => [],
  };
  return new Proxy(fixed, {
    get: (t, k) => typeof k === 'symbol' || k in t || !(k in SmokeStore.prototype) ? t[k as string]
      : async () => { throw new Error(`no block store on this server yet (${k})`); },
  }) as unknown as SmokeStore;
}
