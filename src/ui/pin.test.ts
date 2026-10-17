import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fake = vi.hoisted(() => ({
  toasts: [] as Array<[string, string]>,
  lockout: { locked: false, remainingMs: 0 },
  blob: null as Record<string, unknown> | null,
}));
vi.mock('./state', () => ({
  node: { net: { loadKeyBlob: async () => fake.blob, findKeyBlobByUsername: async () => fake.blob, running: false }, localKeys: new Map() },
}));
vi.mock('./wallet', () => ({ saveWallet: () => {} }));
vi.mock('./dom', () => ({ toast: (m: string, t: string) => { fake.toasts.push([m, t]); } }));
vi.mock('../core/crypto', () => ({ signData: async () => 'sig' }));
vi.mock('../core/pin-crypto', () => ({
  checkPinLockout: async () => fake.lockout,
  decryptWithPinKey: async () => null, derivePinRawBits: async () => new Uint8Array(32),
  getBackoffMs: () => 0, lockoutPayload: () => '', recordPinFailure: async () => ({ failedAttempts: 1, lockedUntil: 0 }),
  recordPinSuccess: async () => {},
}));

import type { AccountWithKeys } from '../core/account';
import { cachePinKey, clearPinCache, getCachedPinKey, getCachedPinRawBits, requirePin } from './pin.js';

const KEY = { type: 'secret' } as unknown as CryptoKey;
const BITS = new Uint8Array([1, 2, 3]);
const TTL = 5 * 60 * 1000;
const T0 = 1_700_000_000_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  clearPinCache();
  fake.toasts = []; fake.lockout = { locked: false, remainingMs: 0 }; fake.blob = null;
});
afterEach(() => { vi.useRealTimers(); });

describe('PIN session cache — expiry', () => {
  it('holds the key and raw bits for exactly the TTL', () => {
    cachePinKey('a', KEY, BITS);
    vi.setSystemTime(T0 + TTL);          // expiry is inclusive
    expect(getCachedPinKey('a')).toBe(KEY);
    expect(getCachedPinRawBits('a')).toBe(BITS);
    vi.setSystemTime(T0 + TTL + 1);
    expect(getCachedPinKey('a')).toBeNull();
    expect(getCachedPinRawBits('a')).toBeNull();
  });

  it('reading does NOT extend the session: the TTL runs from the PIN entry, not the last use', () => {
    cachePinKey('a', KEY);
    vi.setSystemTime(T0 + TTL - 1);
    expect(getCachedPinKey('a')).toBe(KEY);
    vi.setSystemTime(T0 + TTL + 1);
    expect(getCachedPinKey('a')).toBeNull();
  });

  it('an expired entry is deleted on read, so a later clock rollback cannot revive it', () => {
    cachePinKey('a', KEY);
    vi.setSystemTime(T0 + TTL + 1);
    expect(getCachedPinKey('a')).toBeNull();
    vi.setSystemTime(T0);
    expect(getCachedPinKey('a')).toBeNull();
  });

  it('re-entering the PIN restarts the TTL', () => {
    cachePinKey('a', KEY);
    vi.setSystemTime(T0 + TTL - 10);
    cachePinKey('a', KEY);
    vi.setSystemTime(T0 + 2 * TTL - 20);
    expect(getCachedPinKey('a')).toBe(KEY);
  });

  it('raw bits are absent (null) when only the key was cached', () => {
    cachePinKey('a', KEY);
    expect(getCachedPinRawBits('a')).toBeNull();
  });
});

describe('PIN session cache — clearing', () => {
  it('clearPinCache(pub) forgets only that account (account delete)', () => {
    cachePinKey('a', KEY); cachePinKey('b', KEY);
    clearPinCache('a');
    expect(getCachedPinKey('a')).toBeNull();
    expect(getCachedPinKey('b')).toBe(KEY);
  });
  it('clearPinCache() forgets every account (device wipe / network reset)', () => {
    cachePinKey('a', KEY); cachePinKey('b', KEY);
    clearPinCache();
    expect(getCachedPinKey('a')).toBeNull();
    expect(getCachedPinKey('b')).toBeNull();
  });
});

describe('requirePin decisions (no dialog reached)', () => {
  const acc = (over: Record<string, unknown> = {}) =>
    ({ pub: 'a', username: 'alice', pinSalt: 'c2FsdA==', pinVerifier: 'v', ...over }) as unknown as AccountWithKeys;

  it('a legacy account with no PIN material anywhere passes without a prompt', async () => {
    expect(await requirePin(acc({ pinSalt: undefined, pinVerifier: undefined }))).toBe(true);
  });

  it('a cached session passes without a prompt — and stops passing once the TTL lapses', async () => {
    cachePinKey('a', KEY);
    expect(await requirePin(acc())).toBe(true);
    vi.setSystemTime(T0 + TTL + 1);
    fake.lockout = { locked: true, remainingMs: 1000 };   // so the call returns instead of opening the dialog
    expect(await requirePin(acc())).toBe(false);
  });

  it('a locked account is refused with the remaining time rounded up', async () => {
    fake.lockout = { locked: true, remainingMs: 64_001 };
    expect(await requirePin(acc())).toBe(false);
    expect(fake.toasts).toEqual([['PIN locked - try again in 1m 5s', 'error']]);
  });

  it('an older wallet missing the PIN fields picks them up from the key blob, then enforces them', async () => {
    fake.blob = { pinSalt: 'c2FsdA==', pinVerifier: 'v' };
    fake.lockout = { locked: true, remainingMs: 5_000 };
    const a = acc({ pinSalt: undefined, pinVerifier: undefined });
    expect(await requirePin(a)).toBe(false);
    expect((a as unknown as { pinSalt: string }).pinSalt).toBe('c2FsdA==');
  });
});
