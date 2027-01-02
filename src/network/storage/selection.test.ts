import { describe, it, expect } from 'vitest';
import type { StorageProviderState } from '../../engine/content/provider-ledger';
import { km, network } from '../../engine/sim/placement';
import { selectionCandidates, pickSpread, fallbackAddrs } from './selection';

const P = (pub: string, o: Partial<StorageProviderState> = {}): StorageProviderState =>
  ({ pub, deviceId: '', capacityGB: 10, lastActualStoredBytes: 0, score: 1, ...o }) as StorageProviderState;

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

describe('pickSpread', () => {
  it('offers one proven device or person once, in whatever regions its keys say they are', () => {
    const fleet = [P('a1', { countryCode: 'X' }), P('a2', { countryCode: 'Y' }), P('a3', { countryCode: 'X' }), P('b1', { countryCode: 'X' })];
    for (let seed = 0; seed < 200; seed++) {
      const picked = pickSpread(fleet, 4, prng(seed), { domainOf: pub => pub[0] });
      expect(picked.map(p => p.pub[0]).sort()).toEqual(['a', 'b']);
    }
  });

  it('a copied device id keeps nobody out: whoever holds a file already, and names another\'s device, blocks only itself (S66)', () => {
    const copier = P('copier', { deviceId: 'box-a' }), owner = P('owner', { deviceId: 'box-a' });
    for (let seed = 0; seed < 50; seed++) {
      expect(pickSpread([copier, owner], 2, prng(seed))).toHaveLength(2);
      expect(pickSpread([owner], 1, prng(seed), { used: ['copier'], near: [copier] })).toEqual([owner]);
    }
  });

  it('never returns more than asked, and nothing from nothing', () => {
    const fleet = [P('a', { deviceId: 'a' }), P('b', { deviceId: 'b' }), P('c', { deviceId: 'c' })];
    expect(pickSpread(fleet, 2, prng(2))).toHaveLength(2);
    expect(pickSpread([], 5)).toEqual([]);
  });

  const at = (pub: string, countryCode: string | undefined, o: Partial<StorageProviderState> = {}) => P(pub, { deviceId: pub, countryCode, ...o });
  /** How often each was picked in 300 draws of `count`. */
  const tally = (fleet: StorageProviderState[], count: number, o: Parameters<typeof pickSpread>[3] = {}) => {
    const n = new Map(fleet.map(p => [p.pub, 0]));
    for (let seed = 0; seed < 300; seed++) for (const p of pickSpread(fleet, count, prng(seed), o)) n.set(p.pub, n.get(p.pub)! + 1);
    return Object.fromEntries(n);
  };

  it('puts copies far apart: neighbours in different time zones are not far, another continent is', () => {
    const fleet = [at('paris', 'Europe/Paris'), at('berlin', 'Europe/Berlin'), at('rome', 'Europe/Rome'), at('sydney', 'Australia/Sydney')];
    for (let seed = 0; seed < 100; seed++) expect(pickSpread(fleet, 2, prng(seed)).map(p => p.pub)).toContain('sydney');
  });

  it('a repair looks at where the copies are that are left', () => {
    const fleet = [at('paris', 'Europe/Paris'), at('tokyo', 'Asia/Tokyo')];
    expect(tally(fleet, 1, { near: [{ countryCode: 'Europe/London' }] })).toEqual({ paris: 0, tokyo: 300 });
    expect(tally(fleet, 1, { near: [{ countryCode: 'Asia/Seoul' }] })).toEqual({ paris: 300, tokyo: 0 });
  });

  it('by free space where distance does not decide: what is full counts as full, and a claim counts to 1 TB', () => {
    const GB = 1024 ** 3;
    const n = tally([at('full', 'Europe/Paris', { capacityGB: 500, lastActualStoredBytes: 499 * GB }), at('free', 'Europe/Paris', { capacityGB: 100 })], 1);
    expect(n.free!).toBeGreaterThan(280);
    const big = tally([at('boast', 'Europe/Paris', { capacityGB: 1e9 }), at('server', 'Europe/Paris', { capacityGB: 1_000 })], 1);
    expect(Math.min(big.boast!, big.server!)).toBeGreaterThan(110);
  });

  it('one person counts for 1 TB, however many devices they have, and those share it by what is free on each', () => {
    const many = Array.from({ length: 20 }, (_, i) => P(`m${i}`, { deviceId: `m${i}`, capacityGB: i === 0 ? 1_000 : 500 }));
    const fleet = [...many, P('other', { deviceId: 'o', capacityGB: 1_000 })], n = new Map(fleet.map(p => [p.pub, 0]));
    const domainOf = (pub: string) => (pub.startsWith('m') ? 'one person' : pub), rand = prng(7);
    for (let i = 0; i < 4_000; i++) for (const p of pickSpread(fleet, 1, rand, { domainOf })) n.set(p.pub, n.get(p.pub)! + 1);
    expect(n.get('other')! / 4_000).toBeCloseTo(0.5, 1);
    expect(n.get('m0')! / 2_000).toBeGreaterThan(1.4 / 21);
    expect(n.get('m0')! / 2_000).toBeLessThan(2.7 / 21);
  });

  const GB = 1024 ** 3, got = (g: Record<string, number>) => ({ gotOf: (pub: string) => (g[pub] ?? 0) * GB });

  it('first in, first out: of those far enough apart, the one that got least lately for its free space', () => {
    const near = [{ countryCode: 'Europe/London' }], two = [at('seoul', 'Asia/Seoul', { capacityGB: 100 }), at('tokyo', 'Asia/Tokyo', { capacityGB: 100 })];
    expect(tally(two, 1, { near }).seoul!).toBeLessThan(20);                            // Tokyo is a little farther
    expect(tally(two, 1, { near, ...got({ tokyo: 10 }) }).seoul!).toBeGreaterThan(280);
    expect(tally(two, 1, { near, ...got({ tokyo: 4 }) }).seoul!).toBeLessThan(20);      // a few files move nobody
    // The same 10 GB are much for a phone and little for a server.
    const sizes = [at('phone', 'Asia/Tokyo', { capacityGB: 60 }), at('server', 'Asia/Seoul', { capacityGB: 900 })];
    expect(tally(sizes, 1, { near, ...got({ phone: 10, server: 10 }) }).server!).toBeGreaterThan(290);
  });

  it('an offer is believed in steps: 12.5 GB, and four times what was shown to be kept', () => {
    const shown = (g: Record<string, number>) => ({ shownOf: (pub: string) => (g[pub] ?? 0) * GB });
    const boast = at('boast', 'Europe/Paris', { capacityGB: 10_000 }), small = at('small', 'Europe/Paris', { capacityGB: 12.5 });
    const even = tally([boast, small], 1, shown({}));
    expect(Math.min(even.boast!, even.small!)).toBeGreaterThan(110);
    // What it was shown to keep opens the next step, and 1 GB shown is no terabyte.
    const proven = at('proven', 'Europe/Paris', { capacityGB: 1_000, lastActualStoredBytes: 100 * GB });
    expect(tally([proven, small], 1, shown({ proven: 100 })).proven!).toBeGreaterThan(280);
    expect(tally([at('one', 'Europe/Paris', { capacityGB: 10_000 }), proven], 1, shown({ one: 1, proven: 100 })).proven!).toBeGreaterThan(270);
    // It says it keeps nothing, and was shown to keep 12.5 GB of a believed 62.5: those are used.
    expect(tally([at('hides', 'Europe/Paris', { capacityGB: 62.5 }), at('b', 'Europe/Paris', { capacityGB: 50, lastActualStoredBytes: 0 })], 1, shown({ hides: 12.5, b: 50 })).hides!).toBeGreaterThan(110);
    // Its own files, and one owner's past the first gigabyte, are never shown: they do not fill the first step.
    const own = tally([at('own', 'Europe/Paris', { capacityGB: 1_000, lastActualStoredBytes: 60 * GB }), small], 1, shown({}));
    expect(Math.min(own.own!, own.small!)).toBeGreaterThan(110);
    // It got its first step and nothing was shown yet: behind the others, but before one that is full, and taken when there is nobody else.
    const waits = at('waits', 'Europe/Paris', { capacityGB: 1_000, lastActualStoredBytes: 12.5 * GB }), o = { ...shown({}), ...got({ waits: 13 }) };
    expect(tally([waits, small], 1, o).small!).toBeGreaterThan(290);
    expect(tally([waits, at('full', 'Europe/Paris', { capacityGB: 12.5, lastActualStoredBytes: 12.5 * GB })], 1, { ...o, ...got({ waits: 13, full: 13 }) }).waits!).toBeGreaterThan(280);
    expect(pickSpread([waits, small], 2, prng(1), o)).toHaveLength(2);
  });

  it('many devices of one person are one first step', () => {
    const many = Array.from({ length: 20 }, (_, i) => at(`m${i}`, 'Europe/Paris', { capacityGB: 500 })), n = tally([...many, at('other', 'Europe/Paris', { capacityGB: 12.5 })], 1,
      { domainOf: pub => (pub === 'other' ? pub : 'one person'), shownOf: () => 0 });
    expect(n.other!).toBeGreaterThan(110);
  });

  it('distance comes first: whoever got nothing does not take a copy next to another', () => {
    const fleet = [at('paris', 'Europe/Paris'), at('tokyo', 'Asia/Tokyo')];
    expect(tally(fleet, 1, { near: [{ countryCode: 'Europe/London' }], ...got({ tokyo: 9 }) })).toEqual({ paris: 0, tokyo: 300 });
  });

  it('what one device got counts for all its person\'s devices: a new one is not first in line', () => {
    const fleet = [at('old', 'Asia/Tokyo'), at('new', 'Asia/Tokyo'), at('other', 'Asia/Seoul', { capacityGB: 20 })];
    const n = tally(fleet, 1, { near: [{ countryCode: 'Europe/London' }], domainOf: pub => (pub === 'other' ? 'other' : 'one'), ...got({ old: 5 }) });
    expect(n.other!).toBeGreaterThan(290);
  });

  it('one that tells no place is asked, but a crowd of them does not get the places its number would bring', () => {
    const quiet = Array.from({ length: 20 }, (_, i) => at(`q${i}`, undefined));
    const fleet = [...quiet, at('london', 'Europe/London'), at('tokyo', 'Asia/Tokyo'), at('lima', 'America/Lima')];
    const n = tally(fleet, 3, { near: [{ countryCode: 'Europe/London' }] });
    const share = quiet.reduce((a, q) => a + n[q.pub]!, 0) / 900;
    expect(share).toBeLessThan(0.55);      // of the devices they are 87 %
    expect(share).toBeGreaterThan(0.1);
    expect(pickSpread(quiet, 10, prng(1))).toHaveLength(10);
  });

  it('fills a modelled network as measured (sim/placement.ts → spread)', () => {
    const rand = prng(7), ds = network(400, rand);
    const fleet = ds.map((d, i) => at(`d${i}`, d.place.zone, { capacityGB: d.offered }));
    let apart = 0, mostlyOne = 0;
    for (let f = 0; f < 300; f++) {
      const got = pickSpread(fleet, 10, rand).map(p => ds[Number(p.pub.slice(1))]!);
      apart += got.reduce((a, d) => a + Math.min(...got.filter(x => x !== d).map(x => km(x, d))), 0) / 10;
      const areas = new Map<string, number>();
      for (const d of got) areas.set(d.place.area, (areas.get(d.place.area) ?? 0) + 1);
      if (Math.max(...areas.values()) > 5) mostlyOne++;
    }
    expect(apart / 300).toBeGreaterThan(3_300);
    expect(mostlyOne).toBe(0);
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
