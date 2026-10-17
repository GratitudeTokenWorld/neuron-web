import { describe, it, expect } from 'vitest';
import { stunServersFromBootstrap } from './smoke-store';

describe('STUN comes from our own relays, never a third party', () => {
  it('derives stun:<host>:3478 per distinct relay host', () => {
    const servers = stunServersFromBootstrap([
      '/ip4/81.181.166.215/tcp/9090/ws/p2p/12D3KooWA',
      '/ip4/81.181.166.215/tcp/9091/p2p/12D3KooWA',
      '/dns4/relay.example.org/tcp/443/wss/p2p/12D3KooWB',
      '/ip6/2001:db8::1/tcp/9090/ws/p2p/12D3KooWC',
    ]);
    expect(servers).toEqual([{ urls: [
      'stun:81.181.166.215:3478',
      'stun:relay.example.org:3478',
      'stun:[2001:db8::1]:3478',
    ] }]);
  });

  it('yields nothing rather than a public fallback when no relay is baked', () => {
    expect(stunServersFromBootstrap([])).toEqual([]);
    expect(stunServersFromBootstrap(['/p2p/12D3KooWA', 'garbage'])).toEqual([]);
  });
});
