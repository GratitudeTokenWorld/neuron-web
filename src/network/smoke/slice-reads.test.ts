import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { partFrom, sliceLength, slicesFrom, slicesOf } from '../../engine/content/slices';
import { computeCID, verifyCID } from './cid';
import { encodeSliceList, type SlicedPart } from './slice-list';
import { SliceReads, type SlicedAt } from './slice-reads';

const ALL = Array.from({ length: 70 }, (_, i) => i);
/** Two parts, their slices by name, and the list. */
async function file(seed: number) {
  const parts = [5_003, 777].map((n, p) => Uint8Array.from({ length: n }, (_, i) => (i * (seed + p)) & 255)), blocks = new Map<string, Uint8Array>(), rows: SlicedPart[] = [];
  for (const part of parts) {
    const slices = [];
    for (const s of slicesOf(part, ALL)) { const cid = await computeCID(s); blocks.set(cid, s); slices.push({ cid, pieces: '0'.repeat(64) }); }
    rows.push({ size: part.length, slices });
  }
  const bytes = encodeSliceList(rows), list = await computeCID(bytes);
  blocks.set(list, bytes);
  return { parts, cids: await Promise.all(parts.map(p => computeCID(p))), blocks, list };
}
const at = (n: number, from = 0) => new Map(ALL.slice(from, from + n).map(i => [i, [`a${i}`]] as const));

describe('a file read from slices', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  const reads = (blocks: ReadonlyMap<string, Uint8Array>) => {
    const failed: string[] = [], lists: string[] = [];
    const r = new SliceReads({
      list: async (_, cid) => { lists.push(cid); const b = blocks.get(cid); if (!b) throw new Error('nobody has it'); return b; },
      fetch: async (addr, cid, size) => { const b = blocks.get(cid); if (!b || addr === 'a3') throw new Error('404'); expect(b).toHaveLength(size); return b; },
      make: async (have, size) => partFrom(have, size), others: async (have, _, numbers) => slicesFrom(have, numbers), isPart: verifyCID, failed: (_, a) => { failed.push(a); },
    });
    return { r, failed, lists };
  };

  it('each part is what the manifest names, from ten; its list is fetched once', async () => {
    const f = await file(3), { r, lists } = reads(f.blocks), files: SlicedAt[] = [{ lists: [f.list], at: at(12) }];
    for (const [i, cid] of f.cids.entries()) {
      const got = (await r.part('root', cid, i, files, 1_000))!;
      expect(got.data).toEqual(f.parts[i]);
      expect(got.from.length).toBeGreaterThanOrEqual(10);
      expect(got.from.every(s => s.addr !== 'a3' && s.bytes === sliceLength(f.parts[i]!.length))).toBe(true);
    }
    expect(lists).toEqual([f.list]);
  });

  it('a lost slice is made of ten others, and is the one the list names or none', async () => {
    const f = await file(3), { r } = reads(f.blocks), named = await computeCID(slicesOf(f.parts[1]!, [66])[0]!), of = { list: f.list, part: 1, number: 66 };
    expect(await r.slice('root', named, of, at(12), 1_000)).toEqual(slicesOf(f.parts[1]!, [66])[0]);
    await expect(r.slice('root', named, { ...of, number: 65 }, at(12), 1_000)).rejects.toThrow('another one');
    await expect(r.slice('root', named, { ...of, part: 2 }, at(12), 1_000)).rejects.toThrow('list');
    await expect(r.slice('root', named, of, at(9), 1_000)).rejects.toThrow('it takes 10');
  });

  it('a list of another file is found out, and the next owner\'s is asked', async () => {
    const f = await file(3), other = await file(8), { r } = reads(new Map([...f.blocks, ...other.blocks]));
    const wrong = { lists: [other.list], at: at(20) };
    expect(await r.part('root', f.cids[0]!, 0, [wrong], 1_000)).toBeUndefined();
    expect((await r.part('root', f.cids[0]!, 0, [wrong, { lists: [f.list], at: at(20, 20) }], 1_000))?.data).toEqual(f.parts[0]);
  });

  it('not from slices: fewer than ten, no such part, a list nobody has or that is none', async () => {
    const f = await file(3), { r, lists } = reads(new Map([...f.blocks, ['junk', new Uint8Array(9)]]));
    for (const [files, index] of [[[{ lists: [f.list], at: at(9) }], 0], [[{ lists: [f.list], at: at(20) }], 2], [[{ lists: [f.list], at: at(20) }], 256], [[{ lists: ['gone'], at: at(20) }], 0], [[{ lists: ['junk'], at: at(20) }], 0]] as const) {
      expect(await r.part('root', f.cids[0]!, index, files, 1_000)).toBeUndefined();
    }
    // One that did not come is asked for again.
    await r.part('root', f.cids[0]!, 0, [{ lists: ['gone'], at: at(20) }], 1_000);
    expect(lists.filter(l => l === 'gone')).toHaveLength(2);
  });
});
