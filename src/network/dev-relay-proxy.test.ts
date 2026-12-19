import { describe, it, expect } from 'vitest';
import { deriveDevRelayProxies, devRelayBases } from './dev-relay-proxy.js';

/**
 * The dev attester proxy is a workaround that MUST NOT SHIP — in any build,
 * testnet included. It routes attestation through the page's own origin, and an
 * attester is supposed to be an independent party; shipping it would quietly
 * reduce k-of-N to 1.
 *
 * `vite.config.ts` only derives it when `command === 'serve'`. These tests pin
 * the derivation and, more importantly, the contract that an empty input
 * produces an empty everything — so the build path stays inert.
 */

const RELAY_A = '/ip4/185.104.183.95/tcp/9090/ws/p2p/12D3KooWNpWJcz8dcT2kjkXhVXPKvT4brN1bmmKn7LJqXhW5SysU';
const RELAY_B = '/ip4/185.104.183.196/tcp/9090/ws/p2p/12D3KooWGCGJL25LkEb2dZ9B9Vgca6ZU24VKg8a3MEY2s5DpRWTP';

describe('deriveDevRelayProxies', () => {
  it('routes each raw-IP relay to its own same-origin path', () => {
    const proxies = deriveDevRelayProxies([RELAY_A, RELAY_B]);
    expect(proxies).toEqual([
      { peerId: '12D3KooWNpWJcz8dcT2kjkXhVXPKvT4brN1bmmKn7LJqXhW5SysU', path: '/dev-relay/0', target: 'http://185.104.183.95:9092' },
      { peerId: '12D3KooWGCGJL25LkEb2dZ9B9Vgca6ZU24VKg8a3MEY2s5DpRWTP', path: '/dev-relay/1', target: 'http://185.104.183.196:9092' },
    ]);
  });

  it('derives the HTTP API as the ws port + 2, like relayHttpBase', () => {
    const [p] = deriveDevRelayProxies(['/ip4/10.0.0.9/tcp/4001/ws/p2p/12D3KooWTest']);
    expect(p!.target).toBe('http://10.0.0.9:4003');
  });

  it('leaves DNS relays alone — they can be served over TLS and need no workaround', () => {
    const dns = '/dns4/relay1.example.com/tcp/443/wss/p2p/12D3KooWDns';
    expect(deriveDevRelayProxies([dns])).toEqual([]);
    // ...and a mixed list only proxies the raw-IP one, still numbered from 0.
    const mixed = deriveDevRelayProxies([dns, RELAY_A]);
    expect(mixed).toHaveLength(1);
    expect(mixed[0]!.path).toBe('/dev-relay/0');
  });

  it('ignores an addr with no peer id — the client matches on peerId', () => {
    expect(deriveDevRelayProxies(['/ip4/1.2.3.4/tcp/9090/ws'])).toEqual([]);
  });

  it('produces nothing from nothing — the build path', () => {
    // This is the contract that keeps the workaround out of shipped bundles:
    // vite.config derives [] unless `command === 'serve'`, and [] must bake as
    // an empty map so the client-side lookup is inert.
    expect(deriveDevRelayProxies([])).toEqual([]);
    expect(devRelayBases([])).toEqual({});
    expect(Object.keys(devRelayBases(deriveDevRelayProxies([])))).toHaveLength(0);
  });
});

describe('devRelayBases', () => {
  it('keys by peerId so a relay is matched however it was learned', () => {
    // Baked bootstrap and gossiped relay records carry the same peerId but can
    // carry different addr strings, so peerId is the only stable join key.
    expect(devRelayBases(deriveDevRelayProxies([RELAY_A]))).toEqual({
      '12D3KooWNpWJcz8dcT2kjkXhVXPKvT4brN1bmmKn7LJqXhW5SysU': '/dev-relay/0',
    });
  });
});
