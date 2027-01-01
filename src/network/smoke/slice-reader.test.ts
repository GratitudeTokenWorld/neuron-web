import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { partFrom, sliceLength, slicesOf } from '../../engine/content/slices';
import { gatherSlices, SLICES_ASKED_MAX, SLICE_STALL_MS, type SliceFetch } from './slice-reader';
import type { SlicedPart } from './slice-list';

const bytes = Uint8Array.from({ length: 5_003 }, (_, i) => (i * 13) & 255), made = slicesOf(bytes, Array.from({ length: 70 }, (_, i) => i));
const part: SlicedPart = { size: bytes.length, slices: made.map((_, n) => ({ cid: `s${n}`, pieces: '' })) };
/** Holders 0 to n-1, each at its own address. */
const people = (n: number) => new Map(Array.from({ length: n }, (_, i) => [i, [`a${i}`]] as const));
const after = <T>(ms: number, v: T) => new Promise<T>(r => setTimeout(() => r(v), ms));
const numberOf = (addr: string) => Number(addr.slice(1));

/** `how`: what a holder does when it is asked. */
function run(sources: ReadonlyMap<number, readonly string[]>, how: (addr: string) => 'gives' | 'refuses' | 'silent', opts: Parameters<typeof gatherSlices>[4] = {}) {
  const asked: string[] = [], failed: string[] = [];
  let most = 0, now = 0, ended = 0;
  const fetch: SliceFetch = (addr, cid, size, signal) => {
    asked.push(addr);
    most = Math.max(most, ++now);
    expect(size).toBe(sliceLength(bytes.length));
    signal.addEventListener('abort', () => { ended++; });
    const does = how(addr), done = does === 'silent' ? new Promise<Uint8Array>(() => {}) : after(50, 0).then(() => { if (does === 'refuses') throw new Error('404'); return made[Number(cid.slice(1))]!; });
    return done.finally(() => { now--; });
  };
  return { asked, failed, get most() { return most; }, get ended() { return ended; }, got: gatherSlices(part, sliceLength(bytes.length), sources, fetch, { failed: a => failed.push(a), ...opts }) };
}

describe('a part from any ten', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('asks ten when all are there, and not always the same', async () => {
    const firsts = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const r = run(people(50), () => 'gives');
      await vi.advanceTimersByTimeAsync(60);
      const have = await r.got;
      expect(r.asked).toHaveLength(10);
      expect(partFrom(have, bytes.length)).toEqual(bytes);
      for (const a of r.asked) firsts.add(a);
    }
    expect(firsts.size).toBeGreaterThan(40);
  });

  it('one that refuses is replaced at once, and said', async () => {
    const r = run(people(50), a => (numberOf(a) % 2 ? 'refuses' : 'gives'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(partFrom(await r.got, bytes.length)).toEqual(bytes);
    expect(r.failed.every(a => numberOf(a) % 2 === 1)).toBe(true);
    expect(r.asked).toHaveLength(10 + r.failed.length);
  });

  it('silent ones are not waited for, and all that still runs is ended', async () => {
    const r = run(people(50), a => (numberOf(a) < 35 ? 'silent' : 'gives'));
    await vi.advanceTimersByTimeAsync(15 * SLICE_STALL_MS);
    expect(partFrom(await r.got, bytes.length)).toEqual(bytes);
    expect(r.ended).toBe(r.asked.length);
  });

  it('nine are not enough, and it says so at once; with one from here they are', async () => {
    const r = run(people(9), () => 'gives'), said = expect(r.got).rejects.toThrow('9 slices of a part, and it takes 10');
    await vi.advanceTimersByTimeAsync(60);
    await said;
    const k = run(people(9), () => 'gives', { kept: new Map([[44, made[44]!]]) });
    await vi.advanceTimersByTimeAsync(60);
    expect(partFrom(await k.got, bytes.length)).toEqual(bytes);
    const all = run(new Map(), () => 'gives', { kept: new Map(made.slice(20, 32).map((s, i) => [20 + i, s])) });
    expect((await all.got).size).toBe(10);
  });

  it('a number with two holders is asked at the second when the first has nothing, and never twice at a time', async () => {
    const two = new Map(Array.from({ length: 10 }, (_, i) => [i, [`b${i}`, `a${i}`]] as const)), r = run(two, a => (a.startsWith('b') ? 'refuses' : 'gives'));
    await vi.advanceTimersByTimeAsync(500);
    expect(partFrom(await r.got, bytes.length)).toEqual(bytes);
    expect([r.asked.length, r.most]).toEqual([20, 10]);
  });

  it('gives up in the end when everybody is silent', async () => {
    const r = run(people(50), () => 'silent', { timeoutMs: 60_000 }), said = expect(r.got).rejects.toThrow('did not come');
    await vi.advanceTimersByTimeAsync(60_000);
    await said;
    expect(r.asked.length).toBeGreaterThan(SLICES_ASKED_MAX);
  });
});
