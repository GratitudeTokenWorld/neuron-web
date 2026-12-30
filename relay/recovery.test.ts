import './test-data-dir.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { bytesToHex, hexToBytes } from '../src/engine/core/hash.js';
import { releaseBackoffMs, recoverySharePayload, nidForAccount, recoveryShareStore, releaseOnJudgement, wrapShareForClient } from './recovery.js';
import { euclideanDistance, findMatchingFace, setFaceDB } from './face.js';
import { pendingFaceUses } from './face-slots.js';
import { usernameRegistry } from './usernames.js';
import { MATCH_THRESHOLD } from '../src/core/face/matching.js';
import { FACE_MODEL } from '../src/core/face/sface.js';

describe('releaseBackoffMs — the server-side lockout no client wipe can reset', () => {
  it('lets the first three failures through free', () => {
    for (const n of [0, 1, 2, 3]) expect(releaseBackoffMs(n)).toBe(0);
  });

  it('then locks 30 s · 4^(n-4) for failure n', () => {
    expect(releaseBackoffMs(4)).toBe(30_000);
    expect(releaseBackoffMs(5)).toBe(120_000);
    expect(releaseBackoffMs(6)).toBe(480_000);
    expect(releaseBackoffMs(7)).toBe(1_920_000);
    expect(releaseBackoffMs(8)).toBe(7_680_000);
    expect(releaseBackoffMs(9)).toBe(30_720_000);
  });

  it('caps at 24 h from the 10th failure on, however many follow', () => {
    expect(releaseBackoffMs(10)).toBe(86_400_000);   // 30 s·4^6 = 34.1 h, capped
    expect(releaseBackoffMs(50)).toBe(86_400_000);
    expect(releaseBackoffMs(10_000)).toBe(86_400_000);   // 4^9996 = Infinity, still capped
  });

  it('never decreases as failures accumulate', () => {
    let prev = 0;
    for (let n = 0; n < 40; n++) {
      const ms = releaseBackoffMs(n);
      expect(ms).toBeGreaterThanOrEqual(prev);
      prev = ms;
    }
  });
});

describe('recoverySharePayload', () => {
  it('signs x when present, so renumbering a share breaks the signature', () => {
    expect(recoverySharePayload('02aa', 'testnet', 3, 'ff', 7)).toBe('recovery-share:02aa:testnet:3:ff:7');
    expect(recoverySharePayload('02aa', 'testnet', undefined, 'ff', 7)).toBe('recovery-share:02aa:testnet:ff:7');
    expect(recoverySharePayload('02aa', 'testnet', 3, 'ff', 7))
      .not.toBe(recoverySharePayload('02aa', 'testnet', 4, 'ff', 7));
  });
});

describe('nidForAccount — the human a share is bound to', () => {
  beforeEach(() => { pendingFaceUses.clear(); usernameRegistry.clear(); });

  it('prefers the provisional attestation, then the username registry, else null', () => {
    expect(nidForAccount('testnet', 'acct')).toBeNull();
    usernameRegistry.set('testnet:alice', { accountId: 'acct', nid: 'nid-registry' });
    expect(nidForAccount('testnet', 'acct')).toBe('nid-registry');
    pendingFaceUses.set('testnet:acct', { nid: 'nid-pending', username: 'alice', at: 0, network: 'testnet' });
    expect(nidForAccount('testnet', 'acct')).toBe('nid-pending');
  });

  it('does not bind from a registry entry with no nid (the legacy string-only format)', () => {
    usernameRegistry.set('testnet:bob', { accountId: 'acct', nid: undefined });
    expect(nidForAccount('testnet', 'acct')).toBeNull();
  });
});

describe('wrapShareForClient — ECDH wrap to the client\'s ephemeral key', () => {
  it('round-trips: only the holder of the client ephemeral private key recovers the share', async () => {
    const subtle = globalThis.crypto.subtle;
    const client = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const clientPubHex = bytesToHex(new Uint8Array(await subtle.exportKey('raw', client.publicKey)));
    const share = 'a1'.repeat(32);
    const wrapped = await wrapShareForClient(share, clientPubHex);
    expect(wrapped.ct).not.toContain(share);

    const unwrap = async (priv: typeof client.privateKey) => {
      const relayPub = await subtle.importKey('raw', hexToBytes(wrapped.ephPub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
      const bits = await subtle.deriveBits({ name: 'ECDH', public: relayPub }, priv, 256);
      const aes = await subtle.importKey('raw', await subtle.digest('SHA-256', bits), { name: 'AES-GCM' }, false, ['decrypt']);
      return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: hexToBytes(wrapped.iv) }, aes, hexToBytes(wrapped.ct)));
    };
    expect(bytesToHex(await unwrap(client.privateKey))).toBe(share);

    const eve = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    await expect(unwrap(eve.privateKey)).rejects.toThrow();
  });

  it('uses a fresh relay ephemeral and IV per response', async () => {
    const subtle = globalThis.crypto.subtle;
    const client = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const pub = bytesToHex(new Uint8Array(await subtle.exportKey('raw', client.publicKey)));
    const a = await wrapShareForClient('b2'.repeat(32), pub);
    const b = await wrapShareForClient('b2'.repeat(32), pub);
    expect(a.ephPub).not.toBe(b.ephPub);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ct).not.toBe(b.ct);
  });
});

describe('releaseOnJudgement — is this the ONE human the share is bound to (S56)', () => {
  // Points on a line: distances between them are exactly the differences.
  const at = (d: number) => [d, ...new Array<number>(127).fill(0)];
  const ACCOUNT = '02' + 'c4'.repeat(32);
  let ephPub = '';
  let ip = 0;
  const release = (descriptor: number[]) =>
    releaseOnJudgement({ accountId: ACCOUNT, network: 'testnet', descriptor, ephPub, ip: `198.51.100.${++ip}`, role: 'judge' });

  beforeEach(async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
    ephPub = bytesToHex(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
    recoveryShareStore.clear();
    recoveryShareStore.set(`testnet:${ACCOUNT}`, { accountId: ACCOUNT, nid: 'owner', network: 'testnet', shareHex: 'ab'.repeat(32), ts: 1, x: 1, fails: 0, lockedUntil: 0 });
    setFaceDB([
      { model: FACE_MODEL, descriptor: at(0), count: 1, network: 'testnet', nid: 'owner' },
      { model: FACE_MODEL, descriptor: at(1.4), count: 1, network: 'testnet', nid: 'lookalike' },
    ]);
  });

  it('the owner gets their share although a stranger\'s stored face is nearer', async () => {
    const owner = at(0.84);
    expect(findMatchingFace(owner, 'testnet')?.nid).toBe('lookalike');
    expect((await release(owner)).ok).toBe(true);
    expect(recoveryShareStore.get(`testnet:${ACCOUNT}`)!.fails).toBe(0);
  });

  it('a face past the threshold of the bound human is refused and counted, whoever else it matches', async () => {
    const stranger = at(1.2);
    expect(euclideanDistance(stranger, at(1.4))).toBeLessThan(MATCH_THRESHOLD);
    expect(await release(stranger)).toMatchObject({ ok: false, refusal: 'face' });
    expect(recoveryShareStore.get(`testnet:${ACCOUNT}`)!.fails).toBe(1);
  });

  it('logs the distance to the bound human, never the nearer one, and never tells the client', async () => {
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((m: string) => { lines.push(m); });
    try {
      const ok = await release(at(0.84)), refused = await release(at(1.2));
      expect(lines[0]).toMatch(/share released by judge .* matchDist=0\.840 /);
      expect(lines[1]).toMatch(/release DENIED .*matchDist=1\.200/);
      expect(JSON.stringify([ok, refused])).not.toMatch(/matchDist|0\.84|1\.2/);
    } finally { log.mockRestore(); }
  });

  it('the latest face of a rebind counts; the same nid on another network does not', async () => {
    setFaceDB([{ model: FACE_MODEL, descriptor: at(0), count: 1, network: 'testnet', nid: 'owner', recent: { descriptor: at(0.8), at: 1 } }]);
    expect((await release(at(1.6))).ok).toBe(true);
    setFaceDB([{ model: FACE_MODEL, descriptor: at(0), count: 1, network: 'mainnet', nid: 'owner' }]);
    expect((await release(at(0))).ok).toBe(false);
  });
});
