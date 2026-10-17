import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fake = vi.hoisted(() => ({
  calls: [] as string[],
  appState: { localAccounts: [{ pub: 'a' }] as unknown[] },
}));
vi.mock('./state', () => ({
  appState: fake.appState,
  node: {
    ledger: { reset: () => { fake.calls.push('ledger.reset'); } },
    storage: { resetState: () => { fake.calls.push('storage.resetState'); } },
    store: { isStarted: () => true, clearAllContent: async () => { fake.calls.push('store.clearAllContent'); } },
    localKeys: new Map([['a', {}]]),
  },
}));
vi.mock('./wallet', () => ({ WALLET_KEY: 'neuronchain_wallet', saveWallet: () => {} }));
vi.mock('./dom', () => ({ $: () => ({}), toast: () => {} }));
vi.mock('../ledger/key-bridge', () => ({ engineKeysFromAppPrivate: () => ({}) }));
vi.mock('../core/reload-monitor', () => ({ writeReloadLog: () => {} }));
vi.mock('../core/crypto', () => ({ signData: async () => '' }));
vi.mock('../core/pin-crypto', () => ({}));

import { cachePinKey, getCachedPinKey } from './pin.js';
import { wipeLocalDeviceState } from './reset.js';

let removed: string[];
beforeEach(() => {
  removed = []; fake.calls = [];
  const m = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); },
    removeItem: (k: string) => { removed.push(k); m.delete(k); },
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('wipeLocalDeviceState', () => {
  it('clears every local store a reset owns, the wallet included', async () => {
    await wipeLocalDeviceState();
    expect(fake.calls).toEqual(['ledger.reset', 'storage.resetState', 'store.clearAllContent']);
    expect(fake.appState.localAccounts).toEqual([]);
    expect(removed).toEqual(expect.arrayContaining(['neuronchain_wallet', 'neuronchain_tab', 'neuronchain_facemaps']));
  });

  it('forgets cached PIN keys — a deferred (mid-recovery) reload must not leave them usable', async () => {
    cachePinKey('a', {} as CryptoKey);
    expect(getCachedPinKey('a')).not.toBeNull();
    await wipeLocalDeviceState();
    expect(getCachedPinKey('a')).toBeNull();
  });
});
