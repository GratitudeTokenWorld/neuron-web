import { describe, expect, it, vi } from 'vitest';
import { world } from './test-world';
import { nextOffer, OfferGrowth } from './offer-growth';
import type { Room } from './room';

describe('an offer that grows by itself', () => {
  it('doubles when it is four fifths full, never past the limit, in few steps', () => {
    expect([nextOffer(15, 11.9, 50), nextOffer(15, 12, 50), nextOffer(50, 50, 50), nextOffer(60, 60, 50)]).toEqual([undefined, 30, undefined, undefined]);
    const steps = (from: number, limit: number) => { const out = []; for (let gb: number | undefined = from; (gb = nextOffer(gb, gb, limit)) !== undefined;) out.push(gb); return out; };
    expect(steps(15, 50)).toEqual([30, 50]);
    expect(steps(15, 35)).toEqual([35]);                 // no block for the last few
    expect(steps(15, 1_000)).toEqual([30, 60, 120, 240, 480, 1_000]);
    expect(steps(0.5, 2)).toEqual([1, 2]);
  });

  it('stays as it is for figures that are none', () => {
    for (const [o, u, l] of [[0, 0, 50], [NaN, 10, 50], [10, NaN, 50], [10, 10, NaN], [-5, 10, 50]] as const) expect(nextOffer(o, u, l)).toBeUndefined();
  });

  it('keeps the limit for the account it was set for, and forgets it', () => {
    const disk = new Map<string, string>(), g = new OfferGrowth(() => ({ get: k => disk.get(k) ?? null, set: (k, v) => { disk.set(k, v); } }));
    g.set('a', 50);
    expect([g.limitOf('a'), g.limitOf('b'), g.limitOf(undefined)]).toEqual([50, undefined, undefined]);
    g.set('b', undefined);
    expect(g.limitOf('a')).toBe(50);
    g.set('a', undefined);
    expect(g.limitOf('a')).toBeUndefined();
    disk.set('neuronchain_offer_grows', 'a lots');
    expect(g.limitOf('a')).toBeUndefined();
    expect(new OfferGrowth(() => { throw new Error('no storage here'); }).limitOf('a')).toBeUndefined();
  });
});

describe('on a device', () => {
  it('it grows by what is kept here, not while it leaves or is paused; a full disk ends it', async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); } });
    const w = await world(2), [d] = w.others, { sm } = d!, room = (sm as unknown as { room: Room }).room, GB = 1024 ** 3;
    let used = 9 * GB;                                                   // of the 10 it offers
    vi.spyOn(room, 'usedBytes').mockImplementation(async () => used);
    expect(await sm.outgrown()).toBeUndefined();                         // nobody allowed it
    sm.growth.set(d!.pub, 50);
    expect(await sm.outgrown()).toEqual({ pub: d!.pub, capacityGB: 20 });
    used = 7 * GB;
    expect(await sm.outgrown()).toBeUndefined();
    used = 9 * GB;
    sm.leaveAs(d!.pub, true);
    expect(await sm.outgrown()).toBeUndefined();
    sm.leaveAs(d!.pub, false);
    sm.setPaused('full');
    expect(await sm.outgrown()).toBeUndefined();
    sm.setPaused(undefined);
    expect(await sm.outgrown()).toBeDefined();
    d!.store.onDiskFull!();
    await vi.waitFor(async () => { expect([await sm.outgrown(), sm.growth.limitOf(d!.pub)]).toEqual([undefined, undefined]); });   // filler is asked to give way first
  }, 60_000);
});
