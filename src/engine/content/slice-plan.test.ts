import { describe, expect, it } from 'vitest';
import { countSlices, giveNumbers, numbersFor, planSlices } from './slice-plan.js';
import { SLICES_MAX } from './slices.js';

const people = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `p${i + from}`);
const all = () => true, self = (p: string) => p;
type Args = Parameters<typeof planSlices>[0];
const plan = (o: Partial<Args>) => planSlices({ holders: [], numbers: new Map(), isLive: all, candidates: people(100), domainOf: self, placed: false, ...o });
/** So many holders, each with its own number. */
const placedAt = (n: number) => { const numbers = new Map(people(n).map((p, i) => [p, i])); return { holders: people(n), numbers, placed: true }; };

describe('who keeps which slice', () => {
  it('a new file goes to fifty people with fifty numbers', () => {
    const { add, live } = plan({});
    expect([live, add.length, new Set(add.map(a => a.number)).size, new Set(add.map(a => a.pub)).size]).toEqual([0, 50, 50, 50]);
  });

  it('a file that is not all placed yet is filled up, one that was waits until ten are gone', () => {
    expect(plan({ ...placedAt(45), placed: false }).add).toHaveLength(5);
    expect(plan(placedAt(45)).add).toEqual([]);
    expect(plan(placedAt(41)).add).toEqual([]);
    expect(plan(placedAt(40)).add).toHaveLength(10);
  });

  it('new ones get numbers nobody had, while there are any', () => {
    const at = placedAt(50), dead = new Set(people(12));
    const { add, drop, live } = plan({ ...at, isLive: p => !dead.has(p), candidates: people(30, 200) });
    expect([live, drop.length, add.length]).toEqual([38, 12, 12]);
    expect(Math.min(...add.map(a => a.number))).toBe(50);
    giveNumbers(at.numbers, add);
    // Then 62 are given out. Eight are left, and after them those of who has been gone the longest.
    const later = plan({ holders: [...people(38, 12), ...add.map(a => a.pub)], numbers: at.numbers, placed: true, isLive: p => !dead.has(p) && !people(20, 12).includes(p), candidates: people(30, 300) });
    expect(later.live).toBe(30);
    expect(later.add.map(a => a.number)).toEqual([...Array.from({ length: 8 }, (_, i) => 62 + i), ...Array.from({ length: 12 }, (_, i) => i)]);
  });

  it('one that comes back gets its own again, unless somebody has it now', () => {
    const at = placedAt(40);
    at.numbers.set('back', 69);
    expect(plan({ ...at, candidates: ['back', ...people(20, 200)] }).add[0]).toEqual({ pub: 'back', number: 69 });
    at.numbers.set('late', 3);
    expect(plan({ ...at, candidates: ['late'] }).add[0]!.number).not.toBe(3);
  });

  it('the same slice twice is one, a person with two is one, and who is not shown counts for nothing and gets none', () => {
    const numbers = new Map([['a', 1], ['b', 1], ['c', 2], ['c2', 3], ['x', 4]]);
    const domainOf = (p: string) => (p === 'x' ? undefined : p === 'c2' ? 'c' : p);
    expect(countSlices(numbers.keys(), p => numbers.get(p), domainOf).size).toBe(2);
    const { add, live } = plan({ holders: numbers.keys(), numbers, domainOf, candidates: ['x2', 'c3', 'd'].concat(people(60)) , });
    expect(live).toBe(2);
    expect(add.every(a => a.number !== 1)).toBe(true);
    expect(plan({ candidates: ['x'], domainOf }).add).toEqual([]);
    // One person's second slice is the only one of its number: its first one is the same as somebody else's, and both count.
    const two = new Map([['a', 1], ['a2', 5], ['b', 1]]);
    expect(countSlices(two.keys(), p => two.get(p), p => p[0]).size).toBe(2);
  });

  it('a holder without a number counts for nothing, and never more than seventy are remembered', () => {
    expect(plan({ holders: ['a'], candidates: [] }).live).toBe(0);
    const numbers = new Map<string, number>();
    for (let round = 0; round < 20; round++) giveNumbers(numbers, plan({ holders: [], numbers, candidates: people(50, round * 50) }).add);
    expect(numbers.size).toBeLessThanOrEqual(SLICES_MAX);
    expect(new Set(numbers.values()).size).toBe(numbers.size);
  });

  it('stand-ins get numbers nobody named beside them has, those never given first', () => {
    const { numbers, holders } = placedAt(50), add = numbersFor([...people(20, 50), 'p3'], numbers, holders);
    expect(add.map(a => a.number)).toEqual(Array.from({ length: 20 }, (_, i) => 50 + i));
    // All were given once: those of people who are gone, and no more than there are.
    for (const [i, p] of people(20, 100).entries()) numbers.set(p, 50 + i);
    expect(numbersFor(people(30, 200), numbers, people(45)).map(a => a.number)).toEqual(Array.from({ length: 25 }, (_, i) => 45 + i));
  });

  it('with few people it places what it can', () => {
    expect(plan({ candidates: people(12) }).add).toHaveLength(12);
  });
});
