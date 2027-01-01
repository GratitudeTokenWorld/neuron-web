import { describe, expect, it } from 'vitest';
import { sliceLength, SLICES_MAX, slicesOf } from '../../engine/content/slices';
import { computeCID } from './cid';
import { piecesRootOf } from './pieces';
import { decodeSliceList, encodeSliceList, slicesOfNumber, tryDecodeSliceList, type SliceList } from './slice-list';

const ALL = Array.from({ length: SLICES_MAX }, (_, i) => i);
async function listOf(...sizes: number[]): Promise<{ list: SliceList; slices: Uint8Array[][] }> {
  const slices = sizes.map((n, p) => slicesOf(Uint8Array.from({ length: n }, (_, i) => (i * 7 + p) & 255), ALL));
  return { slices, list: await Promise.all(slices.map(async (s, p) => ({ size: sizes[p]!, slices: await Promise.all(s.map(async b => ({ cid: await computeCID(b), pieces: await piecesRootOf(b) }))) }))) };
}

describe('the slice list of a file', () => {
  it('comes back as it was, 4.5 KB a part, and says what the holder of a number keeps', async () => {
    const { list, slices } = await listOf(5_000, 1_234), bytes = encodeSliceList(list);
    expect(decodeSliceList(bytes)).toEqual(list);
    expect(bytes.length).toBeLessThan(2 * 4_500);
    const mine = slicesOfNumber(list, 69);
    expect(mine.map(b => b.size)).toEqual([sliceLength(5_000), sliceLength(1_234)]);
    expect(mine.map(b => b.cid)).toEqual(await Promise.all(slices.map(s => computeCID(s[69]!))));
  });

  it('is refused when it is anything else than the encoder writes', async () => {
    const { list } = await listOf(900), bytes = encodeSliceList(list);
    const bent = (at: number, to: number): Uint8Array => { const b = bytes.slice(); b[at] = to; return b; };
    for (const bad of [new Uint8Array(0), bytes.subarray(0, -1), new Uint8Array([...bytes, 0]), bent(0, 0), bent(3, 2), bent(4, 0), bent(4, 2), new TextEncoder().encode('{"a":1}')]) expect(tryDecodeSliceList(bad)).toBeUndefined();
    // A forged number of parts makes no room for them.
    expect(tryDecodeSliceList(new Uint8Array([0x4e, 0x53, 0x4c, 1, 0xff, 0xff, 0xff, 0xff, 0x7f]))).toBeUndefined();
    expect(() => encodeSliceList([])).toThrow(/0 parts/);
    expect(() => encodeSliceList(Array.from({ length: 257 }, () => list[0]!))).toThrow(/257 parts/);
    expect(() => encodeSliceList([{ ...list[0]!, size: 0 }])).toThrow(/no such size/);
    expect(() => encodeSliceList([{ ...list[0]!, size: 9 * 1024 ** 2 }])).toThrow(/no such size/);
    expect(() => encodeSliceList([{ ...list[0]!, slices: list[0]!.slices.slice(1) }])).toThrow(/69 slices/);
  });
});
