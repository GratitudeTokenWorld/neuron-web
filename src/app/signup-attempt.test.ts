import { describe, it, expect, beforeEach } from 'vitest';
import { MAX_ATTESTATION_TTL_MS, type TypedAttestation } from '../engine/core/attestation';
import type { KeyPair } from '../core/crypto';
import { openForDevice, type KV } from './device-seal';
import {
  ATTESTED_REUSE_MARGIN_MS, PENDING_SIGNUP_PREFIX, beginAttempt, clearAllAttempts, endAttempt, resetAttemptMemory, reusableAttestation,
} from './signup-attempt';

/**
 * A sign-up retry reuses the attempt's account key — relays bound a face slot
 * to it (F1, D0) — across a reload, and its attestations while their window
 * lasts. Never a key this device already opened.
 */

function memStore(): KV & { m: Map<string, string> } {
  const m = new Map<string, string>();
  return { m, getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); }, removeItem: k => { m.delete(k); } };
}
const never = () => false;
let store: ReturnType<typeof memStore>;
beforeEach(() => { store = memStore(); resetAttemptMemory(); });

function att(issuedAt: number): TypedAttestation {
  return { attesterPub: 'a', type: 'personhood-judged', typeVersion: 2, claimHash: 'c', issuedAt, expiresAt: issuedAt + MAX_ATTESTATION_TTL_MS, sig: 's' };
}

describe('the attempt key', () => {
  it('a retry in the same page gets the same key', async () => {
    const a = await beginAttempt('testnet', never, store);
    const b = await beginAttempt('testnet', never, store);
    expect(b.keys.priv).toBe(a.keys.priv);
    expect(a.resumed).toBe(true);   // the same object, now marked as resumed
  });

  it('survives a reload: sealed at rest, never in plain text', async () => {
    const a = await beginAttempt('testnet', never, store);
    const sealed = store.m.get(PENDING_SIGNUP_PREFIX + 'testnet')!;
    expect(sealed).not.toContain(a.keys.priv.slice(0, 16));
    expect(JSON.parse(await openForDevice(sealed, store)).priv).toBe(a.keys.priv);
    resetAttemptMemory();                                   // the reload
    const b = await beginAttempt('testnet', never, store);
    expect(b.keys.priv).toBe(a.keys.priv);
    expect(b.resumed).toBe(true);
    expect(b.attested).toBeUndefined();                     // the biometric stage never touches storage
  });

  it('is sealed before the caller can show it to any relay', async () => {
    const a = await beginAttempt('testnet', never, store);
    expect(store.m.has(PENDING_SIGNUP_PREFIX + 'testnet')).toBe(true);
    expect(a.resumed).toBe(false);
  });

  it('a key this device already opened is never reused (a second open is equivocation)', async () => {
    const a = await beginAttempt('testnet', never, store);
    const opened = (k: KeyPair) => k.priv === a.keys.priv;
    const b = await beginAttempt('testnet', opened, store);
    expect(b.keys.priv).not.toBe(a.keys.priv);
    resetAttemptMemory();
    const c = await beginAttempt('testnet', opened, store);   // nor after a reload
    expect(c.keys.priv).toBe(b.keys.priv);
  });

  it('ends with the account in the wallet; the next sign-up gets a new key', async () => {
    const a = await beginAttempt('testnet', never, store);
    endAttempt('testnet', store);
    expect(store.m.has(PENDING_SIGNUP_PREFIX + 'testnet')).toBe(false);
    expect((await beginAttempt('testnet', never, store)).keys.priv).not.toBe(a.keys.priv);
  });

  it('per network: a testnet attempt never seeds a mainnet key', async () => {
    const t = await beginAttempt('testnet', never, store);
    const m = await beginAttempt('mainnet', never, store);
    expect(m.keys.priv).not.toBe(t.keys.priv);
    clearAllAttempts(['testnet', 'mainnet'], store);
    expect([...store.m.keys()].filter(k => k.startsWith(PENDING_SIGNUP_PREFIX))).toEqual([]);
  });

  it('a record sealed under another device key (copied storage, corrupt) starts afresh', async () => {
    store.m.set(PENDING_SIGNUP_PREFIX + 'testnet', btoa('not sealed here'));
    const a = await beginAttempt('testnet', never, store);
    expect(a.resumed).toBe(false);
    expect(a.keys.priv).toBeTruthy();
  });
});

describe('reusing the attestations', () => {
  it('within the window, under the same username', async () => {
    const a = await beginAttempt('testnet', never, store);
    const now = Date.now();
    a.attested = { username: 'alice', faceMap: {}, nullifier: 'n#0', attestations: [att(now), att(now + 1000)], shareBases: ['x'] };
    expect(reusableAttestation(a, 'alice', now + 2000)).toBe(a.attested);
  });

  it('not under another username: the relays registered the first one for this human', async () => {
    const a = await beginAttempt('testnet', never, store);
    a.attested = { username: 'alice', faceMap: {}, nullifier: 'n#0', attestations: [att(Date.now())], shareBases: [] };
    expect(reusableAttestation(a, 'bob')).toBeUndefined();
  });

  it('not once the earliest-closing window is within the margin', async () => {
    const a = await beginAttempt('testnet', never, store);
    const t0 = Date.now();
    a.attested = { username: 'alice', faceMap: {}, nullifier: 'n#0', attestations: [att(t0), att(t0 + 60_000)], shareBases: [] };
    const closes = t0 + MAX_ATTESTATION_TTL_MS;
    expect(reusableAttestation(a, 'alice', closes - ATTESTED_REUSE_MARGIN_MS - 1)).toBeDefined();
    expect(reusableAttestation(a, 'alice', closes - ATTESTED_REUSE_MARGIN_MS)).toBeUndefined();
  });
});
