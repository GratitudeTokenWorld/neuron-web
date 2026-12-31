import './test-data-dir.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Readable } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import { generateKeyPair, type KeyPair } from '../src/engine/core/keys.js';
import { signKeyBlob } from '../src/engine/core/key-blob-sig.js';
import {
  archiveKeyBlob, clearKeyBlobs, findKeyBlob, keyBlobStore, MAX_KEY_BLOBS, KEY_BLOB_TRIM_HEADROOM,
} from './keyblobs.js';
import { MAX_FUTURE_SKEW_MS } from './files.js';
import { usernameRegistry, type UsernameClaim } from './usernames.js';
import { ipBlobLog } from './rate-limit.js';
import { handleKeyBlobGet, handleKeyBlobPost } from './routes-identity.js';

const NOW = 1_800_000_000_000;
const NO_CLAIMS: ReadonlyMap<string, UsernameClaim> = new Map();

/** An owner-signed blob: `kp` signs over exactly what is sent, in `network`. */
function signed(kp: KeyPair, username: string, updatedAt: number, tag = '', network = 'testnet', extra: Record<string, unknown> = {}) {
  const blob = {
    pub: kp.pub, username, encryptedKeys: `sealed-${tag}`, faceMapHash: 'f'.repeat(64),
    createdAt: NOW - 10_000, updatedAt, pinVersion: 3, pinSalt: 'c2FsdA==', pinVerifier: 'pv', encryptedCanonical: 'canon',
    linkedAnchor: 'a'.repeat(64), ...extra,
  };
  return { ...blob, sig: signKeyBlob(blob, network, kp.priv) };
}
const put = (blob: Record<string, unknown> | null, network = 'testnet', registry = NO_CLAIMS) =>
  archiveKeyBlob(blob, network, NOW, registry);

const alice = generateKeyPair();
const mallory = generateKeyPair();

beforeEach(() => { clearKeyBlobs(); usernameRegistry.clear(); ipBlobLog.clear(); });

describe('key-blob archive — only the account key may write its blob', () => {
  it('refuses an unsigned blob', () => {
    const { sig: _s, ...unsigned } = signed(alice, 'alice', NOW);
    expect(put(unsigned)).toBe('bad-signature');
    expect(keyBlobStore.size).toBe(0);
  });

  it('refuses a blob signed by another key', () => {
    const blob = signed(alice, 'alice', NOW);
    const { sig: _s, ...body } = blob;
    expect(put({ ...body, sig: signKeyBlob(body, 'testnet', mallory.priv) })).toBe('bad-signature');
    expect(keyBlobStore.size).toBe(0);
  });

  it('refuses a blob whose content changed after signing — every stored field is covered', () => {
    const blob = signed(alice, 'alice', NOW, 'x', 'testnet', { pinAttemptState: 'state' });
    for (const field of ['encryptedKeys', 'faceMapHash', 'linkedAnchor', 'pinSalt', 'pinVerifier', 'encryptedCanonical', 'pinAttemptState']) {
      expect(put({ ...blob, [field]: 'tampered' }), field).toBe('bad-signature');
    }
    expect(put({ ...blob, pinVersion: 2 })).toBe('bad-signature');
    expect(put({ ...blob, createdAt: NOW - 1 })).toBe('bad-signature');
    expect(put({ ...blob, updatedAt: NOW - 1 })).toBe('bad-signature');
    expect(put({ ...blob, username: 'alice2' })).toBe('bad-signature');
    expect(keyBlobStore.size).toBe(0);
    expect(put(blob)).toBe('stored');   // the untouched blob does verify
  });

  it('a signature for one network does not replay onto the other', () => {
    expect(put(signed(alice, 'alice', NOW, 't', 'testnet'), 'mainnet')).toBe('bad-signature');
  });

  it('a stranger cannot overwrite a victim\'s blob, even with a newer ts', () => {
    expect(put(signed(alice, 'alice', NOW - 5_000, 'real'))).toBe('stored');
    const { sig: _s, ...garbage } = signed(alice, 'alice', NOW, 'garbage');
    expect(put(garbage)).toBe('bad-signature');
    expect(put({ ...garbage, sig: signKeyBlob(garbage, 'testnet', mallory.priv) })).toBe('bad-signature');
    expect(findKeyBlob('testnet', alice.pub, '')?.encryptedKeys).toBe('sealed-real');
  });

  it('stores nothing the signature does not cover', () => {
    expect(put({ ...signed(alice, 'alice', NOW), injected: 'x'.repeat(1000), network: 'mainnet' })).toBe('stored');
    const row = findKeyBlob('testnet', alice.pub, '')!;
    expect(row.injected).toBeUndefined();
    expect(row.network).toBe('testnet');
  });

  it('drops a malformed blob: missing fields, a non-engine pub, a non-lower-case name', () => {
    expect(put(null)).toBe('malformed');
    expect(put({ pub: alice.pub, username: 'alice' })).toBe('malformed');
    expect(put({ ...signed(alice, 'alice', NOW), pub: 'pub-a' })).toBe('malformed');
    expect(put(signed(alice, 'Alice', NOW))).toBe('malformed');   // validly signed, still refused
    expect(keyBlobStore.size).toBe(0);
  });
});

describe('key-blob archive — ordering is per owner, and bounded in time', () => {
  it('the owner\'s newer blob replaces its older one; an older one never replaces a newer', () => {
    expect(put(signed(alice, 'alice', NOW - 2_000, 'v1'))).toBe('stored');
    expect(put(signed(alice, 'alice', NOW - 1_000, 'v2'))).toBe('stored');
    expect(findKeyBlob('testnet', alice.pub, '')?.encryptedKeys).toBe('sealed-v2');
    expect(put(signed(alice, 'alice', NOW - 2_000, 'v1'))).toBe('stale');   // a replay cannot undo a PIN change
    expect(put(signed(alice, 'alice', NOW - 1_000, 'v2-again'))).toBe('stale');
    expect(findKeyBlob('testnet', alice.pub, '')?.encryptedKeys).toBe('sealed-v2');
    expect(keyBlobStore.size).toBe(1);
  });

  it('refuses a ts beyond the future skew (it would outrank every later honest update)', () => {
    expect(MAX_FUTURE_SKEW_MS).toBe(5 * 60_000);
    expect(put(signed(alice, 'alice', NOW + MAX_FUTURE_SKEW_MS + 1))).toBe('future');
    expect(keyBlobStore.size).toBe(0);
    expect(put(signed(alice, 'alice', NOW + MAX_FUTURE_SKEW_MS))).toBe('stored');
  });

  it('keeps one pub\'s testnet and mainnet blobs apart', () => {
    put(signed(alice, 'alice', NOW - 2, 'test', 'testnet'), 'testnet');
    put(signed(alice, 'alice', NOW - 1, 'main', 'mainnet'), 'mainnet');
    expect(keyBlobStore.size).toBe(2);
    expect(findKeyBlob('testnet', alice.pub, '')?.encryptedKeys).toBe('sealed-test');
    expect(findKeyBlob('mainnet', alice.pub, '')?.encryptedKeys).toBe('sealed-main');
    expect(findKeyBlob('mainnet', '', 'alice')?.encryptedKeys).toBe('sealed-main');
    expect(findKeyBlob('testnet', mallory.pub, 'alice')).toBeNull();   // pub given: username is not a fallback
  });
});

describe('key-blob archive — a username answers for ONE account', () => {
  const claims = (accountId: string): ReadonlyMap<string, UsernameClaim> => new Map([['testnet:alice', { accountId, nid: 'n1' }]]);

  it('an attested username accepts only the claimant\'s blob — another pub is name-taken, however new', () => {
    expect(put(signed(mallory, 'alice', NOW, 'squat'), 'testnet', claims(alice.pub))).toBe('name-taken');
    expect(put(signed(alice, 'alice', NOW - 60_000, 'real'), 'testnet', claims(alice.pub))).toBe('stored');
    expect(put(signed(mallory, 'alice', NOW, 'squat'), 'testnet', claims(alice.pub))).toBe('name-taken');
    expect(findKeyBlob('testnet', '', 'alice', claims(alice.pub))?.pub).toBe(alice.pub);
    expect(keyBlobStore.size).toBe(1);
  });

  it('with no claim here, the first verified holder keeps the name against a newer stranger', () => {
    expect(put(signed(alice, 'alice', NOW - 60_000, 'real'))).toBe('stored');
    expect(put(signed(mallory, 'alice', NOW, 'squat'))).toBe('name-taken');
    expect(findKeyBlob('testnet', '', 'alice')?.pub).toBe(alice.pub);
    expect(put(signed(alice, 'alice', NOW - 30_000, 'real-2'))).toBe('stored');   // the holder still updates
    expect(findKeyBlob('testnet', '', 'alice')?.encryptedKeys).toBe('sealed-real-2');
  });

  it('a squatter that got in before the claim is displaced by the attested owner, and stops answering meanwhile', () => {
    expect(put(signed(mallory, 'alice', NOW, 'squat'))).toBe('stored');
    // The claim arrives (attestation): the name no longer answers with the squatter…
    expect(findKeyBlob('testnet', '', 'alice', claims(alice.pub))).toBeNull();
    // …and the owner's write removes it, although its ts is OLDER.
    expect(put(signed(alice, 'alice', NOW - 60_000, 'real'), 'testnet', claims(alice.pub))).toBe('stored');
    expect(findKeyBlob('testnet', '', 'alice', claims(alice.pub))?.pub).toBe(alice.pub);
    expect(findKeyBlob('testnet', mallory.pub, '')).toBeNull();
  });

  it('a holder that renames frees its old name', () => {
    expect(put(signed(alice, 'alice', NOW - 2_000))).toBe('stored');
    expect(put(signed(alice, 'alicia', NOW - 1_000))).toBe('stored');
    expect(findKeyBlob('testnet', '', 'alice')).toBeNull();
    expect(put(signed(mallory, 'alice', NOW))).toBe('stored');
  });
});

describe('key-blob archive — bounded', () => {
  it('never exceeds MAX_KEY_BLOBS; evicts the oldest UNATTESTED rows first', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // Fill to the cap with pre-verified rows (signing 100k would only test the CPU).
    // Row 0 is the OLDEST of all but attested for its name; the rest are strangers.
    const registry = new Map<string, UsernameClaim>([['testnet:dormant', { accountId: 'pub-0' }]]);
    keyBlobStore.set('testnet:pub-0', { pub: 'pub-0', username: 'dormant', network: 'testnet', updatedAt: 1, sig: 's' });
    for (let i = 1; i < MAX_KEY_BLOBS; i++) {
      keyBlobStore.set(`testnet:pub-${i}`, { pub: `pub-${i}`, username: `u${i}`, network: 'testnet', updatedAt: 1_000 + i, sig: 's' });
    }
    expect(keyBlobStore.size).toBe(MAX_KEY_BLOBS);
    expect(put(signed(alice, 'alice', NOW), 'testnet', registry)).toBe('stored');
    expect(keyBlobStore.size).toBe(MAX_KEY_BLOBS - KEY_BLOB_TRIM_HEADROOM);
    expect(keyBlobStore.has('testnet:pub-0')).toBe(true);                     // attested: outlives every stranger
    expect(keyBlobStore.has('testnet:pub-1')).toBe(false);                    // oldest stranger: gone
    expect(keyBlobStore.has(`testnet:pub-${MAX_KEY_BLOBS - 1}`)).toBe(true);  // newest stranger: kept
    // The name index followed the eviction: an evicted name is free, a kept one is not.
    expect(findKeyBlob('testnet', '', 'u1', registry)).toBeNull();
    expect(findKeyBlob('testnet', '', `u${MAX_KEY_BLOBS - 1}`, registry)?.pub).toBe(`pub-${MAX_KEY_BLOBS - 1}`);
    vi.restoreAllMocks();
  });
});

describe('POST/GET /keyblob — the status a client sees', () => {
  function req(body: unknown, url = '/keyblob', network = 'testnet') {
    const r = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as unknown as IncomingMessage;
    Object.assign(r, { socket: { remoteAddress: '203.0.113.9' }, headers: { 'x-network': network }, url, method: body === undefined ? 'GET' : 'POST' });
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
  const post = async (blob: unknown) => {
    const r = res();
    await handleKeyBlobPost(req({ blob }), r as unknown as ServerResponse);
    return r;
  };
  // The handler stamps its own clock, so these blobs carry the real time.
  const live = (kp: KeyPair, username: string, tag: string, ageMs = 0) => signed(kp, username, Date.now() - ageMs, tag);

  it('unsigned → 403, wrong signer → 403, tampered → 403, and the victim\'s blob is still served', async () => {
    expect((await post(live(alice, 'alice', 'real', 5_000))).status).toBe(200);
    const { sig: _s, ...unsigned } = live(alice, 'alice', 'garbage');
    expect((await post(unsigned)).status).toBe(403);
    expect((await post({ ...unsigned, sig: signKeyBlob(unsigned, 'testnet', mallory.priv) })).status).toBe(403);
    expect((await post({ ...live(alice, 'alice', 'newer'), encryptedKeys: 'garbage' })).status).toBe(403);

    const got = res();
    handleKeyBlobGet(req(undefined, `/keyblob?pub=${alice.pub}&network=testnet`), got as unknown as ServerResponse);
    expect(got.status).toBe(200);
    const served = JSON.parse(got.body);
    expect(served.encryptedKeys).toBe('sealed-real');
    expect(typeof served.sig).toBe('string');      // the client verifies it — the relay must serve it
    expect(served.network).toBeUndefined();
  });

  it('a blob under an attested username from another pub → 409, and ?username= keeps answering the owner', async () => {
    usernameRegistry.set('testnet:alice', { accountId: alice.pub, nid: 'n1' });
    expect((await post(live(alice, 'alice', 'real', 60_000))).status).toBe(200);
    expect((await post(live(mallory, 'alice', 'squat'))).status).toBe(409);
    const got = res();
    handleKeyBlobGet(req(undefined, '/keyblob?username=alice&network=testnet'), got as unknown as ServerResponse);
    expect(JSON.parse(got.body).pub).toBe(alice.pub);
  });

  it('a future ts → 400; a stale owner copy → 200 but not stored', async () => {
    expect((await post(signed(alice, 'alice', Date.now() + MAX_FUTURE_SKEW_MS + 60_000))).status).toBe(400);
    expect((await post(live(alice, 'alice', 'v2', 1_000))).status).toBe(200);
    const stale = await post(live(alice, 'alice', 'v1', 9_000));
    expect(stale.status).toBe(200);
    expect(JSON.parse(stale.body).stored).toBe(false);
  });
});
