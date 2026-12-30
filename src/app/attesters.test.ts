import { describe, it, expect, vi, beforeEach } from 'vitest';

const fake = vi.hoisted(() => ({
  known: [] as Array<Record<string, unknown>>,
  baked: [] as string[],
}));
vi.mock('../network/p2p/relay-info', async (real) => ({ ...await real<object>(), builtInRelays: () => fake.baked }));

import { attesterCandidates, attesterHttpBases } from './attesters.js';

const node = { getKnownRelays: () => fake.known } as unknown as Parameters<typeof attesterCandidates>[0];

const relay = (peerId: string, over: Record<string, unknown> = {}) => ({
  addr: `/ip4/10.0.0.${peerId.length}/tcp/9090/ws/p2p/${peerId}`, peerId, lastSeen: 0, failCount: 0,
  announcerPub: '', signingPub: `sp-${peerId}`, ...over,
});

beforeEach(() => { fake.known = []; fake.baked = []; });

describe('which relays are asked', () => {
  it('a gossip-learned relay is never an attester candidate; baked relays are rebuilt from the baked address', () => {
    fake.baked = ['/ip4/1.1.1.1/tcp/9090/ws/p2p/BAKED'];
    // A gossiped record claiming the baked peerId on an attacker's address, plus a stranger.
    fake.known = [relay('BAKED', { addr: '/ip4/6.6.6.6/tcp/9090/ws/p2p/BAKED', faceVerifyUrl: 'https://evil' }), relay('STRANGER')];
    const c = attesterCandidates(node);
    expect(c.map(r => r.addr)).toEqual(['/ip4/1.1.1.1/tcp/9090/ws/p2p/BAKED']);
    expect(attesterHttpBases(node)).toEqual(['', 'http://1.1.1.1:9092']);
  });
});
