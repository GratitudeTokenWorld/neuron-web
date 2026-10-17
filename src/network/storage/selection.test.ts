import { describe, it, expect } from 'vitest';
import type { StorageProviderState } from '../../engine/content/provider-ledger';
import { selectionCandidates, pickAcrossRegions, fallbackAddrs, declaredDomain } from './selection';

const P = (pub: string, o: Partial<StorageProviderState> = {}): StorageProviderState =>
  ({ pub, deviceId: '', capacityGB: 10, score: 1, ...o }) as StorageProviderState;

/** A seeded PRNG, so a "never" assertion is checked over many draws rather than one. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('selectionCandidates', () => {
  const all = [
    P('mine', { deviceId: 'local' }),
    P('live', { deviceId: 'a' }),
    P('lapsed', { deviceId: 'b' }),
    P('legacy'),                                  // no deviceId: elsewhere
  ];
  const isLive = (pub: string) => pub !== 'lapsed';

  it('excludes this device and lapsed leases', () => {
    const c = selectionCandidates(all, { localDeviceId: 'local', now: 0, inWarmup: false, isLive });
    expect(c.map(p => p.pub)).toEqual(['live', 'legacy']);
  });

  it('skips only the lease filter during warm-up — never the own-device filter', () => {
    const c = selectionCandidates(all, { localDeviceId: 'local', now: 0, inWarmup: true, isLive });
    expect(c.map(p => p.pub)).toEqual(['live', 'lapsed', 'legacy']);
  });
});

describe('pickAcrossRegions', () => {
  it('never offers two keys on one declared device (one failure domain)', () => {
    const fleet = [
      P('a1', { deviceId: 'box-a', countryCode: 'X' }),
      P('a2', { deviceId: 'box-a', countryCode: 'Y' }),   // same machine, other region
      P('a3', { deviceId: 'box-a', countryCode: 'X' }),
      P('b1', { deviceId: 'box-b', countryCode: 'X' }),
    ];
    for (let seed = 0; seed < 200; seed++) {
      const picked = pickAcrossRegions(fleet, 4, prng(seed));
      const domains = picked.map(declaredDomain);
      expect(new Set(domains).size).toBe(domains.length);
      expect(picked).toHaveLength(2);
    }
  });

  it('treats providers without a deviceId as distinct domains', () => {
    const fleet = [P('l1'), P('l2'), P('l3')];
    expect(pickAcrossRegions(fleet, 3, prng(1))).toHaveLength(3);
  });

  it('never returns more than asked, and nothing from nothing', () => {
    const fleet = [P('a', { deviceId: 'a' }), P('b', { deviceId: 'b' }), P('c', { deviceId: 'c' })];
    expect(pickAcrossRegions(fleet, 2, prng(2))).toHaveLength(2);
    expect(pickAcrossRegions([], 5)).toEqual([]);
  });

  it('spreads across regions before doubling up in one', () => {
    const fleet = [
      P('x1', { deviceId: 'x1', countryCode: 'X', capacityGB: 100 }),
      P('x2', { deviceId: 'x2', countryCode: 'X', capacityGB: 100 }),
      P('y1', { deviceId: 'y1', countryCode: 'Y', capacityGB: 1 }),
    ];
    for (let seed = 0; seed < 50; seed++) {
      const regions = pickAcrossRegions(fleet, 2, prng(seed)).map(p => p.countryCode);
      expect(regions.sort()).toEqual(['X', 'Y']);
    }
  });
});

describe('fallbackAddrs', () => {
  const fleet = [
    P('mine', { deviceId: 'local', smokeAddr: 'smoke://mine' }),
    P('other', { deviceId: 'b', smokeAddr: 'smoke://other' }),
    P('legacy', { smokeAddr: 'smoke://legacy' }),
    P('silent', { deviceId: 'c' }),               // no address
  ];

  it('offers confirmed holders plus every other device\'s provider, deduplicated', () => {
    expect(fallbackAddrs(new Set(['smoke://other', 'smoke://h']), fleet, 'local'))
      .toEqual(['smoke://other', 'smoke://h', 'smoke://legacy']);
  });

  it('never offers this device or the excluded uploader address', () => {
    const out = fallbackAddrs(new Set(['smoke://up']), fleet, 'local', 'smoke://up');
    expect(out).not.toContain('smoke://mine');
    expect(out).not.toContain('smoke://up');
  });
});
