import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The package's build (scripts/build-lib.mts): relays an app may name, and a page no relay serves. */
const BUILT = '/dns4/relay.example/tcp/443/wss/p2p/BUILT', OTHER = '/ip4/9.9.9.9/tcp/9090/ws/p2p/OTHER';
const node = { getKnownRelays: () => [] };
const load = async () => ({ info: await import('./relay-info'), attesters: await import('../../app/attesters'), ...await import('../node/relays') });

beforeEach(() => { vi.resetModules(); vi.stubGlobal('__BOOTSTRAP_ADDRS__', [BUILT]); });
afterEach(() => vi.unstubAllGlobals());

describe('relays an app names', () => {
  it('replace the built-in ones for reading, never as those who get a face or a recovery share', async () => {
    const { info, attesters } = await load();
    info.useRelays([OTHER]);
    expect(info.bakedBootstrapAddrs()).toEqual([OTHER]);
    expect(attesters.attesterCandidates(node).map(r => r.addr)).toEqual([BUILT]);
  });

  it('are one list for the whole page, and only addresses a client can use', async () => {
    const { info } = await load();
    expect(() => info.useRelays([])).toThrow();
    expect(() => info.useRelays(['/dns4/x.example/tcp/443/wss'])).toThrow('peer ID');
    expect(() => info.useRelays(['/ip4/9.9.9.9/tcp/9091/p2p/OTHER'])).toThrow('WebSocket');
    info.useRelays([OTHER]);
    expect(() => info.useRelays([OTHER])).not.toThrow();
    expect(() => info.useRelays([BUILT])).toThrow('other relays');
    expect(info.bakedBootstrapAddrs()).toEqual([OTHER]);
  });
});

describe("an app's own web server", () => {
  const bases = async () => {
    const { attesters, RelayBases, info } = await load();
    const b = new RelayBases({ knownRelayAddrs: () => [], bootstrapAddrs: () => [BUILT], httpBase: () => 'https://relay.example' }, { recordRelaySeen: () => {}, markRelayFailed: async () => {} });
    return { read: b.bases(), first: b.bakedFirst(), shares: attesters.attesterHttpBases(node), info };
  };

  it('is asked nothing and given nothing, a recovery share least of all', async () => {
    vi.stubGlobal('__SERVED_BY_A_RELAY__', false);
    vi.stubGlobal('window', { location: { hostname: 'app.example', port: '', protocol: 'https:' } });
    const asked = vi.fn();
    vi.stubGlobal('fetch', asked);
    const { read, first, shares, info } = await bases();
    for (const list of [read, first, shares]) expect(list).toEqual(['https://relay.example']);
    expect(await info.fetchRelayInfo()).toBe(null);
    expect(asked).not.toHaveBeenCalled();
  });

  it('is a relay for the app itself, which relays serve', async () => {
    const { read, first, shares } = await bases();
    for (const list of [read, first, shares]) expect(list).toEqual(['', 'https://relay.example']);
  });
});
