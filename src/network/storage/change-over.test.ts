import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { beforeFromRecord, beforeRecord, ChangeOver, isChanging, type ChangeOverDeps } from './change-over';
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
    store: { mended: async (_, c) => { if (!here.has(c)) fetched.push(c); return here.has(c) || fetchable ? new Uint8Array(1) : undefined; } },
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
    const was = { ...slices(), placed: true }, t = file({ slices: was }), x = setup({ a: t });
    await x.c.start('a', t, T0);
    expect([t.slices, t.was!.slices, isChanging(t)]).toEqual([undefined, was, true]);
    expect(beforeFromRecord(structuredClone(beforeRecord(t.was)))).toEqual(t.was);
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
    x.c.look(T0 + DAY);
    await x.c.start('b', b, T0 + DAY);
    expect(x.changed).toEqual(['a', 'b']);
    b.slices!.placed = true;
    x.c.look(T0 + 2 * DAY);
    expect([x.c.may('a', a, T0 + 7 * DAY - 1), x.c.may('a', a, T0 + 7 * DAY)]).toEqual([false, true]);
  });

  it('going back waits for no other file and no week: the one with the fewest slices left first', async () => {
    const stuck = file({ was: { holders: [], standIns: [], since: T0 }, confirmedProviders: pubs(3) }), late = () => file({ slices: { ...slices(), placed: true }, changedAt: T0 }), files = { stuck, a: late(), b: late(), c: late() }, x = setup(files);
    const pass = async (now: number) => { x.c.look(now); await new Promise(r => setTimeout(r, 0)); for (const [cid, n] of [['a', 28], ['b', 12], ['c', 20]] as const) if (files[cid].slices) x.c.shouldGoBack(cid, n); };
    for (let i = 0; i < 4; i++) await pass(T0 + 1_000 + i);
    expect(x.changed).toEqual(['b', 'c', 'a']);
    // Files go over to slices again once a day has passed, whatever is still on its way back.
    const old = file();
    expect(x.c.may('old', old, T0 + 2_000)).toBe(false);
    x.c.look(T0 + 2 * DAY);
    expect(x.c.may('old', old, T0 + 2 * DAY)).toBe(true);
  });

  it('with nobody else to ask, a few whole copies count after a day, and a single one never does', async () => {
    const t = file({ slices: { ...slices(), placed: true } }), x = setup({ a: t });
    await x.c.start('a', t, T0);
    x.c.settle('a', t, 4, T0 + DAY - 1);
    x.c.settle('a', t, 1, T0 + 9 * DAY);
    expect(isChanging(t)).toBe(true);
    x.c.settle('a', t, 2, T0 + DAY);
    expect([isChanging(t), x.changed.length, beforeRecord(t.was)!.settled]).toEqual([false, 2, true]);
  });

  it('what cannot be fetched, or is deleted meanwhile, stays as it is', async () => {
    const t = file(), x = setup({ a: t }, new Set(), false);
    await x.c.start('a', t, T0);
    expect([t.confirmedProviders.size, t.slices, t.was, t.changedAt, x.changed]).toEqual([10, undefined, undefined, undefined, []]);
    expect(x.c.may('a', t, T0 + 1)).toBe(false);
    x.c.look(T0 + DAY / 24);
    expect(x.c.may('a', t, T0 + DAY / 24)).toBe(true);    // the next hour it is tried again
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
    expect([[...t.confirmedProviders], t.slices, t.was, t.changedAt]).toEqual([[...pubs(10)], undefined, undefined, T0 + DAY]);
  });
});
