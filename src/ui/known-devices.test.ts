import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isKnownDevice, knowDevice, unknownDevices } from './known-devices';

let kept: Record<string, string>;
beforeEach(() => {
  kept = {};
  vi.stubGlobal('localStorage', { getItem: (k: string) => kept[k] ?? null, setItem: (k: string, v: string) => { kept[k] = v; } });
  return () => vi.unstubAllGlobals();
});
const d = (pub: string, revoked = false) => ({ pub, revoked });

describe('devices added somewhere else', () => {
  it('asks about one nobody here approved, until its person says it is theirs', () => {
    const all = [d('stranger'), d('approved'), d('here'), d('cut', true)], ask = () => unknownDevices(all, p => p === 'here').map(x => x.pub);
    knowDevice('approved');
    expect(ask()).toEqual(['stranger']);
    knowDevice('stranger');
    expect(ask()).toEqual([]);
  });
  it('asks again rather than not at all when its memory is damaged or full', () => {
    for (const bad of ['{', '{}', 'null', '[1,{}]']) { kept.neuronchain_known_devices = bad; expect(isKnownDevice('a')).toBe(false); knowDevice('a'); expect(isKnownDevice('a')).toBe(true); }
    for (let i = 0; i < 300; i++) knowDevice(`p${i}`);
    expect([JSON.parse(kept.neuronchain_known_devices!).length, isKnownDevice('p0'), isKnownDevice('p299')]).toEqual([256, false, true]);
  });
});
