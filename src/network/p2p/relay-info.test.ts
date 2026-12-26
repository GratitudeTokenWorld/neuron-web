import { describe, it, expect } from 'vitest';
import { bootstrapAddrFor, denyDial, aggregateNetworkStatus, generationAction, chooseBootstrapList, type RelayInfo } from './relay-info';

describe('bootstrapAddrFor', () => {
  it('localhost dials the relay port directly', () => {
    expect(bootstrapAddrFor({ hostname: 'localhost', port: '5173', protocol: 'http:' }, 'PID'))
      .toBe('/dns4/localhost/tcp/9090/ws/p2p/PID');
    expect(bootstrapAddrFor({ hostname: '127.0.0.1', port: '5173', protocol: 'http:' }, 'PID'))
      .toBe('/dns4/localhost/tcp/9090/ws/p2p/PID');
  });

  it('a remote origin goes through the page\'s own port and the relay-ws path', () => {
    expect(bootstrapAddrFor({ hostname: 'app.example', port: '', protocol: 'https:' }, 'PID'))
      .toBe('/dns4/app.example/tcp/443/wss/http-path/relay-ws/p2p/PID');
    expect(bootstrapAddrFor({ hostname: 'app.example', port: '', protocol: 'http:' }, 'PID'))
      .toBe('/dns4/app.example/tcp/80/ws/http-path/relay-ws/p2p/PID');
    expect(bootstrapAddrFor({ hostname: 'app.example', port: '8443', protocol: 'https:' }, 'PID'))
      .toBe('/dns4/app.example/tcp/8443/wss/http-path/relay-ws/p2p/PID');
  });
});

describe('aggregateNetworkStatus', () => {
  it('takes the MAX generation and the UNION of operators across relays', () => {
    expect(aggregateNetworkStatus({ generation: 2, operators: ['a'] }, [
      { generation: 5, operators: ['b'] }, { generation: 3, operators: ['a', 'c'] },
    ])).toEqual({ generation: 5, operators: ['a', 'b', 'c'] });
  });

  it('is -1 when no relay reported a generation', () => {
    expect(aggregateNetworkStatus(undefined, []).generation).toBe(-1);
    expect(aggregateNetworkStatus({}, [{ operators: ['x'] }])).toEqual({ generation: -1, operators: ['x'] });
  });
});

describe('generationAction', () => {
  it('behind the network → reset; above → snap down; equal → nothing', () => {
    expect(generationAction('testnet', 2, 3)).toBe('reset');
    expect(generationAction('testnet', 3, 2)).toBe('snap-down');
    expect(generationAction('testnet', 3, 0)).toBe('snap-down');
    expect(generationAction('testnet', 3, 3)).toBe('none');
  });

  it('silence (-1) never snaps down', () => {
    expect(generationAction('testnet', 3, -1)).toBe('none');
  });

  it('is testnet-only', () => {
    expect(generationAction('mainnet', 2, 3)).toBe('none');
    expect(generationAction('mainnet', 3, 2)).toBe('none');
  });
});

describe('chooseBootstrapList', () => {
  const info: RelayInfo = { peerId: 'P', bootstrapAddr: '/same/p2p/P' };
  const base = { custom: null, baked: [] as string[], cached: [] as string[], relayInfo: null, inBrowser: true };

  it('a custom list overrides everything', () => {
    expect(chooseBootstrapList({ ...base, custom: ['/c'], baked: ['/b'], relayInfo: info })).toEqual(['/c']);
    expect(chooseBootstrapList({ ...base, custom: [], baked: ['/b'] })).toEqual(['/b']);
  });

  it('baked relays follow the same-origin relay, and cached ones are then ignored', () => {
    expect(chooseBootstrapList({ ...base, baked: ['/b'], cached: ['/k'], relayInfo: info })).toEqual(['/same/p2p/P', '/b']);
    expect(chooseBootstrapList({ ...base, baked: ['/b'], cached: ['/k'] })).toEqual(['/b']);
  });

  it('without baked relays, cached community relays are used, de-duplicated against same-origin', () => {
    expect(chooseBootstrapList({ ...base, cached: ['/same/p2p/P', '/k'], relayInfo: info })).toEqual(['/same/p2p/P', '/k']);
    expect(chooseBootstrapList({ ...base, cached: ['/k'] })).toEqual(['/k']);
  });

  it('nothing known: empty in a browser, localhost outside one', () => {
    expect(chooseBootstrapList(base)).toEqual([]);
    expect(chooseBootstrapList({ ...base, inBrowser: false })).toEqual(['/dns4/localhost/tcp/9090/ws']);
  });
});

describe('denyDial — a public page never calls the visitor\'s own device or home network', () => {
  const local = [
    '/ip4/127.0.0.1/tcp/9090/ws/p2p/PID', '/ip4/127.0.0.1/tcp/9090/ws/p2p/PID/p2p-circuit/p2p/PEER', '/ip4/0.0.0.0/tcp/9090/ws',
    '/ip4/10.0.0.4/tcp/9090/ws', '/ip4/192.168.1.7/tcp/9090/ws', '/ip4/172.16.0.1/tcp/1/ws', '/ip4/172.31.0.1/tcp/1/ws',
    '/ip4/169.254.1.1/tcp/1/ws', '/ip6/::1/tcp/9090/ws', '/ip6/::/tcp/9090/ws', '/ip6/fe80::1/tcp/1/ws', '/ip6/fd00::1/tcp/1/ws',
    '/ip6/::ffff:127.0.0.1/tcp/1/ws', '/dns4/localhost/tcp/9090/ws', '/dns/app.localhost/tcp/1/ws',
  ];
  const open = [
    '/dns4/relay.example/tcp/443/wss/http-path/relay-ws/p2p/PID', '/dns4/relay.example/tcp/443/wss/p2p/PID/p2p-circuit/p2p/PEER',
    '/ip4/172.32.0.1/tcp/1/ws', '/ip4/100.20.0.1/tcp/1/ws', '/ip4/11.0.0.1/tcp/1/ws', '/ip6/2001:db8::1/tcp/1/ws',
    '/dns4/localhost.example/tcp/443/wss',
  ];
  it.each(local)('https page refuses %s', a => { expect(denyDial(a, 'https:')).toBe(true); });
  it.each(open)('https page may dial %s', a => { expect(denyDial(a, 'https:')).toBe(false); });
  it.each(local)('the local dev page may dial %s', a => { expect(denyDial(a, 'http:')).toBe(false); });
});
