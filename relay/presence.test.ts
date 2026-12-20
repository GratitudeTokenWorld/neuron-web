import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { Readable } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import { generateKeyPair, sign, type KeyPair } from '../src/engine/core/keys.js';
import { presencePayload, PRESENCE_MAX_SKEW_MS, type PresenceBeacon } from '../src/engine/content/presence.js';
import {
  acceptPresence, lookupPresence, sweepPresence, clearPresence, presenceStore, handlePresenceGet, handlePresencePost,
  MAX_PRESENCE, MAX_PRESENCE_QUERY, PRESENCE_TTL_MS, DISCOVERY_LISTED_MS, isListedForDiscovery, onDiscoveryListingChange,
} from './presence.js';
import { accountStore } from './accounts.js';
import { ipPresenceGetLog, ipPresencePostLog, PRESENCE_GET_IP_MAX, PRESENCE_POST_IP_MAX } from './rate-limit.js';

const NOW = 1_800_000_000_000;
const alice = generateKeyPair();
const mallory = generateKeyPair();
const known = (...kps: KeyPair[]) => (_n: string, pub: string) => kps.some(k => k.pub === pub);

function beacon(kp: KeyPair, ts: number, extra: Partial<PresenceBeacon> = {}, signer = kp) {
  const b: PresenceBeacon = { pub: kp.pub, smokeAddr: `addr-${ts}`, countryCode: 'Europe/Bucharest', capacityGB: 10, storedBytes: 5, ts, ...extra };
  return { beacon: b, signature: sign(presencePayload(b), signer.priv) };
}

const told: string[] = [];
onDiscoveryListingChange((network, pub) => told.push(`${network}:${pub === alice.pub ? 'alice' : pub}`));

beforeEach(() => { clearPresence(); told.length = 0; accountStore.clear(); ipPresenceGetLog.clear(); ipPresencePostLog.clear(); });

describe('relay presence — a beacon is held only as its signer wrote it (D8)', () => {
  it('stores a signed beacon of a known account and serves it unchanged', () => {
    const env = beacon(alice, NOW);
    expect(acceptPresence(env, 'testnet', NOW, known(alice))).toBe('stored');
    expect(lookupPresence('testnet', [alice.pub], NOW)).toEqual([env]);
    expect(lookupPresence('mainnet', [alice.pub], NOW)).toEqual([]);   // per network
  });

  it('refuses a forged, tampered or unknown-account beacon', () => {
    expect(acceptPresence(beacon(alice, NOW, {}, mallory), 'testnet', NOW, known(alice))).toBe('bad-signature');
    const env = beacon(alice, NOW);
    expect(acceptPresence({ ...env, beacon: { ...env.beacon, smokeAddr: 'attacker' } }, 'testnet', NOW, known(alice))).toBe('bad-signature');
    // A keypair is free; a directory entry costs an attested open.
    expect(acceptPresence(beacon(mallory, NOW), 'testnet', NOW, known(alice))).toBe('unknown-account');
    expect(presenceStore.size).toBe(0);
  });

  it('refuses malformed input before verifying anything', () => {
    for (const bad of [null, {}, { beacon: {} }, { beacon: { pub: alice.pub, ts: 'x' }, signature: 's' },
      { beacon: { pub: alice.pub, ts: NOW, storedBytes: -1 }, signature: 's' },
      { beacon: { pub: alice.pub, ts: NOW, countryCode: 'x'.repeat(65) }, signature: 's' },
      { beacon: { pub: 'p'.repeat(129), ts: NOW }, signature: 's' }]) {
      expect(acceptPresence(bad, 'testnet', NOW, known(alice))).toBe('malformed');
    }
  });

  it('never stores fields the signature does not cover', () => {
    const env = beacon(alice, NOW);
    acceptPresence({ ...env, beacon: { ...env.beacon, extra: 'x'.repeat(1000) }, more: 1 }, 'testnet', NOW, known(alice));
    expect(JSON.stringify(lookupPresence('testnet', [alice.pub], NOW))).not.toContain('extra');
  });

  it('bounds time: future-dated past the skew and older than a lease are refused; newest per signer wins', () => {
    expect(acceptPresence(beacon(alice, NOW + PRESENCE_MAX_SKEW_MS + 1), 'testnet', NOW, known(alice))).toBe('future');
    expect(acceptPresence(beacon(alice, NOW - PRESENCE_TTL_MS - 1), 'testnet', NOW, known(alice))).toBe('expired');
    expect(acceptPresence(beacon(alice, NOW), 'testnet', NOW, known(alice))).toBe('stored');
    expect(acceptPresence(beacon(alice, NOW - 1), 'testnet', NOW, known(alice))).toBe('stale');   // a replay cannot move it back
    expect(lookupPresence('testnet', [alice.pub], NOW)[0].beacon.ts).toBe(NOW);
  });

  it('every entry has a remover: the sweep drops beacons past one lease, and the store is capped', () => {
    acceptPresence(beacon(alice, NOW), 'testnet', NOW, known(alice));
    expect(sweepPresence(NOW + PRESENCE_TTL_MS)).toBe(0);
    expect(sweepPresence(NOW + PRESENCE_TTL_MS + 1)).toBe(1);
    expect(presenceStore.size).toBe(0);
    expect(MAX_PRESENCE).toBeGreaterThan(0);
  });

  it('a lookup is bounded by MAX_PRESENCE_QUERY whatever it names', () => {
    const kps = Array.from({ length: MAX_PRESENCE_QUERY + 5 }, () => generateKeyPair());
    for (const kp of kps) acceptPresence(beacon(kp, NOW), 'testnet', NOW, () => true);
    expect(lookupPresence('testnet', kps.map(k => k.pub), NOW)).toHaveLength(MAX_PRESENCE_QUERY);
  });
});

describe('POST/GET /presence — what a client sees', () => {
  function req(body: unknown, url: string, ip = '203.0.113.9') {
    const r = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as unknown as IncomingMessage;
    Object.assign(r, { socket: { remoteAddress: ip }, headers: { 'x-network': 'testnet' }, url, method: body === undefined ? 'GET' : 'POST' });
    return r;
  }
  function res() {
    const out = {
      status: 0, body: '', headersSent: false,
      writeHead(code: number) { out.status = code; out.headersSent = true; return out; },
      end(b?: string) { out.body = b ?? ''; return out; },
    };
    return out;
  }
  const post = async (body: unknown, ip?: string) => {
    const r = res(); await handlePresencePost(req(body, '/presence', ip), r as unknown as ServerResponse); return r;
  };
  const get = (url: string, ip?: string) => {
    const r = res(); handlePresenceGet(req(undefined, url, ip), r as unknown as ServerResponse); return r;
  };

  it('a new user asks for a provider\'s beacon and gets the signed original', async () => {
    accountStore.set(`testnet:${alice.pub}`, { pub: alice.pub, username: 'alice', network: 'testnet' });
    const env = beacon(alice, Date.now());
    expect((await post(env)).status).toBe(200);
    const got = get(`/presence?network=testnet&pub=${alice.pub}&pub=${mallory.pub}`);
    expect(got.status).toBe(200);
    expect(JSON.parse(got.body)).toEqual({ beacons: [env] });
  });

  it('status codes: forged → 403, unknown account → 404, malformed → 400', async () => {
    accountStore.set(`testnet:${alice.pub}`, { pub: alice.pub, username: 'alice', network: 'testnet' });
    expect((await post(beacon(alice, Date.now(), {}, mallory))).status).toBe(403);
    expect((await post(beacon(mallory, Date.now()))).status).toBe(404);
    expect((await post({ nope: 1 })).status).toBe(400);
  });

  it('a GET must name 1–MAX_PRESENCE_QUERY accounts', () => {
    expect(get('/presence?network=testnet').status).toBe(400);
    const many = Array.from({ length: MAX_PRESENCE_QUERY + 1 }, (_, i) => `pub=p${i}`).join('&');
    expect(get(`/presence?network=testnet&${many}`).status).toBe(400);
  });

  it('is rate-limited per IP per minute, both ways; loopback is exempt', async () => {
    for (let i = 0; i < PRESENCE_GET_IP_MAX; i++) expect(get('/presence?pub=x', '198.51.100.1').status).toBe(200);
    expect(get('/presence?pub=x', '198.51.100.1').status).toBe(429);
    expect(get('/presence?pub=x', '198.51.100.2').status).toBe(200);
    for (let i = 0; i < PRESENCE_POST_IP_MAX; i++) await post({}, '198.51.100.3');
    expect((await post({}, '198.51.100.3')).status).toBe(429);
    for (let i = 0; i < PRESENCE_GET_IP_MAX + 5; i++) expect(get('/presence?pub=x', '127.0.0.1').status).toBe(200);
  });
});

describe('relay presence — the discovery listing it drives', () => {
  it('lists on a fresh beacon, tells the index only when the listing changes, unlists at the window', () => {
    expect(acceptPresence(beacon(alice, NOW), 'testnet', NOW, known(alice))).toBe('stored');
    expect(isListedForDiscovery('testnet', alice.pub)).toBe(true);
    expect(isListedForDiscovery('mainnet', alice.pub)).toBe(false);
    expect(told).toEqual(['testnet:alice']);
    // Re-posting every period while listed moves nothing in the index.
    acceptPresence(beacon(alice, NOW + 1_000), 'testnet', NOW + 1_000, known(alice));
    expect(told).toHaveLength(1);

    expect(sweepPresence(NOW + 1_000 + DISCOVERY_LISTED_MS + 1)).toBe(0);   // kept: it still routes
    expect(isListedForDiscovery('testnet', alice.pub)).toBe(false);
    expect(told).toEqual(['testnet:alice', 'testnet:alice']);
    sweepPresence(NOW + 2_000 + DISCOVERY_LISTED_MS);
    expect(told).toHaveLength(2);                                            // told once
    expect(lookupPresence('testnet', [alice.pub], NOW + 2_000 + DISCOVERY_LISTED_MS)).toHaveLength(1);
  });

  it('a beacon signed more than a window ago routes but does not list', () => {
    const old = NOW - DISCOVERY_LISTED_MS - 1;
    expect(acceptPresence(beacon(alice, old), 'testnet', NOW, known(alice))).toBe('stored');
    expect(isListedForDiscovery('testnet', alice.pub)).toBe(false);
    expect(told).toEqual([]);
    expect(lookupPresence('testnet', [alice.pub], NOW)).toHaveLength(1);
  });

  it('the wipe and the lease sweep both unlist, and tell the index', () => {
    acceptPresence(beacon(alice, NOW), 'testnet', NOW, known(alice));
    clearPresence();
    expect(isListedForDiscovery('testnet', alice.pub)).toBe(false);
    expect(told).toEqual(['testnet:alice', 'testnet:alice']);
    told.length = 0;
    acceptPresence(beacon(alice, NOW), 'testnet', NOW, known(alice));
    expect(sweepPresence(NOW + PRESENCE_TTL_MS + 1)).toBe(1);
    expect(told).toEqual(['testnet:alice', 'testnet:alice']);
  });
});
