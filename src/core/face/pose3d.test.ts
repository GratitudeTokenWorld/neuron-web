// The head measured in space (pose3d.ts), on made-up points with a known turn: the arithmetic, not real faces.
import { expect, test } from 'vitest';
import type { Point } from './landmarks';
import { headPose, headShape, KEPT, PoseLog } from './pose3d';

const SIZE = { width: 640, height: 480 };
type Head = { nose?: number; f?: number };
/** Six points of a head (cm from the nose tip), or of a photo of it (`flat`), turned `deg` about an axis `axis` cm behind, `away` cm from the camera. */
function seen(deg: number, o: Head & { away?: number; flat?: boolean; axis?: number; pitch?: number; slide?: number } = {}): Point[] {
  const { nose = 1, f = 512, away = 45, flat = false, axis = flat ? 0 : 11, pitch = 0, slide = 0 } = o;
  const pts: Point[] = Array.from({ length: 68 }, () => ({ x: 0, y: 0 }));
  const head: Record<number, [number, number, number]> = { 30: [0, 0, 0], 8: [0, 6.6, 1.3], 36: [-4.5, -3.4, 2.7], 45: [4.5, -3.4, 2.7], 48: [-3, 2.5, 2.5], 54: [3, 2.5, 2.5] };
  const a = (-deg * Math.PI) / 180, b = (pitch * Math.PI) / 180;
  for (const [i, [x, y, z]] of Object.entries(head)) {
    const z0 = (flat ? 0 : z * nose) - axis;
    const y1 = y * Math.cos(b) - z0 * Math.sin(b), z1 = y * Math.sin(b) + z0 * Math.cos(b);
    const X = x * Math.cos(a) + z1 * Math.sin(a) + slide, Z = z1 * Math.cos(a) - x * Math.sin(a) + axis + away;
    pts[+i] = { x: 320 + (f * X) / Z, y: 240 + (f * y1) / Z };
  }
  return pts;
}

test('a turn reads as its degrees, near or far, on other cameras and with a longer or shorter nose', () => {
  for (const [o, off] of [[{}, 2], [{ away: 30 }, 2], [{ away: 70 }, 2], [{ f: 400 }, 4], [{ f: 700 }, 4], [{ nose: 0.8 }, 9], [{ nose: 1.2 }, 9]] as [Parameters<typeof seen>[1], number][]) {
    const shape = headShape([seen(0, o)], SIZE)!;
    for (const deg of [-45, -30, -15, 0, 15, 30, 45]) {
      const p = headPose(shape, seen(deg, { ...o, slide: 2 }), SIZE)!;
      expect(Math.abs(p.yaw - deg) <= off, `${JSON.stringify(o)} ${deg}: read ${p.yaw.toFixed(1)}`).toBe(true);
    }
  }
});

test('coming closer is no turn, and shows no depth to speak of', () => {
  const shape = headShape([seen(0)], SIZE)!;
  for (const away of [30, 60, 80]) {
    const p = headPose(shape, seen(0, { away }), SIZE)!;
    expect(Math.abs(p.yaw) < 1 && Math.abs(p.cm - away) < 1 && p.depth < 0.02, JSON.stringify(p)).toBe(true);
  }
});

test('a flat picture, however it is turned, tilted or moved, leaves less depth than any turn of a real head', () => {
  const photo = headShape([seen(0, { flat: true })], SIZE)!, head = headShape([seen(0)], SIZE)!;
  let flatMost = 0, realLeast = Infinity;
  for (const deg of [-40, -30, -20, 20, 30, 40]) {
    for (const pitch of [-15, 0, 15]) flatMost = Math.max(flatMost, headPose(photo, seen(deg, { flat: true, pitch, slide: 4 }), SIZE)!.depth);
    realLeast = Math.min(realLeast, headPose(head, seen(deg), SIZE)!.depth);
  }
  expect(realLeast > 2 * flatMost, `real ${realLeast.toFixed(3)}, flat ${flatMost.toFixed(3)}`).toBe(true);
});

test('the log keeps the newest few of each stage: a long distance step crowds nothing out, and clear() leaves none', () => {
  const log = new PoseLog();
  log.add(seen(0), SIZE); // no stage: not kept
  for (const [stage, n, deg] of [['sweep', 900, 0], ['base', 30, 0], ['turn', 20, 30], ['hold', 5, 0]] as const) {
    log.stage = stage;
    for (let i = 0; i < n; i++) log.add(seen(deg), SIZE);
  }
  expect(log.text()).toMatch(new RegExp(`^turn:(29|30|31)/.* n=${KEPT.sweep}\\+${KEPT.base}\\+20\\+5$`));
  log.clear();
  expect(log.text()).toBe('none');
});
