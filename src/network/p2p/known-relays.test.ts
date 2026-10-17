import { describe, it, expect } from 'vitest';
import {
  KnownRelayTable, DialBudget, relayPeerIdFromAddr, reconnectCandidates, isRelayEvictable,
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

describe('KnownRelayTable caps (an outsider must not choose its size)', () => {
  const addr = (i: number) => `/dns4/r${i}.example/tcp/9090/ws/p2p/12D3KooW${i}`;

  it('candidates roll over FIFO at the candidate cap and never displace confirmed relays', () => {
    const t = new KnownRelayTable(() => false, 10, 3);
    t.upsert(A, '', 0); // confirmed
    for (let i = 0; i < 50; i++) t.offerAnnounced(addr(i), '', i + 1);
    expect(t.size).toBe(4);
    expect(t.get(A)).toBeDefined();
    expect([...t.addrs()].sort()).toEqual([A, addr(47), addr(48), addr(49)].sort());
    expect(t.drainEvicted()).toHaveLength(47);
    expect(t.drainEvicted()).toEqual([]);
  });

  it('a full table of confirmed relays refuses candidates outright', () => {
    const t = new KnownRelayTable(() => false, 3, 3);
    for (let i = 0; i < 3; i++) t.upsert(addr(i), '', i);
    expect(t.offerAnnounced(B, '', 10)).toBeNull();
    expect(t.size).toBe(3);
    expect(t.drainEvicted()).toEqual([]);
  });

  it('a confirmed insert evicts a candidate first, then the oldest confirmed — never a pinned one', () => {
    const pinned = addr(0);
    const t = new KnownRelayTable(a => a === pinned, 3, 3);
    t.upsert(pinned, '', 0);       // pinned, oldest of all
    t.upsert(addr(1), '', 5);      // confirmed
    t.offerAnnounced(addr(2), '', 9); // candidate, newest
    t.upsert(addr(3), '', 10);
    expect(t.drainEvicted()).toEqual([addr(2)]);
    t.upsert(addr(4), '', 11);
    expect(t.drainEvicted()).toEqual([addr(1)]);
    expect(t.get(pinned)).toBeDefined();
  });

  it('re-announcing a known address changes nothing (no lastSeen refresh, no streak reset)', () => {
    const t = new KnownRelayTable();
    t.offerAnnounced(A, '', 1);
    t.markFailed(A, 2);
    expect(t.offerAnnounced(A, 'other', 3)).toBeNull();
    expect(t.get(A)).toMatchObject({ lastSeen: 1, failCount: 1, announcerPub: '' });
    expect(t.get(A)!.confirmedAt).toBeUndefined();
  });

  it('markSeen confirms a candidate', () => {
    const t = new KnownRelayTable();
    t.offerAnnounced(A, '', 1);
    expect(t.markSeen(A, 4)?.confirmedAt).toBe(4);
    expect(t.markSeen(A, 5)).toBeNull();
  });

  it('load trims an oversized persisted table, keeping pinned, then confirmed, then newest candidates', () => {
    const rec = (i: number, confirmed: boolean): KnownRelayRecord =>
      ({ addr: addr(i), peerId: `12D3KooW${i}`, lastSeen: i, failCount: 0, announcerPub: '', ...(confirmed ? { confirmedAt: i } : {}) });
    const records = [rec(0, false), ...Array.from({ length: 20 }, (_, i) => rec(i + 1, i % 2 === 0))];
    const t = new KnownRelayTable(a => a === addr(0), 6, 2);
    const drop = t.load(records, 100);
    expect(t.size).toBe(6);
    expect(drop).toHaveLength(15);
    const kept = new Set(t.addrs());
    expect(kept.has(addr(0))).toBe(true); // pinned, though oldest and unconfirmed
    // Confirmed (odd) outrank candidates (even), newest first.
    expect([...kept].sort()).toEqual([0, 19, 17, 15, 13, 11].map(addr).sort());
    // With room left, candidates fill in up to their own cap.
    const t2 = new KnownRelayTable(() => false, 20, 2);
    t2.load(records, 100);
    expect([...t2.addrs()].filter(a => !t2.get(a)!.confirmedAt).sort()).toEqual([20, 18].map(addr).sort());
  });
});

describe('DialBudget', () => {
  it('allows N dials per window, then resets', () => {
    const b = new DialBudget(2, 1000);
    expect(b.take(0)).toBe(true);
    expect(b.take(10)).toBe(true);
    expect(b.take(20)).toBe(false);
    expect(b.take(1000)).toBe(true);
  });
});

describe('reconnectCandidates', () => {
  it('dedupes cached-then-known and caps at five', () => {
    expect(reconnectCandidates(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(reconnectCandidates(['1', '2', '3', '4'], ['5', '6', '7'])).toEqual(['1', '2', '3', '4', '5']);
  });
});
