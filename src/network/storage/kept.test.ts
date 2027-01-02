import { describe, expect, it } from 'vitest';
import { SLICES_MAX } from '../../engine/content/slices';
import { cidOfDigest, ENCRYPTION_OVERHEAD } from '../smoke/manifest-codec';
import { encodeSliceList, slicesOfNumber, type SliceList } from '../smoke/slice-list';
import { STREAM_CHUNK_SIZE } from '../smoke/manifest';
import { keptBytes, shareBytes } from './kept';

const GB = 1024 ** 3, name = { cid: cidOfDigest(new Uint8Array(32)), pieces: '0'.repeat(64) };
const listOf = (sizes: number[]): SliceList => sizes.map(size => ({ size, slices: Array.from({ length: SLICES_MAX }, () => name) }));

describe('what others keep of a file', () => {
  it('in copies ten times its size, in slices five times and the lists', () => {
    expect(keptBytes(GB, false)).toBe(10 * GB);
    expect(keptBytes(GB, true) / GB).toBeGreaterThan(5);
    expect(keptBytes(GB, true) / GB).toBeLessThan(5.05);
    expect([keptBytes(0, false), keptBytes(0, true), keptBytes(-5, false)]).toEqual([0, 0, 0]);
  });

  it('is what the holders really have, to a few bytes a part: else their lines would not fit under what is paid for', () => {
    for (const parts of [[3_000_000], [STREAM_CHUNK_SIZE, 1], [...Array<number>(300).fill(STREAM_CHUNK_SIZE), 5_000_001]]) {
      const size = parts.reduce((a, b) => a + b), stored = parts.map(p => p + ENCRYPTION_OVERHEAD), all = listOf(stored);
      const lists = [all.slice(0, 256), all.slice(256)].filter(l => l.length > 0);
      const real = lists.reduce((n, l) => n + encodeSliceList(l).length + slicesOfNumber(l, 7).reduce((s, b) => s + b.size, 0), 0);
      expect(shareBytes(size, true)).toBeGreaterThanOrEqual(real);
      expect(shareBytes(size, true) - real).toBeLessThan(4 * parts.length + 10);
    }
  });
});
