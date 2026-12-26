import { describe, it, expect } from 'vitest';
import { localContrast } from './contrast';

const W = 320, H = 240;
const picture = (f: (x: number, y: number) => number) => Uint8Array.from({ length: W * H * 3 }, (_, i) => f(Math.floor(i / 3) % W, Math.floor(i / 3 / W)));
const spread = (p: ArrayLike<number>, x0: number, x1: number, y0: number, y1: number) => {
  let lo = 255, hi = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const v = p[(y * W + x) * 3]!; lo = Math.min(lo, v); hi = Math.max(hi, v); }
  return hi - lo;
};

describe('localContrast', () => {
  /** A shadowed subject (values 20–32) in front of a bright window (230): one gain for the whole picture cannot help it. */
  const backlit = picture((x, y) => (x > 100 && x < 220 && y > 40 ? 20 + ((x >> 3) + (y >> 3)) % 4 * 4 : 230));

  it('brings out a subject in shadow that the bright background hides', () => {
    expect(spread(backlit, 130, 190, 90, 200)).toBe(12);
    // CLIP bounds the gain, most of all on a picture with this few shades.
    expect(spread(localContrast(backlit, W, H), 130, 190, 90, 200)).toBeGreaterThan(12 * 1.5);
  });

  it('does not turn a nearly blank wall into strong texture', () => {
    const wall = picture((x, y) => 120 + ((x * 7 + y * 13) % 3));
    expect(spread(localContrast(wall, W, H), 0, W, 0, H)).toBeLessThan(16);
  });

  it('leaves its input alone and gives the same copy every time: a checker must find what the judge found', () => {
    const before = backlit.slice();
    expect(localContrast(backlit, W, H)).toEqual(localContrast(backlit, W, H));
    expect(backlit).toEqual(before);
  });

  it.each([[1, 1], [5, 3], [640, 1]])('a %i×%i picture is no error', (w, h) => {
    expect(localContrast(new Uint8Array(w * h * 3).fill(9), w, h)).toHaveLength(w * h * 3);
  });
});
