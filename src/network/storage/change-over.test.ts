import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { ChangeOver, isChanging, type ChangeOverDeps } from './change-over';
import type { TrackedCid } from './types';

/** Who changes over, when, and what is left when it does not work out. Between complete devices: slices-devices.test.ts. */
const T0 = 1_800_000_000_000, DAY = STORAGE_EPOCH_MS;
const pubs = (n: number) => new Set(Array.from({ length: n }, (_, i) => `h${i}`));
const file = (over: Partial<TrackedCid> = {}): TrackedCid => ({ ownerPub: 'me', confirmedProviders: pubs(10), additionalCids: ['p0', 'p1'], lastDistributed: 0, listed: { holders: [], standIns: ['s0'], at: 1 }, ...over });
const slices = () => ({ lists: [], numbers: new Map<string, number>() });

function setup(files: Record<string, TrackedCid>, here = new Set<string>(), fetchable = true) {
  const tracked = new Map(Object.entries(files)), changed: string[] = [], fetched: string[] = [];
  const deps: ChangeOverDeps = {
    tracked, changed: cid => { changed.push(cid); },
    slices: { name: async (_, t) => { t.slices = slices(); return true; } },
    store: { hasLocalBlock: async c => here.has(c), bringBack: async (_, c) => { fetched.push(c); return fetchable ? new Uint8Array(1) : undefined; } },
  };
  return { c: new ChangeOver(deps), tracked, changed, fetched };
}

describe('a file changes over', () => {
  beforeEach(() => { for (const m of ['log', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('the owner fetches what it has not, its old holders are written down, and nobody counts until the new form is given out', async () => {
    const t = file(), x = setup({ a: t }, new Set(['p0']));
    await x.c.start('a', t, T0);
    expect([x.fetched, x.changed, t.confirmedProviders.size, !!t.slices]).toEqual([['a', 'p1'], ['a'], 0, true]);
    expect(t.was).toEqual({ holders: [...pubs(10)], standIns: ['s0'], since: T0 });
    expect(isChanging(t)).toBe(true);
    t.slices!.placed = true;
    expect(isChanging(t)).toBe(false);
  });

  it('back to whole copies it counts again with ten', async () => {
    const t = file({ slices: { ...slices(), placed: true } }), x = setup({ a: t });
    await x.c.start('a', t, T0);
    expect([t.slices, isChanging(t)]).toEqual([undefined, true]);
    for (const p of pubs(9)) t.confirmedProviders.add(p);
    expect(isChanging(t)).toBe(true);
    expect(x.c.giveUp('a', t, T0 + 9 * DAY)).toBe(false);
    t.confirmedProviders.add('h9');
    expect(isChanging(t)).toBe(false);
  });

  it('one at a time, and the same one not again within a week', async () => {
    const a = file(), b = file(), x = setup({ a, b });
    await Promise.all([x.c.start('a', a, T0), x.c.start('b', b, T0)]);
    expect(x.changed).toEqual(['a']);
    await x.c.start('b', b, T0 + DAY);
    expect(x.changed).toEqual(['a']);                     // it is still under way
    a.slices!.placed = true;
    await x.c.start('b', b, T0 + DAY);
    expect(x.changed).toEqual(['a', 'b']);
    b.slices!.placed = true;
    expect([x.c.may('a', T0 + 7 * DAY - 1), x.c.may('a', T0 + 7 * DAY)]).toEqual([false, true]);
  });

  it('what cannot be fetched, or is deleted meanwhile, stays as it is', async () => {
    const t = file(), x = setup({ a: t }, new Set(), false);
    await x.c.start('a', t, T0);
    expect([t.confirmedProviders.size, t.slices, t.was, x.changed]).toEqual([10, undefined, undefined, []]);
    const u = file(), y = setup({ a: u }), going = y.c.start('a', u, T0);
    y.tracked.delete('a');
    await going;
    expect([u.confirmedProviders.size, u.was, y.changed]).toEqual([10, undefined, []]);
  });

  it('after a day without fifty the whole copies count again', async () => {
    const t = file(), x = setup({ a: t });
    await x.c.start('a', t, T0);
    t.confirmedProviders.add('new');
    expect(x.c.giveUp('a', t, T0 + DAY - 1)).toBe(false);
    expect(x.c.giveUp('a', t, T0 + DAY)).toBe(true);
    expect([[...t.confirmedProviders], t.slices, t.was]).toEqual([[...pubs(10)], undefined, undefined]);
  });
});
