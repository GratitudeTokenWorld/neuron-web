import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fake = vi.hoisted(() => ({
  known: [] as Array<Record<string, unknown>>,
  baked: [] as string[],
  logs: [] as Array<[string, string]>,
}));
vi.mock('./state', () => ({
  node: { ledger: { network: 'testnet' }, getKnownRelays: () => fake.known },
}));
vi.mock('./log', () => ({ addLog: (m: string, l: string) => { fake.logs.push([m, l]); } }));
// The real module pulls in libp2p; only these two pure helpers are used here.
vi.mock('../network/libp2p-network', () => ({
  bakedBootstrapAddrs: () => fake.baked,
  peerIdFromMultiaddr: (a: string) => a.match(/\/p2p\/([A-Za-z0-9]+)/)?.[1] ?? '',
}));

import {
  attesterCandidates, attesterHttpBases, classifyAttesterRejection, collectAttestation,
  getRelayChallenges, pickRandomRelays,
} from './attestation.js';

type Reply = { status: number; body: unknown } | Error;
/** A fetch stub answering by URL, recording every request. */
function stubFetch(route: (url: string, body: Record<string, unknown>) => Reply) {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : {};
    requests.push({ url, body });
    const r = route(url, body);
    if (r instanceof Error) throw r;
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  });
  return requests;
}

const relay = (peerId: string, over: Record<string, unknown> = {}) => ({
  addr: `/ip4/10.0.0.${peerId.length}/tcp/9090/ws/p2p/${peerId}`, peerId, lastSeen: 0, failCount: 0,
  announcerPub: '', signingPub: `sp-${peerId}`, ...over,
});
const challenge = (peerId: string, base: string) =>
  ({ challengeId: `ch-${peerId}`, type: 'blink', signingPub: `sp-${peerId}`, faceVerifyBase: base, peerId });
const att = (attesterPub: string) => ({ attesterPub, sig: 'x' });

beforeEach(() => { fake.known = []; fake.baked = []; fake.logs = []; });
afterEach(() => { vi.unstubAllGlobals(); });

describe('classifyAttesterRejection', () => {
  it('a 429 naming the face limit is the per-face cap', () => {
    expect(classifyAttesterRejection(429, 'Face limit reached (3)')).toEqual({ faceLimitError: 'Face limit reached (3)' });
  });
  it('a 429 for anything else is a generic refusal (rate limiting is not the face cap)', () => {
    expect(classifyAttesterRejection(429, 'too many requests')).toEqual({});
  });
  it('409, or a refusal that names a taken username, is the username', () => {
    expect(classifyAttesterRejection(409, 'conflict')).toEqual({ usernameTakenError: 'conflict' });
    expect(classifyAttesterRejection(400, 'Username taken')).toEqual({ usernameTakenError: 'Username taken' });
  });
  it('a non-string error body is stringified, not thrown on', () => {
    expect(classifyAttesterRejection(500, { a: 1 })).toEqual({});
    expect(classifyAttesterRejection(409, undefined)).toEqual({ usernameTakenError: 'undefined' });
  });
});

describe('collectAttestation — quorum counting', () => {
  it('counts DISTINCT attesters: a second attestation from the same key does not add to the quorum', async () => {
    stubFetch(url => url.startsWith('http://a') ? { status: 200, body: { nullifier: 'N1', attestation: att('K1') } }
      : { status: 200, body: { nullifier: 'N1', attestation: att('K1') } });
    const r = await collectAttestation([challenge('a1', 'http://a'), challenge('b1', 'http://b')], [0.1], 'fh', 'acc', 'bob', () => {});
    expect(r.attestations).toHaveLength(1);
  });

  it("forwards attester #1's nullifier as the ANCHOR to every later attester, and keeps it", async () => {
    const reqs = stubFetch(url => url.startsWith('http://a') ? { status: 200, body: { nullifier: 'ANCHOR', attestation: att('K1') } }
      : { status: 200, body: { nullifier: 'OTHER', attestation: att('K2') } });
    const r = await collectAttestation([challenge('a1', 'http://a'), challenge('b1', 'http://b')], [0.1], 'fh', 'acc', 'bob', () => {});
    expect(reqs[0]!.body.nullifier).toBeUndefined();
    expect(reqs[1]!.body.nullifier).toBe('ANCHOR');
    expect(r.nullifier).toBe('ANCHOR');
    expect(r.attestations.map(a => a.attesterPub)).toEqual(['K1', 'K2']);
  });

  it('a reply without an attestation is not counted', async () => {
    stubFetch(() => ({ status: 200, body: { nullifier: 'N' } }));
    const r = await collectAttestation([challenge('a1', 'http://a')], [], 'fh', 'acc', 'bob', () => {});
    expect(r.attestations).toHaveLength(0);
  });

  it('asks exactly the challenged relays, at their verify endpoints, with the challenge ids', async () => {
    const reqs = stubFetch(() => ({ status: 200, body: { attestation: att('K') } }));
    await collectAttestation([challenge('a1', 'http://a'), challenge('o', '')], [], 'fh', 'acc', 'bob', () => {});
    expect(reqs.map(q => q.url)).toEqual(['http://a/face-verify/verify', '/face-verify/verify']);
    expect(reqs.map(q => q.body.challengeId)).toEqual(['ch-a1', 'ch-o']);
  });
});

describe('collectAttestation — failure messages', () => {
  it('surfaces the face-limit and username refusals separately, and keeps going', async () => {
    stubFetch(url => url.startsWith('http://a') ? { status: 429, body: { error: 'face limit reached' } }
      : url.startsWith('http://b') ? { status: 409, body: { error: 'username taken' } }
      : { status: 200, body: { nullifier: 'N', attestation: att('K3') } });
    const r = await collectAttestation(
      [challenge('a1', 'http://a'), challenge('b1', 'http://b'), challenge('c1', 'http://c')], [], 'fh', 'acc', 'bob', () => {});
    expect(r.faceLimitError).toBe('face limit reached');
    expect(r.usernameTakenError).toBe('username taken');
    expect(r.attestations).toHaveLength(1);
  });

  it('an unreachable attester is reported through onStatus and does not abort the round', async () => {
    stubFetch(url => url.startsWith('http://a') ? new Error('net down') : { status: 200, body: { attestation: att('K2') } });
    const status: string[] = [];
    const r = await collectAttestation([challenge('a1', 'http://a'), challenge('b1', 'http://b')], [], 'fh', 'acc', 'bob', m => status.push(m));
    expect(status[0]).toBe('Attester a1: net down');
    expect(status[1]).toBe('Attester b1 attested ✓ (1/2)');
    expect(r.attestations).toHaveLength(1);
  });

  it("passes the relay's error text to onStatus VERBATIM — so the sink must escape it (account-create does)", async () => {
    stubFetch(() => ({ status: 400, body: { error: '<img src=x onerror=alert(1)>' } }));
    const status: string[] = [];
    await collectAttestation([challenge('a1', 'http://a')], [], 'fh', 'acc', 'bob', m => status.push(m));
    expect(status[0]).toContain('<img');
  });
});

describe('getRelayChallenges', () => {
  it('asks each relay once at its HTTP base and drops the ones that refuse', async () => {
    const reqs = stubFetch(url => url.includes('10.0.0.2') ? { status: 503, body: { error: 'busy' } }
      : { status: 200, body: { challengeId: 'c', type: 'look-left' } });
    const out = await getRelayChallenges([relay('r1x'), relay('r2')]);
    expect(reqs.map(q => q.url)).toEqual(['http://10.0.0.3:9092/face-verify/challenge', 'http://10.0.0.2:9092/face-verify/challenge']);
    expect(out.map(c => c.peerId)).toEqual(['r1x']);
    expect(out[0]!.signingPub).toBe('sp-r1x');
    expect(fake.logs.some(([m]) => m.includes('Relay challenge rejected (503): busy'))).toBe(true);
  });

  it('with no candidates, falls back to the same-origin relay via /relay-info', async () => {
    const reqs = stubFetch(url => url === '/relay-info' ? { status: 200, body: { signingPub: 'origin-key' } }
      : { status: 200, body: { challengeId: 'c', type: 'blink' } });
    const out = await getRelayChallenges([]);
    expect(reqs.map(q => q.url)).toEqual(['/relay-info', '/face-verify/challenge']);
    expect(out).toEqual([{ challengeId: 'c', type: 'blink', signingPub: 'origin-key', faceVerifyBase: '', peerId: 'primary' }]);
  });

  it('with no candidates and no origin key, asks nobody', async () => {
    const reqs = stubFetch(() => ({ status: 200, body: {} }));
    expect(await getRelayChallenges([])).toEqual([]);
    expect(reqs.map(q => q.url)).toEqual(['/relay-info']);
  });
});

describe('which relays are asked', () => {
  it('pickRandomRelays: only relays with a signing key, at most n', () => {
    const rs = [relay('a', { signingPub: undefined }), relay('b'), relay('c'), relay('d')];
    const picked = pickRandomRelays(rs, 2, () => 0.9);
    expect(picked).toHaveLength(2);
    expect(picked.every(r => r.signingPub)).toBe(true);
  });

  it('a gossip-learned relay is never an attester candidate; baked relays are rebuilt from the baked address', () => {
    fake.baked = ['/ip4/1.1.1.1/tcp/9090/ws/p2p/BAKED'];
    // A gossiped record claiming the baked peerId on an attacker's address, plus a stranger.
    fake.known = [relay('BAKED', { addr: '/ip4/6.6.6.6/tcp/9090/ws/p2p/BAKED', faceVerifyUrl: 'https://evil' }), relay('STRANGER')];
    const c = attesterCandidates();
    expect(c.map(r => r.addr)).toEqual(['/ip4/1.1.1.1/tcp/9090/ws/p2p/BAKED']);
    expect(attesterHttpBases()).toEqual(['', 'http://1.1.1.1:9092']);
  });
});
