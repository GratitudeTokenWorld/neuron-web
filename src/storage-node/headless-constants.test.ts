import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { installServerConstants, PRODUCTION_RELAYS } from './headless-constants';
import { relayListError } from '../network/p2p/relay-info';
import { bakedBootstrapAddrs } from '../network/p2p/relay-info';

const g = globalThis as Record<string, unknown>;
const SWITCHES = ['__BOOTSTRAP_ADDRS__', '__REQUIRED_ATTESTERS__', '__DEV_ATTESTERS__', '__RECALL_AFTER_MS__', '__STORAGE_TIMING__', '__TEST_FACE__'];
const LOCAL = '/ip4/127.0.0.1/tcp/19190/ws/p2p/12D3KooWLocal';

afterEach(() => { for (const k of SWITCHES) delete g[k]; });

describe('installServerConstants', () => {
  it('the production relays are the only default, and equal what vite.config.ts bakes', () => {
    installServerConstants();
    expect(bakedBootstrapAddrs()).toEqual([...PRODUCTION_RELAYS]);
    const vite = readFileSync('vite.config.ts', 'utf8');
    const baked = [...vite.slice(0, vite.indexOf('process.env.BOOTSTRAP_ADDRS')).matchAll(/'(\/dns4\/[^']+)'/g)].map(m => m[1]);
    expect(baked).toEqual([...PRODUCTION_RELAYS]);
  });

  it('given relays become the baked list', () => {
    installServerConstants([LOCAL]);
    expect(bakedBootstrapAddrs()).toEqual([LOCAL]);
  });

  it.each([
    [[], 'no relays given'],
    [['/ip4/127.0.0.1/tcp/19190/ws'], 'names no /p2p/ peer ID'],
    [['/ip4/127.0.0.1/tcp/19191/p2p/12D3KooWLocal'], 'is not a WebSocket relay address'],
    [['/dns4/relay.example/tcp/443/tls/http/p2p/12D3KooWLocal'], 'is not a WebSocket relay address'],
    [[LOCAL, LOCAL], 'a relay is listed twice'],
  ])('refuses the relay list %j, changing nothing', (relays, why) => {
    expect(() => installServerConstants(relays)).toThrow(why);
    expect(g.__BOOTSTRAP_ADDRS__).toBeUndefined();
  });

  it.each([
    ['__REQUIRED_ATTESTERS__', 1], ['__DEV_ATTESTERS__', ['02ab']], ['__RECALL_AFTER_MS__', 60_000],
    ['__STORAGE_TIMING__', 'fast'], ['__TEST_FACE__', true],
  ])('refuses to start when %s was set to a development value', (name, value) => {
    g[name] = value;
    expect(() => installServerConstants([LOCAL])).toThrow(`${name} is set to a development value`);
    expect(g.__BOOTSTRAP_ADDRS__).toBeUndefined();
  });

  it.each([
    ['__REQUIRED_ATTESTERS__', 1, 'attester quorum'], ['__DEV_ATTESTERS__', ['02ab'], 'development attester'],
    ['__RECALL_AFTER_MS__', 60_000, 'recall horizon'], ['__STORAGE_TIMING__', 'fast', 'storage clock'], ['__TEST_FACE__', true, 'synthetic face'],
  ])('a module that read %s at load stops the start, even once the global is gone', async (name, value, what) => {
    vi.resetModules();
    g[name] = value;
    const fresh = await import('./headless-constants');
    delete g[name];
    expect(() => fresh.installServerConstants([LOCAL])).toThrow(`development value in force (${what})`);
  });

  it('a switch set to its production value is accepted', () => {
    Object.assign(g, { __REQUIRED_ATTESTERS__: 2, __DEV_ATTESTERS__: [], __STORAGE_TIMING__: 'normal', __TEST_FACE__: false });
    expect(() => installServerConstants([LOCAL])).not.toThrow();
  });
});

describe('relayListError', () => {
  it('accepts the production relays and a local WebSocket relay', () => {
    expect(relayListError(PRODUCTION_RELAYS)).toBeUndefined();
    expect(relayListError([LOCAL])).toBeUndefined();
  });
});
