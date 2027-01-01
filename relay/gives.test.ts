import './test-data-dir.js';
import { promises as fs } from 'fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { GIVES_FILE } from './config.js';
import { clearGives, giverOf, givesTick, loadGives, saveGives, type GivesDeps } from './gives.js';

const N = 'testnet', D = 20_000, GB = 1024 ** 3;
/** The day over, two hours later. */
const after = (day: number) => (day + 1) * STORAGE_EPOCH_MS + STORAGE_EPOCH_MS / 12;
interface World { full?: number; /** GB offered, by device; `p-2` is a second device of `p`. */ offers: Record<string, number>; shown?: Record<string, number>; away?: string[] }
const deps = (w: World): GivesDeps => ({
  offers: () => Object.entries(w.offers).map(([d, gb]) => ({ person: d.split('-')[0]!, bytes: gb * GB, heard: !w.away?.includes(d) })),
  shown: () => new Map(Object.entries(w.shown ?? {}).map(([p, gb]) => [p, gb * GB])), full: () => w.full,
});
async function days(from: number, to: number, w: World): Promise<string[]> {
  const said: string[] = [];
  for (let d = from; d < to; d++) { const l = await givesTick(N, deps(w), after(d)); if (l) said.push(l); }
  return said;
}
const told = (p: string) => giverOf(N, p)?.told;
beforeEach(() => { clearGives(); });

describe('who would lose the free gigabyte', () => {
  it('counts a day once, when its statements are in, and adds up a person\'s devices', async () => {
    const w: World = { offers: { a: 10, 'a-2': 5, b: 12, c: 100 }, shown: { a: 2, c: 7 } };
    expect(await givesTick(N, deps(w), after(D) - 1)).toBeUndefined();
    expect(await givesTick(N, deps(w), after(D))).toBe(`[Gives] ${N} ${D}: 3 people offer space, 2 of them 12.5 GB or more; shown to keep for others, lower quarter / middle / upper quarter: 2.0 / 7.0 / 7.0 GB; `
      + 'too few people to say how full it is; too little that day: 0; would be told: 0; would have 100 MB free and not 1 GB: 0');
    expect(await givesTick(N, deps(w), after(D) + 60_000)).toBeUndefined();
    expect(giverOf(N, 'b')).toBeUndefined();
  });

  it('judges nobody in the first 30 days nor while there is room; then 20 short days of 30, and 60 more', async () => {
    const offers = { empty: 1_000, half: 12.5, good: 12.5 }, shown = { half: 4.9, good: 5 };
    await days(D, D + 40, { offers, shown, full: 0.79 });
    expect(giverOf(N, 'empty')!.short).toEqual([]);
    clearGives();
    await days(D, D + 30 + 19, { offers, shown, full: 0.8 });
    expect([told('empty'), told('half')]).toEqual([undefined, undefined]);
    const line = (await days(D + 49, D + 50, { offers, shown, full: 0.8 }))[0]!;
    expect([told('empty'), told('half'), told('good')]).toEqual([D + 49, D + 49, undefined]);
    expect(line).toContain('the middle one is 80 % full; too little that day: 2; would be told: 2; would have 100 MB free and not 1 GB: 0');
    const later = await days(D + 50, D + 110, { offers, shown, full: 0.8 });
    expect([later.at(-2)!.endsWith(': 0'), later.at(-1)!.endsWith(': 2')]).toEqual([true, true]);
    // Seven good days, and it is as if nothing had been.
    await days(D + 110, D + 116, { offers, shown: { half: 5, good: 5 }, full: 0.8 });
    expect(told('half')).toBe(D + 49);
    await days(D + 116, D + 117, { offers, shown: { half: 5, good: 5 }, full: 0.8 });
    expect([told('half'), told('empty')]).toEqual([undefined, D + 49]);
  });

  it('two weeks away are nothing, longer is, however few people; but not when most are not heard, nor while this relay was off', async () => {
    const offers = { a: 20, b: 20, c: 20 };
    await days(D, D + 30, { offers });
    await days(D + 30, D + 44, { offers, away: ['a'] });
    expect(giverOf(N, 'a')).toMatchObject({ away: 14, short: [] });
    await days(D + 44, D + 50, { offers, away: ['a', 'b', 'c'] });
    expect([giverOf(N, 'a')!.away, giverOf(N, 'b')!.away]).toEqual([14, 0]);
    await days(D + 90, D + 91, { offers, away: ['a'] });             // forty days off
    expect(giverOf(N, 'a')).toMatchObject({ away: 15, short: [D + 90] });
    await days(D + 91, D + 92, { offers });
    expect(giverOf(N, 'a')).toMatchObject({ away: 0, short: [D + 90] });
  });

  it('who takes the offer back is told at once, and coming back brings no new 30 days', async () => {
    await days(D, D + 40, { offers: { a: 20, b: 20 } });
    await days(D + 40, D + 41, { offers: { a: 5, b: 20 } });
    expect(told('a')).toBe(D + 40);
    await days(D + 41, D + 47, { offers: { a: 20, b: 20 } });
    expect(told('a')).toBe(D + 40);
    await days(D + 47, D + 48, { offers: { a: 20, b: 20 } });
    expect(giverOf(N, 'a')).toMatchObject({ first: D, short: [] });
    expect(told('a')).toBeUndefined();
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
