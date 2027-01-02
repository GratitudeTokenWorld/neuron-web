import { describe, expect, it } from 'vitest';
import { isSealPub, newSealKeys, open, seal, SEAL_PUB_CHARS } from './sealed-box';

const secret = Uint8Array.from({ length: 32 }, (_, i) => i), mine = newSealKeys(), other = newSealKeys();
const flip = (s: string, at: number) => s.slice(0, at) + (s[at] === '0' ? '1' : '0') + s.slice(at + 1);

describe('a sealed box', () => {
  it('opens for its reader under its context, and for nobody else or any other context', async () => {
    const box = await seal(mine.pub, 'share:a', secret);
    expect(box).toHaveLength(2 * (1 + 33 + 1088 + 32 + 16));
    expect(await open(mine, 'share:a', box)).toEqual(secret);
    expect(await open(mine, 'share:b', box)).toBeNull();
    expect(await open(other, 'share:a', box)).toBeNull();
  });

  it('needs BOTH halves: whoever has broken one of the two systems still reads nothing', async () => {
    const box = await seal(mine.pub, 'c', secret);
    expect(await open({ ...mine, kem: other.kem }, 'c', box)).toBeNull();   // the curve broken, its key known
    expect(await open({ ...mine, ec: other.ec }, 'c', box)).toBeNull();     // ML-KEM broken, its key known
  });

  it('changed anywhere, it does not open', async () => {
    const box = await seal(mine.pub, 'c', secret);
    for (const at of [1, 5, 2 + 66 + 9, box.length - 40, box.length - 1]) expect(await open(mine, 'c', flip(box, at)), String(at)).toBeNull();
    for (const bad of ['', 'zz', box.slice(0, -2), box.slice(0, 2244), box + 'ab'.repeat(9000), 7, null, undefined]) expect(await open(mine, 'c', bad)).toBeNull();
  });

  it('two boxes of one secret have nothing in common but the version', async () => {
    const [a, b] = [await seal(mine.pub, 'c', secret), await seal(mine.pub, 'c', secret)];
    expect(a.slice(4, 68)).not.toBe(b.slice(4, 68));
    expect(a.slice(-96)).not.toBe(b.slice(-96));
  });

  it('a key is refused before anything is sealed to it: wrong length, no point, no lattice key', () => {
    expect(isSealPub(mine.pub)).toBe(true);
    expect(mine.pub).toHaveLength(SEAL_PUB_CHARS);
    const noPoint = '02' + 'ff'.repeat(32) + mine.pub.slice(66), noLattice = mine.pub.slice(0, 66) + 'ff'.repeat(1184);
    for (const bad of [noPoint, noLattice, mine.pub.slice(2), mine.pub + '00', mine.pub.toUpperCase(), '04' + 'ab'.repeat(64), 5, null]) expect(isSealPub(bad)).toBe(false);
  });
});
