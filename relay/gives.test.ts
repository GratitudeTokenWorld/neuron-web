import './test-data-dir.js';
import { promises as fs } from 'fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { GIVES_FILE } from './config.js';
import { setStartedAt } from './day-over.js';
import { clearGives, giverOf, givesTick, lessFrom, loadGives, saveGives, smallOf, type GivesDeps } from './gives.js';

const N = 'testnet', D = 20_000, GB = 1024 ** 3;
/** The day over, two hours later. */
const after = (day: number) => (day + 1) * STORAGE_EPOCH_MS + STORAGE_EPOCH_MS / 12;
interface World { full?: number; /** GB offered, by device; `p-2` is a second device of `p`. */ offers: Record<string, number>; shown?: Record<string, number>; away?: string[]; lied?: string[] }
const deps = (w: World): GivesDeps => ({
  offers: () => Object.entries(w.offers).map(([d, gb]) => ({ person: d.split('-')[0]!, bytes: gb * GB, heard: !w.away?.includes(d) })),
  shown: () => ({ shown: new Map(Object.entries(w.shown ?? {}).map(([p, gb]) => [p, gb * GB])), lied: new Set(w.lied) }), full: () => w.full,
});
async function days(from: number, to: number, w: World): Promise<string[]> {
  const said: string[] = [];
  for (let d = from; d < to; d++) { const l = await givesTick(N, deps(w), after(d)); if (l) said.push(l); }
  return said;
}
const told = (p: string) => giverOf(N, p)?.told;
beforeEach(() => { setStartedAt(0); clearGives(); });

describe('who loses the free gigabyte', () => {
  it('is not counted by a relay that just came back before its checks of the day are: an hour after them', async () => {
    const w: World = { offers: { a: 20 }, shown: { a: 1 } }, back = (D + 1) * STORAGE_EPOCH_MS + STORAGE_EPOCH_MS / 8, hour = STORAGE_EPOCH_MS / 24;
    setStartedAt(back);
    expect([await givesTick(N, deps(w), back + 60_000), await givesTick(N, deps(w), back + 2.5 * hour - 1)]).toEqual([undefined, undefined]);
    expect(giverOf(N, 'a')).toBeUndefined();
    expect(await givesTick(N, deps(w), back + 2.5 * hour)).toContain(`${D}: 1 person offers`);
  });

  it('counts a day once, when its statements are in, and adds up a person\'s devices', async () => {
    const w: World = { offers: { a: 10, 'a-2': 5, b: 12, c: 100 }, shown: { a: 2, c: 7 } };
    expect(await givesTick(N, deps(w), after(D) - 1)).toBeUndefined();
    expect(await givesTick(N, deps(w), after(D))).toBe(`[Gives] ${N} ${D}: 3 people offer space, 2 of them 12.5 GB or more; shown to have, as files and empty, lower quarter / middle / upper quarter: 2.0 / 7.0 / 7.0 GB; `
      + 'too few people to say how full it is; too little that day: 0; told: 0; notice over, 100 MB free and not 1 GB: 0');
    expect(await givesTick(N, deps(w), after(D) + 60_000)).toBeUndefined();
    expect(giverOf(N, 'b')).toBeUndefined();
  });

  it('judges nobody in the first 30 days, and then however empty the network is: 20 short days of 30, and 60 more', async () => {
    const offers = { empty: 1_000, half: 12.5, good: 12.5 }, shown = { half: 9.9, good: 10 };
    await days(D, D + 30 + 19, { offers, shown, full: 0.01 });
    expect([told('empty'), told('half')]).toEqual([undefined, undefined]);
    const line = (await days(D + 49, D + 50, { offers, shown, full: 0.01 }))[0]!;
    expect([told('empty'), told('half'), told('good')]).toEqual([D + 49, D + 49, undefined]);
    expect(line).toContain('the middle one is 1 % full; too little that day: 2; told: 2; notice over, 100 MB free and not 1 GB: 0');
    const later = await days(D + 50, D + 110, { offers, shown });
    expect([later.at(-2)!.endsWith(': 0'), later.at(-1)!.endsWith(': 2')]).toEqual([true, true]);
    // Seven good days in a row, and under twenty short of the last thirty.
    await days(D + 110, D + 120, { offers, shown: { half: 10, good: 10 } });
    expect(told('half')).toBe(D + 49);
    await days(D + 120, D + 121, { offers, shown: { half: 10, good: 10 } });
    expect([told('half'), told('empty')]).toEqual([undefined, D + 49]);
  });

  it('nineteen days away are nothing, longer is; but not when most are not heard or nobody showed anything, nor while this relay was off', async () => {
    const offers = { a: 20, b: 20, c: 20 }, all = { a: 11, b: 11, c: 11 }, without = { b: 11, c: 11 };
    await days(D, D + 30, { offers, shown: all });
    await days(D + 30, D + 49, { offers, shown: without, away: ['a'] });
    expect([giverOf(N, 'a')!.short.length, told('a')]).toEqual([19, undefined]);
    await days(D + 49, D + 50, { offers, shown: without, away: ['a', 'b', 'c'] });
    await days(D + 50, D + 51, { offers, shown: {} });
    expect([giverOf(N, 'a')!.short.length, giverOf(N, 'b')!.short.length]).toEqual([19, 0]);
    await days(D + 51, D + 52, { offers, shown: without, away: ['a'] });
    expect(told('a')).toBe(D + 51);
  });

  it('a lie about empty space is proven: told at once, also in the first 30 days', async () => {
    const offers = { a: 20, b: 20 }, shown = { a: 12, b: 12 };
    await days(D, D + 1, { offers, shown, lied: ['a'] });
    expect([told('a'), told('b')]).toEqual([D, undefined]);
    await days(D + 1, D + 31, { offers, shown, lied: ['a'] });
    await days(D + 31, D + 41, { offers, shown });
    expect(told('a')).toBe(D);
    await days(D + 41, D + 42, { offers, shown });
    expect(told('a')).toBeUndefined();
  });

  it('who takes the offer back is told at once, and coming back brings no new 30 days', async () => {
    await days(D, D + 40, { offers: { a: 20, b: 20 }, shown: { a: 11, b: 11 } });
    await days(D + 40, D + 41, { offers: { a: 5, b: 20 }, shown: { a: 11, b: 11 } });
    expect(told('a')).toBe(D + 40);
    await days(D + 41, D + 47, { offers: { a: 20, b: 20 }, shown: { a: 11, b: 11 } });
    expect(told('a')).toBe(D + 40);
    await days(D + 47, D + 48, { offers: { a: 20, b: 20 }, shown: { a: 11, b: 11 } });
    expect(giverOf(N, 'a')).toMatchObject({ first: D, short: [D + 40] });
    expect(told('a')).toBeUndefined();
  });

  it('who never offered enough has less at once, who did only after 60 days\' notice, and both are told', async () => {
    const w = { offers: { a: 20, b: 5, 'b-2': 5, c: 20 }, shown: { a: 11 } }, small = (day: number) => smallOf(N, ['a', 'b', 'c', 'none'], deps(w), day);
    expect([small(D), lessFrom(N, 'b', false)]).toEqual([['b', 'none'], undefined]);          // what it would say is not told before it has counted once
    await days(D, D + 50, w);
    expect(told('c')).toBe(D + 49);
    expect(['a', 'b', 'c', 'none'].map(p => lessFrom(N, p, false))).toEqual([undefined, 0, D + 109, 0]);
    expect(lessFrom(N, 'none', true)).toBeUndefined();                                        // it has just offered: counted tonight
    expect([small(D + 108), small(D + 109)]).toEqual([['b', 'none'], ['b', 'c', 'none']]);
  });

  it('an offer made for the hour of the statements and taken back is counted: one notice, and never again', async () => {
    const none = { offers: { b: 20 }, shown: { b: 11 } }, named: number[] = [];
    for (let d = D; d < D + 200; d++) {
      const hour = { ...none, offers: { b: 20, ...(d % 7 === 0 ? { m: 20 } : {}) } };
      if (smallOf(N, ['m'], deps(hour), d).length) named.push(d);
      await givesTick(N, deps(none), after(d));
    }
    expect([named.at(-1), named.length >= 130, named.filter(d => d >= D + 70).length]).toEqual([D + 199, true, 130]);
  });

  it('who had only the small part has the large one after a week of space shown, not by an offer', async () => {
    const offers = { m: 20, c: 20, b: 20 }, shown = { m: 11, c: 11, b: 11 }, named = (p: string) => p === 'm', small = (d: number) => smallOf(N, ['m', 'c'], { ...deps({ offers }), named }, d);
    expect(small(D)).toEqual(['m']);
    await days(D, D + 2, { offers, shown });
    await days(D + 2, D + 3, { offers, shown: { c: 11, b: 11 } });                            // one day without begins the week anew
    await days(D + 3, D + 9, { offers, shown });
    expect(small(D + 8)).toEqual(['m']);
    await days(D + 9, D + 10, { offers, shown });
    expect(small(D + 9)).toEqual([]);
    await days(D + 10, D + 30, { offers, shown: { c: 11, b: 11 } });                          // and is judged like anybody told before
    expect([small(D + 41), small(D + 42)]).toEqual([[], ['m']]);
  });

  it('an offer shown to the relays one after the other brings one whole notice, not one at each', async () => {
    const free = async (from: number[]): Promise<number> => {
      clearGives();
      let all = 0;
      const last = from.map(() => [] as string[]);                                            // whom each named in its last statement
      for (let d = 0; d < 200; d++) {
        for (const [i, at] of from.entries()) {
          const t = { ...deps({ offers: { b: 20, ...(d >= at ? { m: 20 } : {}) }, shown: { b: 11 } }), named: (p: string) => last[i]!.includes(p) };
          const now = smallOf(`r${i}`, ['m'], t, D + d);
          await givesTick(`r${i}`, t, after(D + d));
          last[i] = now;
        }
        if (!last.every(l => l.length)) all++;
      }
      return all;
    };
    // 30 days not judged, 19 more short ones, and 60 of notice. 181 when a new offer alone brought the large part back.
    expect([await free([0, 59, 118]), await free([0, 0, 0])]).toEqual([109, 109]);
  }, 120_000);

  it('a week of space shown every few months is not enough: after the first notice the next is two weeks', async () => {
    const offers = { m: 20, b: 20 };
    let less = 0;
    for (let d = D; d < D + 600; d++) {
      await givesTick(N, deps({ offers, shown: { b: 11, ...((d - D) % 60 >= 49 ? { m: 11 } : {}) } }), after(d));   // eleven days of sixty
      less += smallOf(N, ['m'], deps({ offers }), d).length;
    }
    expect(less).toBeGreaterThan(200);                                                        // none at all when a week wiped everything
  });

  it('outlives a restart, and is forgotten 400 days after the last offer', async () => {
    await days(D, D + 2, { offers: { a: 20, b: 20 } });
    await saveGives();
    expect(JSON.parse(await fs.readFile(GIVES_FILE, 'utf8'))).toMatchObject([[N, D + 1, [['a', { first: D }], ['b', {}]]]]);
    clearGives();
    await loadGives();
    await givesTick(N, deps({ offers: { b: 20 } }), after(D + 401));
    expect(giverOf(N, 'a')).toMatchObject({ first: D, last: D + 1 });
    await givesTick(N, deps({ offers: { b: 20 } }), after(D + 402));
    expect([giverOf(N, 'a'), giverOf(N, 'b')?.first]).toEqual([undefined, D]);
  });
});
