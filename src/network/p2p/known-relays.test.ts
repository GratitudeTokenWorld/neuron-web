import { describe, it, expect } from 'vitest';
import {
  KnownRelayTable, relayPeerIdFromAddr, reconnectCandidates, isRelayEvictable,
  RELAY_FAIL_EVICT, RELAY_STALE_MS, type KnownRelayRecord,
} from './known-relays';
import { peerIdFromMultiaddr } from './relay-info';

const A = '/dns4/a.example/tcp/9090/ws/p2p/12D3KooWAaa';
const B = '/dns4/b.example/tcp/9090/ws/p2p/12D3KooWBbb';

describe('relay peer ids', () => {
  it('the table needs a TRAILING /p2p/<id>; peerIdFromMultiaddr takes the first anywhere', () => {
    expect(relayPeerIdFromAddr(A)).toBe('12D3KooWAaa');
    expect(relayPeerIdFromAddr('/dns4/a/tcp/1/ws')).toBe('');
    const circuit = '/dns4/r/tcp/1/ws/p2p/RELAY/p2p-circuit';
    expect(relayPeerIdFromAddr(circuit)).toBe('');
    expect(peerIdFromMultiaddr(circuit)).toBe('RELAY');
  });
});

describe('KnownRelayTable', () => {
  it('refuses an addr without a peer id', () => {
    const t = new KnownRelayTable();
    expect(t.upsert('/dns4/a/tcp/1/ws', 'x', 0)).toBeNull();
    expect(t.list()).toEqual([]);
  });

  it('upsert keeps the first announcer and known keys, and resets the failure streak', () => {
    const t = new KnownRelayTable();
    t.upsert(A, 'first', 1, 'sigpub', 'https://a.example');
    t.markFailed(A, 2);
    const r = t.upsert(A, 'second', 3)!;
    expect(r.announcerPub).toBe('first');
    expect(r.signingPub).toBe('sigpub');
    expect(r.faceVerifyUrl).toBe('https://a.example');
    expect(r.failCount).toBe(0);
    expect(r.lastSeen).toBe(3);
  });

  it('an empty first announcer is replaced by the next non-empty one', () => {
    const t = new KnownRelayTable();
    t.upsert(A, '', 1);
    expect(t.upsert(A, 'later', 2)!.announcerPub).toBe('later');
  });

  it('evicts after RELAY_FAIL_EVICT consecutive failures', () => {
    const t = new KnownRelayTable();
    t.upsert(A, '', 0);
    for (let i = 1; i < RELAY_FAIL_EVICT; i++) expect(t.markFailed(A, 0)!.evicted).toBe(false);
    expect(t.markFailed(A, 0)!.evicted).toBe(true);
    expect(t.get(A)).toBeUndefined();
    expect(t.markFailed(A, 0)).toBeNull();
  });

  it('a success between failures resets the streak (consecutive, not cumulative)', () => {
    const t = new KnownRelayTable();
    t.upsert(A, '', 0);
    t.markFailed(A, 0); t.markFailed(A, 0);
    expect(t.markSeen(A, 5)?.failCount).toBe(0);
    t.markFailed(A, 5); t.markFailed(A, 5);
    expect(t.get(A)).toBeDefined();
    expect(t.markSeen(B, 5)).toBeNull();
    t.markSeen(A, 5);
    expect(t.markSeen(A, 6)).toBeNull(); // nothing to clear
  });

  it('one failure on a stale relay evicts it', () => {
    const t = new KnownRelayTable();
    t.upsert(A, '', 0);
    expect(t.markFailed(A, RELAY_STALE_MS + 1)!.evicted).toBe(true);
  });

  it('load drops failed and stale records and keeps the rest', () => {
    const rec = (addr: string, failCount: number, lastSeen: number): KnownRelayRecord =>
      ({ addr, peerId: relayPeerIdFromAddr(addr), lastSeen, failCount, announcerPub: '' });
    const now = RELAY_STALE_MS + 100;
    const t = new KnownRelayTable();
    const drop = t.load([rec(A, 0, 100), rec(B, RELAY_FAIL_EVICT, now), rec('/x/p2p/C', 0, 99)], now);
    expect(drop).toEqual([B, '/x/p2p/C']);
    expect([...t.addrs()]).toEqual([A]);
    expect(isRelayEvictable({ failCount: 0, lastSeen: 100 }, now)).toBe(false);
  });
});

describe('reconnectCandidates', () => {
  it('dedupes cached-then-known and caps at five', () => {
    expect(reconnectCandidates(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(reconnectCandidates(['1', '2', '3', '4'], ['5', '6', '7'])).toEqual(['1', '2', '3', '4', '5']);
  });
});
