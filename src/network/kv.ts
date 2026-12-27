/**
 * The small values a node keeps between runs (device id, generation, relay
 * cache, …). The browser's localStorage by default; a server injects a
 * file-backed store (storage-node/data-dir.ts) before it builds the node.
 * DOM- and Node-free.
 */

export interface KeyValueStore {
  get(key: string): string | null;
  /** Durable when it returns, or throws. */
  set(key: string, value: string): void;
}

interface WebStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }

const webStorage = (): WebStorage => {
  const ls = (globalThis as { localStorage?: WebStorage }).localStorage;
  if (!ls) throw new Error('no localStorage');
  return ls;
};

// Throws where there is no localStorage, as a bare `localStorage` did: callers keep their fallbacks.
const browser: KeyValueStore = {
  get: (key) => webStorage().getItem(key),
  set: (key, value) => webStorage().setItem(key, value),
};

let current: KeyValueStore = browser;

export function kv(): KeyValueStore { return current; }

/** Before the node is built; values already read are not re-read. */
export function useKeyValueStore(store: KeyValueStore): void { current = store; }
