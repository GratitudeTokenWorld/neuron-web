import { beforeEach, describe, it, expect, vi } from 'vitest';
import { eyeChange, eyeChangeText, sampleEyes, type EyePatch } from '../../src/core/face/eye-patch.js';
import { paintEyes, REST, type Pose } from './judge-fixtures.test-util.js';

/** Painted eyes: these prove the arithmetic, not that a limit exists. Real cameras decide that (D0b.8). */
// The same grain in every run: by chance a picture may come out past a bound.
beforeEach(() => { let s = 7; vi.spyOn(Math, 'random').mockImplementation(() => (s = (s * 48271) % 2147483647) / 2147483647); });
type Paint = Parameters<typeof paintEyes>[1];
const patches = (n: number, over: Partial<Pose>, o: Paint = {}): EyePatch[] => Array.from({ length: n }, () => {
  const p = paintEyes({ ...REST, ...over }, o);
  return sampleEyes(p.img, 640, 480, 3, p.pts)!;
});
const ratios = (over: Partial<Pose>, o: Paint = {}, closing: Paint = o) => {
  const c = eyeChange(patches(12, over, o), patches(3, { ...over, eyesClosed: true }, closing))!;
  return [c.closed[0] / c.open[0], c.closed[1] / c.open[1]];
};

describe('eye change: one person against themselves', () => {
  it.each([['light', 200], ['medium', 130], ['dark', 60], ['very dark', 40]])('%s skin: closing bare eyes stands out', (_, skin) => {
    expect(Math.min(...ratios({}, { skin }))).toBeGreaterThan(3);
  });

  it.each([200, 60])('dark lenses on skin %i: closing changes nothing', (skin) => {
    expect(Math.max(...ratios({ shades: true }, { skin }))).toBeLessThan(1.5);
  });

  it('a camera that changes exposure is not a closed eye', () => {
    const c = eyeChange(patches(12, {}), patches(3, {}, { gain: 0.7 }))!;
    expect(Math.max(c.closed[0] / c.open[0], c.closed[1] / c.open[1])).toBeLessThan(2);
  });

  it('blinks among the open frames do not hide the closing', () => {
    const c = eyeChange([...patches(9, {}), ...patches(3, { eyesClosed: true })], patches(3, { eyesClosed: true }))!;
    expect(Math.min(c.closed[0] / c.open[0], c.closed[1] / c.open[1])).toBeGreaterThan(3);
  });

  it('says nothing from too few frames, or when an eye leaves the picture', () => {
    expect(eyeChange(patches(3, {}), patches(3, {}))).toBeNull();
    expect(eyeChange(patches(12, {}), patches(1, {}))).toBeNull();
    expect(eyeChangeText(null)).toBe('none');
    const p = paintEyes(REST);
    expect(sampleEyes(p.img, 640, 480, 3, p.pts.map(q => ({ x: q.x - 270, y: q.y })))).toBeNull();
  });
});
