import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ lock: { locked: false, remainingMs: 0 }, failures: 0, lockedFor: 0, right: '4821' }));
vi.mock('../core/pin-crypto', () => ({
  checkPinLockout: async () => fake.lock,
  recordPinFailure: async () => ({ failedAttempts: ++fake.failures, lockedUntil: fake.lockedFor ? Date.now() + fake.lockedFor : 0 }),
  recordPinSuccess: async () => { fake.failures = 0; },
}));
vi.mock('../core/face-store', () => ({ openBlobPin: async (_b: unknown, pin: string) => pin === fake.right ? PIN : null }));

import type { PinFactor } from '../core/pin-crypto.js';
import { PIN_OPEN_MS, Pins } from './pins.js';
import { testNode } from './test-device.js';
import type { Wallet, WalletAccount } from './wallet.js';

const PIN = { salt: 's', key: {}, rawBits: new Uint8Array(32) } as unknown as PinFactor;
const T0 = 1_700_000_000_000;
let acc: WalletAccount, saves: number, node: ReturnType<typeof testNode>, pins: Pins;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  Object.assign(fake, { lock: { locked: false, remainingMs: 0 }, failures: 0, lockedFor: 0 });
  acc = { pub: 'a', username: 'ana', pinSalt: 's', pinVerifier: 'v' } as WalletAccount;
  saves = 0; node = testNode();
  pins = new Pins({ get: () => acc, save: async () => { saves++; } } as unknown as Wallet, node);
});
afterEach(() => { vi.useRealTimers(); });

describe('how long a PIN counts', () => {
  it('five minutes from when it was entered, not from its last use', () => {
    pins.keep('a', PIN);
    vi.setSystemTime(T0 + PIN_OPEN_MS);
    expect(pins.current('a')?.rawBits).toBe(PIN.rawBits);
    vi.setSystemTime(T0 + PIN_OPEN_MS + 1);
    expect(pins.current('a')).toBeNull();
    vi.setSystemTime(T0);                       // a clock set back does not revive it
    expect(pins.current('a')).toBeNull();
  });

  it('is forgotten for one account, or for all', () => {
    pins.keep('a', PIN); pins.keep('b', PIN);
    pins.forget('a');
    expect([pins.current('a'), !!pins.current('b')]).toEqual([null, true]);
    pins.forget();
    expect(pins.current('b')).toBeNull();
  });
});

describe('asking for it', () => {
  it('needed, then open once it was right', async () => {
    expect(await pins.state('a')).toEqual({ is: 'needed' });
    await expect(pins.require('a')).rejects.toMatchObject({ code: 'PIN_REQUIRED' });
    await pins.unlock('a', '4821');
    expect(await pins.state('a')).toEqual({ is: 'open' });
    await pins.require('a');
  });

  it('a wrong one is counted, and says when the next may be tried', async () => {
    await expect(pins.unlock('a', '0000')).rejects.toMatchObject({ code: 'WRONG_PIN', retryAfterMs: undefined });
    fake.lockedFor = 30_000;
    await expect(pins.unlock('a', '0000')).rejects.toMatchObject({ code: 'WRONG_PIN', retryAfterMs: 30_000 });
    expect(fake.failures).toBe(2);
    expect(pins.current('a')).toBeNull();
  });

  it('while it is locked, not even the right one is tried', async () => {
    fake.lock = { locked: true, remainingMs: 64_001 };
    expect(await pins.state('a')).toEqual({ is: 'locked', retryAfterMs: 64_001 });
    await expect(pins.unlock('a', '4821')).rejects.toMatchObject({ code: 'WRONG_PIN', retryAfterMs: 64_001 });
    await expect(pins.require('a')).rejects.toMatchObject({ code: 'PIN_REQUIRED', retryAfterMs: 64_001 });
    expect(pins.current('a')).toBeNull();
  });

  it('an entry without its PIN fields gets them from the sealed record, and then enforces them', async () => {
    acc = { ...acc, pinSalt: undefined, pinVerifier: undefined } as WalletAccount;
    expect(await pins.state('a')).toEqual({ is: 'none' });
    node.kept.blobs.set('a', { pub: 'a', username: 'ana', pinSalt: 's2', pinVerifier: 'v2' });
    expect(await pins.state('a')).toEqual({ is: 'needed' });
    expect(acc.pinVerifier).toBe('v2');
    expect(saves).toBe(1);
  });
});
