import { describe, it, expect, vi, afterEach } from 'vitest';
import { publicKeyFromPrivate } from '../../engine/core/keys';
import { deviceGroupKey } from './device';

afterEach(() => vi.unstubAllGlobals());

describe('this device\'s backing key', () => {
  it('is made once and stays the same, so every account served from here names one group', () => {
    const kept = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } });
    const key = deviceGroupKey()!;
    expect(key.pub).toBe(publicKeyFromPrivate(key.priv));
    expect(deviceGroupKey()).toEqual(key);
    kept.clear();                                            // another device
    expect(deviceGroupKey()!.pub).not.toBe(key.pub);
  });

  it('without storage, or with a damaged entry, names no group', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); } });
    expect(deviceGroupKey()).toBeUndefined();
    vi.stubGlobal('localStorage', { getItem: () => 'not a key', setItem: () => {} });
    expect(deviceGroupKey()).toBeUndefined();
  });
});
