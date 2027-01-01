import { describe, expect, it } from 'vitest';
import { partFrom, sliceLength, SLICE_WORD, sliceWord, slicesFrom, slicesOf, SLICES_MAX, SLICES_NEEDED, wordsSay } from './slices.js';

/** Seeded, so a failure comes back. */
function rng(seed: number): () => number { let x = seed; return () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 2 ** 32; }; }
const bytes = (n: number, r: () => number): Uint8Array => Uint8Array.from({ length: n }, () => Math.floor(r() * 256));
const ALL = Array.from({ length: SLICES_MAX }, (_, i) => i);
const pick = (n: number, r: () => number): number[] => { const pool = [...ALL]; return Array.from({ length: n }, () => pool.splice(Math.floor(r() * pool.length), 1)[0]!); };
const mapOf = (numbers: readonly number[], all: readonly Uint8Array[]): Map<number, Uint8Array> => new Map(numbers.map(n => [n, all[n]!]));

describe('slices of a part', () => {
  it('any ten make the part again, whatever its length', () => {
    const r = rng(1);
    for (const size of [1, 9, 10, 11, 1000, 50_001]) {
      const part = bytes(size, r), all = slicesOf(part, ALL);
      expect(all.every(s => s.length === sliceLength(size))).toBe(true);
      for (let i = 0; i < 40; i++) expect(partFrom(mapOf(pick(SLICES_NEEDED, r), all), size)).toEqual(part);
      // Only made ones, none of the part's own.
      expect(partFrom(mapOf(ALL.slice(SLICES_MAX - SLICES_NEEDED), all), size)).toEqual(part);
    }
  });

  it('the first ten are the part itself', () => {
    const part = bytes(1000, rng(2)), own = slicesOf(part, ALL.slice(0, 10));
    own.forEach((s, i) => expect(s).toEqual(part.slice(i * 100, (i + 1) * 100)));
  });

  it('a lost slice is made from ten others, without the part', () => {
    const r = rng(3), all = slicesOf(bytes(40_000, r), ALL);
    for (let i = 0; i < 40; i++) { const from = pick(SLICES_NEEDED, r), want = pick(5, r); expect(slicesFrom(mapOf(from, all), want)).toEqual(want.map(n => all[n])); }
  });

  it('nine are not enough, and nonsense is refused', () => {
    const all = slicesOf(bytes(1000, rng(4)), ALL), ten = mapOf(ALL.slice(5, 15), all);
    expect(() => partFrom(mapOf(ALL.slice(0, 9), all), 1000)).toThrow(/9 slices/);
    expect(() => slicesFrom(ten, [SLICES_MAX])).toThrow();
    expect(() => slicesFrom(new Map([...ten].map(([n, s], i) => [n, i ? s : s.slice(1)])), [0])).toThrow();
    expect(() => partFrom(ten, 2000)).toThrow();
    expect(() => slicesOf(new Uint8Array(0), [0])).toThrow();
  });
});

describe('the word a holder of a slice says', () => {
  const r = rng(5), all = slicesOf(bytes(50_000, r), ALL);
  const words = (numbers: readonly number[], from = all): Map<number, Uint8Array> => new Map(numbers.map(n => [n, sliceWord('me nonce', 'part', n, 5000, from[n]!.subarray(700, 4796))]));

  it('ten of them say what every other must be', () => {
    for (let i = 0; i < 5; i++) { const w = words(ALL); expect(slicesFrom(mapOf(pick(SLICES_NEEDED, r), [...w.values()]), ALL)).toEqual([...w.values()]); }
  });

  it('one wrong byte is found, and whose it is', () => {
    const numbers = pick(40, r), bad = all.map(s => s.slice()), liar = numbers[17]!;
    bad[liar]![1234]! ^= 1;
    expect(wordsSay(words(numbers), [], r)).toEqual({ all: 'fit' });
    expect(wordsSay(words(numbers, bad), [], r)).toEqual({ wrong: [liar] });
  });

  it('ten or fewer say nothing, and of eleven nobody is named', () => {
    const numbers = pick(11, r), w = words(numbers);
    expect(wordsSay(mapOf(numbers.slice(0, 10), Object.assign([], Object.fromEntries(w))), [], r)).toEqual({ all: 'unclear' });
    w.get(numbers[0]!)![0]! ^= 1;
    expect(wordsSay(w, [], r)).toEqual({ all: 'unclear' });
  });

  /** `n` answer, and `l` of them, who know the right words, say what fits nine honest ones and is wrong. */
  function framed(n: number, l: number): { said: Map<number, Uint8Array>; liars: Set<number>; honest: number[] } {
    const right = words(ALL), numbers = pick(n, r), liars = numbers.slice(0, l), honest = numbers.slice(l);
    const fake = slicesFrom(new Map([[liars[0]!, bytes(SLICE_WORD, r)], ...honest.slice(0, 9).map((h): [number, Uint8Array] => [h, right.get(h)!])]), liars);
    return { said: new Map(numbers.map(x => [x, liars.includes(x) ? fake[liars.indexOf(x)]! : right.get(x)!])), liars: new Set(liars), honest };
  }

  it('liars who know what is right make nobody honest wrong, up to fifteen of forty', () => {
    for (const [n, l] of [[12, 1], [13, 1], [16, 3], [20, 5], [40, 15], [50, 20]] as const) for (let i = 0; i < 3; i++) {
      const { said, liars } = framed(n, l), got = wordsSay(said, [], r);
      if ('wrong' in got) expect(new Set(got.wrong)).toEqual(liars); else expect([n, l, got]).toEqual([n, l, { all: 'unclear' }]);
    }
    expect(wordsSay(framed(40, 12).said, [], r)).toHaveProperty('wrong');
  });

  it('slices the asker proved hold the answer fast, and ten of them decide against any number', () => {
    for (let i = 0; i < 5; i++) {
      const { said, liars, honest } = framed(12, 2), got = wordsSay(said, honest, r);
      expect(got).toEqual({ wrong: [...liars] });
      expect(wordsSay(framed(40, 29).said, [], r, 50)).not.toEqual({ all: 'fit' });
    }
    const { said, liars, honest } = framed(40, 25), got = wordsSay(said, honest.slice(5), r);
    expect(new Set((got as { wrong: number[] }).wrong)).toEqual(liars);
  });

  it('words that are none are left out, and all of it takes milliseconds', () => {
    const w = words(pick(20, r));
    w.set(70, new Uint8Array(8)); w.set(ALL.find(n => !w.has(n))!, new Uint8Array(7));
    expect(wordsSay(w, [], r)).toEqual({ all: 'fit' });
    expect(wordsSay(new Map(ALL.slice(0, 12).map(n => [n, new Uint8Array(0)])), [], r)).toEqual({ all: 'unclear' });
    const from = performance.now();
    expect(wordsSay(new Map(pick(50, r).map(n => [n, bytes(SLICE_WORD, r)])), [], r)).toEqual({ all: 'unclear' });
    expect(performance.now() - from).toBeLessThan(2_000);
  });

  it('is of use to nobody but who asked, and tells a slice cut short', () => {
    const at = all[3]!.subarray(0, 4096);
    expect(sliceWord('a nonce', 'part', 3, 5000, at)).not.toEqual(sliceWord('b nonce', 'part', 3, 5000, at));
    expect(sliceWord('a nonce', 'part', 3, 5000, at)).not.toEqual(sliceWord('a nonce', 'part', 3, 4999, at));
  });

  it('a slice of zeros does not say "not here"', () => {
    const zeros = new Uint8Array(4096), said = new Set(ALL.map(n => sliceWord('me nonce', 'part', n, 5000, zeros).join()));
    expect(said.size).toBe(SLICES_MAX);
    expect(said.has(new Uint8Array(SLICE_WORD).join())).toBe(false);
  });
});
