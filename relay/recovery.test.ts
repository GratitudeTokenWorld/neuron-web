import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { bytesToHex, hexToBytes } from '../src/engine/core/hash.js';
import { releaseBackoffMs, recoverySharePayload, nidForAccount, wrapShareForClient } from './recovery.js';
import { pendingFaceUses } from './face-slots.js';
import { usernameRegistry } from './usernames.js';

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
    expect(nidForAccount('acct')).toBeNull();
    usernameRegistry.set('alice', { accountId: 'acct', nid: 'nid-registry' });
    expect(nidForAccount('acct')).toBe('nid-registry');
    pendingFaceUses.set('acct', { nid: 'nid-pending', username: 'alice', at: 0, network: 'testnet' });
    expect(nidForAccount('acct')).toBe('nid-pending');
  });

  it('does not bind from a registry entry with no nid (the legacy string-only format)', () => {
    usernameRegistry.set('bob', { accountId: 'acct', nid: undefined });
    expect(nidForAccount('acct')).toBeNull();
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
