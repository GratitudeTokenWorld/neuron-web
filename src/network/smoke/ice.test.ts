import { describe, it, expect } from 'vitest';
import { IceServerCache, iceCacheUntil, stunServersFromBootstrap, ICE_CACHE_DEFAULT_MS, ICE_RETRY_NO_TURN_MS } from './ice';

const OUR_STUN = stunServersFromBootstrap(['/ip4/10.0.0.1/tcp/9090/ws/p2p/X', '/dns4/relay.example.org/tcp/443/wss/p2p/Y']);
const TURN = { urls: ['turn:10.0.0.1:3478'], username: 'u', credential: 'c' };

function turnFetch(reply: Record<string, unknown> | null, calls: string[] = []) {
  return async (url: string): Promise<Response> => {
    calls.push(url);
    if (!reply) throw new Error('unreachable');
    return new Response(JSON.stringify(reply), { status: 200 });
  };
}

function hosts(servers: RTCIceServer[]): string[] {
  return servers.flatMap(s => (Array.isArray(s.urls) ? s.urls : [s.urls]))
    .map(u => u.replace(/^(stun|turns?):/, '').replace(/:\d+(\?.*)?$/, ''));
}

describe('ICE server list', () => {
  it('contains only hosts from the baked relays and the relays that minted TURN — never a third party', async () => {
    const cache = new IceServerCache(OUR_STUN, turnFetch({ ...TURN, ttl: 3600 }));
    cache.setBases(['http://10.0.0.1:9092']);
    const servers = await cache.servers();
    for (const h of hosts(servers)) expect(['10.0.0.1', 'relay.example.org']).toContain(h);
    expect(JSON.stringify(servers)).not.toMatch(/google|cloudflare|twilio|stun\.l\./i);
  });

  it('is our STUN first, then each TURN credential (the order the store has always used)', async () => {
    const cache = new IceServerCache(OUR_STUN, turnFetch({ ...TURN, ttl: 3600 }));
    cache.setBases(['http://10.0.0.1:9092']);
    const servers = await cache.servers();
    expect(servers).toEqual([...OUR_STUN, TURN]);
  });

  it('falls back to STUN only when no relay serves TURN, or the reply is incomplete', async () => {
    const down = new IceServerCache(OUR_STUN, turnFetch(null));
    down.setBases(['http://10.0.0.1:9092']);
    expect(await down.servers()).toEqual(OUR_STUN);

    const partial = new IceServerCache(OUR_STUN, turnFetch({ urls: TURN.urls, username: 'u' }));
    partial.setBases(['http://10.0.0.1:9092']);
    expect(await partial.servers()).toEqual(OUR_STUN);
  });
});

describe('TURN credential cache', () => {
  it('expires at 90% of the shortest ttl, capped at the default', () => {
    expect(iceCacheUntil(1_000, [])).toBe(1_000 + ICE_CACHE_DEFAULT_MS);
    expect(iceCacheUntil(1_000, [100])).toBe(1_000 + 90_000);
    expect(iceCacheUntil(1_000, [300, 100])).toBe(1_000 + 90_000);
    expect(iceCacheUntil(1_000, [86_400])).toBe(1_000 + ICE_CACHE_DEFAULT_MS);
    expect(iceCacheUntil(1_000, [0])).toBe(1_000 + ICE_CACHE_DEFAULT_MS);
  });

  it('re-mints exactly at 90% of the ttl, and not before', async () => {
    let now = 0;
    const calls: string[] = [];
    const cache = new IceServerCache(OUR_STUN, turnFetch({ ...TURN, ttl: 100 }, calls), () => now);
    cache.setBases(['http://10.0.0.1:9092']);
    await cache.servers();
    expect(calls.length).toBe(1);
    now = 89_999;
    await cache.servers();
    expect(calls.length).toBe(1);
    now = 90_000;
    await cache.servers();
    expect(calls.length).toBe(2);
  });

  it('changing the relay set drops the cache and ignores empty bases', async () => {
    const calls: string[] = [];
    const cache = new IceServerCache(OUR_STUN, turnFetch({ ...TURN, ttl: 3600 }, calls), () => 0);
    cache.setBases(['http://a']);
    await cache.servers();
    cache.setBases(['http://b', '']);
    await cache.servers();
    expect(calls).toEqual(['http://a/turn-credentials', 'http://b/turn-credentials']);
  });
});

describe('a TURN outage is not pinned', () => {
  it('re-asks after ICE_RETRY_NO_TURN_MS when no relay minted credentials, then caches normally', async () => {
    let t = 1_000_000;
    let up = false;
    const calls: string[] = [];
    const fetchFn = async (url: string): Promise<Response> => {
      calls.push(url);
      if (!up) throw new Error('relay down');
      return new Response(JSON.stringify({ ...TURN, ttl: 3600 }), { status: 200 });
    };
    const cache = new IceServerCache(OUR_STUN, fetchFn, () => t);
    cache.setBases(['http://10.0.0.1:9092']);
    expect((await cache.servers()).length).toBe(OUR_STUN.length);   // STUN only
    up = true;
    t += ICE_RETRY_NO_TURN_MS - 1;
    await cache.servers();
    expect(calls).toHaveLength(1);                                    // still inside the short retry
    t += 2;
    expect((await cache.servers()).length).toBe(OUR_STUN.length + 1); // TURN back
    expect(calls).toHaveLength(2);
    t += ICE_RETRY_NO_TURN_MS * 10;
    await cache.servers();
    expect(calls).toHaveLength(2);                                    // minted: the long cache holds
  });
});
