import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { Readable } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import { generateKeyPair, sign, type KeyPair } from '../src/engine/core/keys.js';
import { presencePayload, PRESENCE_MAX_SKEW_MS, type PresenceBeacon } from '../src/engine/content/presence.js';
import {
  acceptPresence, lookupPresence, sweepPresence, clearPresence, presenceStore, handlePresenceGet, handlePresencePost,
  MAX_PRESENCE, MAX_PRESENCE_QUERY, PRESENCE_TTL_MS, DISCOVERY_LISTED_MS, isListedForDiscovery, onDiscoveryListingChange,
  onPresenceOpenMissing, logPresenceCounts,
} from './presence.js';
import { presenceRepostMs } from '../src/engine/content/presence.js';
import { backingsPayload, signBacking } from '../src/engine/content/holder-proof.js';
import { pauseEntry, pausedSinceOf } from '../src/engine/content/presence-pause.js';
import { accountStore, archiveAccountRecord, clearAccounts } from './accounts.js';
import { accountRecordPayload } from '../src/network/account-resolver.js';
import { archiveEngineBlock, clearEngineBlocks } from './engine-blocks.js';
import { TestChain } from './test-chains.js';
import { encodeBlock } from '../src/engine/core/block.js';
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

const missing: string[] = [];
onPresenceOpenMissing((network, pub) => missing.push(`${network}:${pub}`));
const archive = (...blocks: Parameters<typeof encodeBlock>[0][]) => { for (const b of blocks) archiveEngineBlock(encodeBlock(b), 'testnet'); };
const directoryRecord = (pub: string) => accountStore.set(`testnet:${pub}`, { pub, username: `u${pub.slice(0, 6)}`, network: 'testnet' });
/** A record exactly as the client signs it (account-resolver.ts → accountRecordPayload). */
function signedRecord(c: TestChain) {
  const rec = { pub: c.pub, username: `u${c.pub.slice(2, 8)}`, createdAt: 1, faceMapHash: 'ab'.repeat(32) };
  return { ...rec, _sig: sign(accountRecordPayload(rec as Parameters<typeof accountRecordPayload>[0]), c.kp.priv) };
}

beforeEach(() => {
  clearPresence(); logPresenceCounts(() => {}); told.length = 0; missing.length = 0; clearAccounts(); clearEngineBlocks();
  ipPresenceGetLog.clear(); ipPresencePostLog.clear();
});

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
    // A keypair is free; a held beacon costs an attested open.
    expect(acceptPresence(beacon(mallory, NOW), 'testnet', NOW, known(alice))).toBe('no-attested-open');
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

  it('backings: kept as the provider signed them, dropped otherwise, and added to the same beacon posted without them', () => {
    const plain = beacon(alice, NOW);
    const backings = [signBacking(generateKeyPair(), 'testnet', alice.pub)];
    const by = (kp: KeyPair, network = 'testnet') => ({ ...plain, backings, backingsSignature: sign(backingsPayload(network, plain.beacon, backings), kp.priv) });
    const held = () => lookupPresence('testnet', [alice.pub], NOW)[0];
    // A stranger hangs keys on alice's beacon, or replays them from elsewhere: the beacon stays, they go.
    for (const bad of [by(mallory), by(alice, 'mainnet'), { ...plain, backings }, { ...plain, backings: 'x', backingsSignature: 'y' },
      { ...by(alice), backings: [...backings, ...backings] }]) {
      clearPresence();
      expect(acceptPresence(bad, 'testnet', NOW, known(alice))).toBe('stored');
      expect(held()).toEqual(plain);
    }
    // Someone posted alice's beacon stripped before she reached this relay herself.
    expect(acceptPresence({ ...by(alice), extra: 1 }, 'testnet', NOW, known(alice))).toBe('stored');
    expect(held()).toEqual(by(alice));
    expect(acceptPresence(by(alice), 'testnet', NOW, known(alice))).toBe('stale');
    expect(acceptPresence(plain, 'testnet', NOW, known(alice))).toBe('stale');
    expect(held()).toEqual(by(alice));
  });

  it('a paused provider (D33.3): stored and served with its pause as signed; a stripped copy first does not hide it', () => {
    const plain = beacon(alice, NOW);
    const backings = [signBacking(generateKeyPair(), 'testnet', alice.pub), pauseEntry(NOW - 60_000)];
    const paused = { ...plain, backings, backingsSignature: sign(backingsPayload('testnet', plain.beacon, backings), alice.priv) };
    expect(acceptPresence(plain, 'testnet', NOW, known(alice))).toBe('stored');
    expect(acceptPresence(paused, 'testnet', NOW, known(alice))).toBe('stored');
    const served = JSON.parse(JSON.stringify(lookupPresence('testnet', [alice.pub], NOW)[0]));
    expect(served).toEqual(paused);
    expect(pausedSinceOf(served, 'testnet')).toBe(NOW - 60_000);
    // Mallory cannot pause her: a pause she signs is dropped with the rest of what she hung on.
    clearPresence();
    acceptPresence({ ...plain, backings, backingsSignature: sign(backingsPayload('testnet', plain.beacon, backings), mallory.priv) }, 'testnet', NOW, known(alice));
    expect(pausedSinceOf(lookupPresence('testnet', [alice.pub], NOW)[0]!, 'testnet')).toBeUndefined();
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
    const provider = new TestChain();
    archive(provider.blocks[0]);
    const env = beacon(provider.kp, Date.now());
    expect((await post(env)).status).toBe(200);
    const got = get(`/presence?network=testnet&pub=${provider.pub}&pub=${mallory.pub}`);
    expect(got.status).toBe(200);
    expect(JSON.parse(got.body)).toEqual({ beacons: [env] });
  });

  it('status codes: forged → 403, no attested open → 404 with its code, malformed → 400', async () => {
    const provider = new TestChain();
    archive(provider.blocks[0]);
    expect((await post(beacon(provider.kp, Date.now(), {}, mallory))).status).toBe(403);
    const r = await post(beacon(mallory, Date.now()));
    expect(r.status).toBe(404);
    expect(JSON.parse(r.body).code).toBe('no-attested-open');
    expect((await post({ nope: 1 })).status).toBe(400);
  });

  it('a count that throws leaves the answer unsent, so the server can still say that it failed', () => {
    const r = res();
    expect(() => handlePresenceGet(req(undefined, `/presence?network=testnet&pub=${alice.pub}`), r as unknown as ServerResponse, () => { throw new Error('x'); })).toThrow('x');
    expect(r.headersSent).toBe(false);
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

describe('S40 — a held beacon costs an attested open, not a keypair', () => {
  const postAt = async (body: unknown) => {
    const r = Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage;
    Object.assign(r, { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-network': 'testnet' }, url: '/presence', method: 'POST' });
    const out = { status: 0, body: '', writeHead(c: number) { out.status = c; return out; }, end(b?: string) { out.body = b ?? ''; return out; } };
    await handlePresencePost(r, out as unknown as ServerResponse);
    return out;
  };

  it('refuses a keypair that holds only a self-signed directory record (the old gate admitted it)', async () => {
    const sybils = Array.from({ length: 20 }, () => generateKeyPair());
    for (const kp of sybils) {
      directoryRecord(kp.pub);
      expect((await postAt(beacon(kp, Date.now()))).status).toBe(404);
    }
    expect(presenceStore.size).toBe(0);
  });

  it('refuses a keypair whose chain the archive holds WITHOUT its open (a bare register at index ≥ 1)', async () => {
    const provider = new TestChain();
    const reg = provider.append('storage-register', { storage: { capacityGB: 5, deviceId: 'dev' } });
    archive(reg);                                     // the archive admits it; its open never arrived
    expect((await postAt(beacon(provider.kp, Date.now()))).status).toBe(404);
    expect(presenceStore.size).toBe(0);
  });

  it('admits an account whose attested open is archived', async () => {
    const honest = new TestChain();
    archive(honest.blocks[0]);
    expect((await postAt(beacon(honest.kp, Date.now()))).status).toBe(200);
    expect(presenceStore.size).toBe(1);
  });

  it('the race: a beacon that beats its open is refused distinctly, and the same envelope is taken once the open lands', async () => {
    const fresh = new TestChain();
    // The record usually arrives with the open; since S40 (c) the directory holds it pending until the open lands.
    expect(archiveAccountRecord(signedRecord(fresh), 'testnet', 'gossip:p')).toBe(false);
    expect(accountStore.has(`testnet:${fresh.pub}`)).toBe(false);
    const env = beacon(fresh.kp, Date.now());
    const early = await postAt(env);
    expect(early.status).toBe(404);
    expect(JSON.parse(early.body).code).toBe('no-attested-open');
    expect(missing).toEqual([`testnet:${fresh.pub}`]); // the relay asks peers for the chain
    archive(fresh.blocks[0]);
    expect((await postAt(env)).status).toBe(200);     // the client's retry: same envelope
    expect(lookupPresence('testnet', [fresh.pub])).toEqual([env]);
    expect(isListedForDiscovery('testnet', fresh.pub)).toBe(true);
    expect(accountStore.has(`testnet:${fresh.pub}`)).toBe(true);   // the waiting record came in with the open
  });

  it('a bare keypair (no directory record) triggers no peer backfill', async () => {
    expect((await postAt(beacon(mallory, Date.now()))).status).toBe(404);
    expect(missing).toEqual([]);
  });

  it('a held beacon stays an attested human per entry, so a keypair flood cannot evict one', async () => {
    const honest = new TestChain();
    archive(honest.blocks[0]);
    const env = beacon(honest.kp, Date.now());
    expect((await postAt(env)).status).toBe(200);
    for (let i = 0; i < 50; i++) await postAt(beacon(generateKeyPair(), Date.now()));
    expect(presenceStore.size).toBe(1);
    expect(lookupPresence('testnet', [honest.pub])).toEqual([env]);
  });
});

describe('the listing-window measurement the relay logs (counts only)', () => {
  it('logs each result\'s count and each re-post\'s gap in periods, then resets; silent when nothing came', () => {
    const P = presenceRepostMs();
    acceptPresence(beacon(alice, NOW), 'testnet', NOW, known(alice));
    acceptPresence(beacon(alice, NOW + P), 'testnet', NOW + P, known(alice));            // on time
    acceptPresence(beacon(alice, NOW + 3 * P), 'testnet', NOW + 3 * P, known(alice));    // one post lost
    acceptPresence(beacon(mallory, NOW), 'testnet', NOW, known(alice));
    const lines: string[] = [];
    logPresenceCounts(l => lines.push(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('stored 3');
    expect(lines[0]).toContain('no-attested-open 1');
    expect(lines[0]).toContain('n=2 p50=1.00');
    expect(lines[0]).toContain('max=2.00');
    expect(lines[0]).not.toContain(alice.pub.slice(0, 12));
    logPresenceCounts(l => lines.push(l));
    expect(lines).toHaveLength(1);
  });
});
