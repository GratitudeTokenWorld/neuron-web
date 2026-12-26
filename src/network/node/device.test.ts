import { describe, it, expect, vi, afterEach } from 'vitest';
import { publicKeyFromPrivate } from '../../engine/core/keys';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { deviceGroupKey } from './device';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function storage() {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } });
  return kept;
}

describe('this device\'s backing key', () => {
  it('stays the same for a storage epoch, so every account served from here names one group', () => {
    const kept = storage();
    const key = deviceGroupKey()!;
    expect(key.pub).toBe(publicKeyFromPrivate(key.priv));
    expect(deviceGroupKey()).toEqual(key);
    kept.clear();                                            // another device
    expect(deviceGroupKey()!.pub).not.toBe(key.pub);
  });

  it('is renewed after an epoch, or when the clock went back: a copy someone took stops being this device\'s', () => {
    storage();
    vi.useFakeTimers({ now: 1_900_000_000_000 });
    const key = deviceGroupKey()!;
    vi.setSystemTime(Date.now() + STORAGE_EPOCH_MS - 1);
    expect(deviceGroupKey()).toEqual(key);
    vi.setSystemTime(Date.now() + 1);
    const next = deviceGroupKey()!;
    expect(next.pub).not.toBe(key.pub);
    expect(deviceGroupKey()).toEqual(next);
    vi.setSystemTime(Date.now() - 1);
    expect(deviceGroupKey()!.pub).not.toBe(next.pub);
  });

  it('without storage, or with a damaged entry, names no group', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); } });
    expect(deviceGroupKey()).toBeUndefined();
    const kept = storage();
    deviceGroupKey();
    kept.set('neuronchain_device_group', 'not a key');
    expect(deviceGroupKey()).toBeUndefined();
  });
});
