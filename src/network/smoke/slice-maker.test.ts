import { describe, expect, it } from 'vitest';
import { partFrom, sliceLength, slicesOf } from '../../engine/content/slices';
import { piecesRoot } from '../../engine/content/shelf-root';
import { Aside } from './aside';
import { computeCID } from './cid';
import { makeSlices, nameSlices, partOfSlices, slicesOfPart } from './slice-maker';

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 7) * 17) & 255);

describe('cutting a part', () => {
  it('makes what the rule says, over the steps too, and names all seventy', async () => {
    // Slices of 65,536, 65,537 and 1 bytes: a whole step, one more, and nearly nothing.
    for (const size of [655_360, 655_361, 7]) {
      const part = bytes(size), { size: said, slices } = await nameSlices(part);
      const want = [0, 9, 10, 41, 69], made = await slicesOfPart(part, want), right = slicesOf(part, want);
      expect([said, slices.length]).toEqual([size, 70]);
      for (const [i, n] of want.entries()) {
        expect(made[i]!.length).toBe(sliceLength(size));
        expect(same(made[i]!, right[i]!)).toBe(true);
        expect(slices[n]).toEqual({ cid: await computeCID(right[i]!), pieces: piecesRoot(right[i]!) });
      }
    }
  });
  it('ten made in threes and fours are the part again', async () => {
    const part = bytes(70_001), have = new Map<number, Uint8Array>();
    for (const some of [[3, 55, 56, 57], [60, 61, 62], [67, 68, 69]]) (await slicesOfPart(part, some)).forEach((s, i) => have.set(some[i]!, s));
    expect(same(partFrom(have, part.length), part)).toBe(true);
  });
  it('any ten make the part again, and nine do not', async () => {
    const part = Uint8Array.from({ length: 1_400_003 }, (_, i) => (i * 7 + (i >> 9)) & 255), ten = [3, 9, 12, 20, 33, 41, 50, 58, 66, 69], have = new Map((await slicesOfPart(part, ten)).map((s, i) => [ten[i]!, s]));
    expect(await partOfSlices(have, part.byteLength)).toEqual(part);
    have.delete(41);
    await expect(partOfSlices(have, part.byteLength)).rejects.toThrow();
  });

  it('an empty part is refused', async () => { await expect(makeSlices({ part: new Uint8Array(0) })).rejects.toThrow('empty'); });
});

describe('work beside the page', () => {
  class FakeWorker {
    onmessage?: (e: { data: string }) => void;
    onerror?: () => void;
    ended = false;
    constructor(private readonly does: 'answers' | 'fails' | 'nothing') {}
    postMessage(job: string) {
      if (this.does === 'answers') queueMicrotask(() => this.onmessage?.({ data: `worker:${job}` }));
      if (this.does === 'fails') queueMicrotask(() => this.onerror?.());
    }
    terminate() { this.ended = true; }
  }
  const withWorkers = async (run: () => Promise<void>) => {
    (globalThis as { Worker?: unknown }).Worker = FakeWorker;
    try { await run(); } finally { delete (globalThis as { Worker?: unknown }).Worker; }
  };
  const here = async (job: string) => `here:${job}`;

  it('goes to one worker in order, and here once that fails or there is none', () => withWorkers(async () => {
    let started = 0;
    const good = new Aside<string, string>(() => { started++; return new FakeWorker('answers') as unknown as Worker; }, here);
    expect(await Promise.all([good.run('a'), good.run('b')])).toEqual(['worker:a', 'worker:b']);
    expect(started).toBe(1);
    const broken = new FakeWorker('fails'), bad = new Aside<string, string>(() => broken as unknown as Worker, here);
    expect([await bad.run('a'), await bad.run('b'), broken.ended]).toEqual(['here:a', 'here:b', true]);
    const none = new Aside<string, string>(() => { throw new Error('no worker'); }, here);
    expect(await none.run('a')).toBe('here:a');
  }));
  it('a job that is stopped says so, and the next one has a new worker', () => withWorkers(async () => {
    const workers = [new FakeWorker('nothing'), new FakeWorker('answers')], a = new Aside<string, string>(() => workers.shift() as unknown as Worker, here);
    const first = a.run('a');
    await new Promise(r => setTimeout(r));
    a.stop();
    expect([await first, await a.run('b')]).toEqual([undefined, 'worker:b']);
  }));
  it('one that throws does not hold up the next', async () => {
    const a = new Aside<string, string>(() => { throw new Error(); }, async j => { if (j === 'bad') throw new Error('bad job'); return j; });
    const bad = a.run('bad');
    await expect(bad).rejects.toThrow('bad job');
    expect(await a.run('good')).toBe('good');
  });
});
