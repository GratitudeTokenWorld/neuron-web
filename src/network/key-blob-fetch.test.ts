import { describe, it, expect, vi, afterEach } from 'vitest';
import { generateKeyPair, type KeyPair } from '../engine/core/keys.js';
import { signKeyBlob } from '../engine/core/key-blob-sig.js';
import { fetchKeyBlobFromRelays, pickVerifiedKeyBlob, storeKeyBlobOnRelays } from './recovery-share.js';

const alice = generateKeyPair();
const mallory = generateKeyPair();

function signed(kp: KeyPair, username: string, updatedAt: number, tag = '', network = 'testnet') {
  const blob = { pub: kp.pub, username, encryptedKeys: `sealed-${tag}`, faceMapHash: 'f', createdAt: 1, updatedAt, pinVersion: 3 };
  return { ...blob, sig: signKeyBlob(blob, network, kp.priv) };
}

/** A fetch whose relays (by base) answer GET /keyblob with the given blob, or 404 for null. */
function relays(answers: Record<string, Record<string, unknown> | null>) {
  const urls: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    const base = Object.keys(answers).find(b => url.startsWith(`${b}/keyblob?`))!;
    const blob = answers[base];
    return { ok: !!blob, status: blob ? 200 : 404, json: async () => blob } as Response;
  }) as typeof fetch;
  return { fetchFn, urls, bases: Object.keys(answers) };
}
const get = (r: ReturnType<typeof relays>, query: { username: string } | { pub: string }, expectedPub?: string) =>
  fetchKeyBlobFromRelays(r.bases, query, 'testnet', 1_000, expectedPub, r.fetchFn);

afterEach(() => { vi.restoreAllMocks(); });

describe('fetchKeyBlobFromRelays — a served blob is evidence only if its owner signed it', () => {
  it('returns a verified blob', async () => {
    const blob = signed(alice, 'alice', 100, 'real');
    expect(await get(relays({ 'http://r1': blob }), { username: 'alice' })).toEqual(blob);
  });

  it('rejects an unsigned blob, a tampered one, one signed by another key, and one for another network', async () => {
    const real = signed(alice, 'alice', 100, 'real');
    const { sig: _s, ...unsigned } = real;
    expect(await get(relays({ 'http://r1': unsigned }), { username: 'alice' })).toBeNull();
    expect(await get(relays({ 'http://r1': { ...real, encryptedKeys: 'garbage' } }), { username: 'alice' })).toBeNull();
    expect(await get(relays({ 'http://r1': { ...unsigned, sig: signKeyBlob(unsigned, 'testnet', mallory.priv) } }), { username: 'alice' })).toBeNull();
    expect(await get(relays({ 'http://r1': signed(alice, 'alice', 100, 'real', 'mainnet') }), { username: 'alice' })).toBeNull();
  });

  it('a relay serving garbage with a newer ts does not shadow another relay\'s verified blob', async () => {
    const real = signed(alice, 'alice', 100, 'real');
    const r = relays({ 'http://bad': { ...real, encryptedKeys: 'garbage', updatedAt: 999 }, 'http://good': real });
    expect(await get(r, { username: 'alice' })).toEqual(real);
  });

  it('rejects a validly signed blob that answers a different question', async () => {
    expect(await get(relays({ 'http://r1': signed(mallory, 'mallory', 100) }), { username: 'alice' })).toBeNull();
    expect(await get(relays({ 'http://r1': signed(mallory, 'alice', 100) }), { pub: alice.pub })).toBeNull();
  });

  it('within one owner the newest ts wins', async () => {
    const r = relays({ 'http://r1': signed(alice, 'alice', 100, 'old'), 'http://r2': signed(alice, 'alice', 200, 'new'), 'http://r3': null });
    expect((await get(r, { username: 'alice' }))?.encryptedKeys).toBe('sealed-new');
  });

  it('with the owner known (expectedPub), a stranger\'s validly signed blob under the same username is not an answer', async () => {
    const squat = signed(mallory, 'alice', 999, 'squat');
    const real = signed(alice, 'alice', 100, 'real');
    expect(await get(relays({ 'http://r1': squat, 'http://r2': real }), { username: 'alice' }, alice.pub)).toEqual(real);
    expect(await get(relays({ 'http://r1': squat }), { username: 'alice' }, alice.pub)).toBeNull();
  });

  it('owner unknown and relays disagree: recovery still gets a blob — the pub most relays serve, not the newest ts', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const squat = signed(mallory, 'alice', 999, 'squat');
    const real = signed(alice, 'alice', 100, 'real');
    expect(await get(relays({ 'http://r1': squat, 'http://r2': real, 'http://r3': real }), { username: 'alice' })).toEqual(real);
    // An even split falls back to newest ts (the stated tie-break) rather than failing recovery.
    expect(await get(relays({ 'http://r1': squat, 'http://r2': real }), { username: 'alice' })).toEqual(squat);
  });

  it('asks by pub or lower-cased username, with the network', async () => {
    const r = relays({ 'http://r1': null });
    await get(r, { username: ' Alice ' });
    await get(r, { pub: alice.pub });
    expect(r.urls).toEqual([
      'http://r1/keyblob?username=alice&network=testnet',
      `http://r1/keyblob?pub=${alice.pub}&network=testnet`,
    ]);
  });
});

describe('pickVerifiedKeyBlob', () => {
  it('ignores null / non-object answers', () => {
    expect(pickVerifiedKeyBlob([null, undefined, 'x' as unknown as Record<string, unknown>], { username: 'alice' }, 'testnet')).toBeNull();
  });
});

describe('storeKeyBlobOnRelays', () => {
  it('counts only relays that accepted — a 403 (unsigned) is not a stored copy', async () => {
    const statuses: Record<string, number> = { 'http://r1': 200, 'http://r2': 403 };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const base = Object.keys(statuses).find(b => url.startsWith(b))!;
      return { ok: statuses[base] === 200, status: statuses[base] } as Response;
    }));
    expect(await storeKeyBlobOnRelays(Object.keys(statuses), signed(alice, 'alice', 1), 'testnet')).toBe(1);
    vi.unstubAllGlobals();
  });
});
