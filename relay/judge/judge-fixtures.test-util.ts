/**
 * A scripted "person" for the judge tests: frames are a valid JPEG header
 * (so frameAllowed passes) followed by the pose the fake detector reads back,
 * and the person follows the judge's cues with a reaction delay, as a human
 * does. Landmarks are built so the pure modules' metrics come out where a real
 * face's would: perspective shape rising on approach (FaceMetrics.shape), a
 * pivoting head turn, and so on. Not a test file (vitest collects *.test.ts).
 */
import type { Analyzer, Detection } from './analyzer.js';
import type { Frame, FrameSource } from './frames.js';
import type { CaptureCue } from '../../src/core/face/cues.js';
import type { Point } from '../../src/core/face/landmarks.js';
import { sampleEyes } from '../../src/core/face/eye-patch.js';

export interface Pose {
  /** Outer-eye span in px on a 640×480 feed (frac = span / 480). */
  span: number;
  /** false = a flat picture: the shape does not change with distance. */
  depth: boolean;
  smile: boolean; mouth: boolean; brows: boolean; eyesClosed: boolean; turn: boolean;
  faces: number;
  /** Which human (the fake descriptor). */
  who: number;
  /** Dark lenses: the landmarks still "close", the picture does not change. */
  shades?: boolean;
}

export const REST: Pose = { span: 110, depth: true, smile: false, mouth: false, brows: false, eyesClosed: false, turn: false, faces: 1, who: 1 };

const HEADER = [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03];

let counter = 0;
/** A frame carrying `pose`; a counter keeps every frame's bytes distinct, as sensor noise does. */
export function frameOf(pose: Pose): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify({ ...pose, n: counter++ }));
  const out = new Uint8Array(HEADER.length + body.length);
  out.set(HEADER);
  out.set(body, HEADER.length);
  return out;
}

export function poseOf(bytes: Uint8Array): Pose | null {
  try { return JSON.parse(new TextDecoder().decode(bytes.subarray(HEADER.length))) as Pose; } catch { return null; }
}

/** 68 points whose metrics (landmarks.ts) read as `p`. */
export function landmarksOf(p: Pose): Point[] {
  const cx = 320, cy = 240;
  const s = p.span;
  // Perspective: eye span / jaw width rises ~3.4% per 1.25× approach on a real head; constant on a print.
  const shape = 0.62 * (p.depth ? Math.pow(s / 110, 0.15) : 1);
  const jaw = s / shape;
  const pts: Point[] = Array.from({ length: 68 }, () => ({ x: cx, y: cy }));
  pts[0] = { x: cx - jaw / 2, y: cy };
  pts[16] = { x: cx + jaw / 2, y: cy };
  pts[30] = { x: cx + (p.turn ? 0.25 * jaw : 0), y: cy + 0.45 * s };
  const eyeW = 0.27 * s;
  const h = (p.eyesClosed ? 0.45 : 1) * 0.3 * eyeW;
  const eyeY = cy;
  const eye = (base: number, x0: number) => {
    pts[base + 0] = { x: x0, y: eyeY };
    pts[base + 1] = { x: x0 + eyeW / 3, y: eyeY - h / 2 };
    pts[base + 2] = { x: x0 + 2 * eyeW / 3, y: eyeY - h / 2 };
    pts[base + 3] = { x: x0 + eyeW, y: eyeY };
    pts[base + 4] = { x: x0 + 2 * eyeW / 3, y: eyeY + h / 2 };
    pts[base + 5] = { x: x0 + eyeW / 3, y: eyeY + h / 2 };
  };
  // 36 (right outer) at cx − s/2, 45 (left outer) at cx + s/2.
  eye(36, cx - s / 2);
  eye(42, cx + s / 2 - eyeW);
  const browUp = p.brows ? 0.06 * s : 0;
  pts[19] = { x: cx - s / 3, y: eyeY - 0.28 * s - browUp };
  pts[24] = { x: cx + s / 3, y: eyeY - 0.28 * s - browUp };
  const mw = 0.55 * s + (p.smile ? 0.08 * s : 0);
  const my = cy + 0.75 * s;
  const lift = p.smile ? 0.03 * s : 0;
  pts[48] = { x: cx - mw / 2, y: my - lift };
  pts[54] = { x: cx + mw / 2, y: my - lift };
  const gap = (p.mouth ? 0.45 : 0.1) * mw;
  pts[51] = { x: cx, y: my - gap / 2 };
  pts[57] = { x: cx, y: my + gap / 2 };
  return pts;
}

/**
 * A face as a point of length 1 on a curve, `who` continuous along it: 0.1 apart is ~0.6 (one person ageing), 0.2 apart
 * is past MATCH_THRESHOLD, and whole numbers apart are strangers (~1.4).
 */
export function descriptorOf(who: number): number[] {
  return Array.from({ length: 64 }, (_, j) => 3 + (6 * j) / 63).flatMap(w => [Math.cos(w * who) / 8, Math.sin(w * who) / 8]);
}

/**
 * The picture around the eyes for `p`: skin, and per eye either a lens, a closed lid with its lash line, or an open
 * eye (white, iris). `skin` is brightness 0-255; `noise` is per pixel; `gain` is the camera's exposure.
 */
export function paintEyes(p: Pose, o: { skin?: number; noise?: number; gain?: number; jitter?: number } = {}): { img: Uint8ClampedArray; pts: Point[] } {
  const { skin = 150, noise = 3, gain = 1, jitter = 0.7 } = o;
  const w = 640, h = 480, img = new Uint8ClampedArray(w * h * 3).fill(skin * gain);
  const pts = landmarksOf(p);
  for (const [a, b] of [[pts[36]!, pts[39]!], [pts[42]!, pts[45]!]] as const) {
    const cx = (a.x + b.x) / 2, cy = a.y, half = (b.x - a.x) / 2;
    for (let y = Math.floor(cy - half * 1.4); y <= cy + half * 1.4; y++) for (let x = Math.floor(cx - half * 1.8); x <= cx + half * 1.8; x++) {
      const u = (x - cx) / half, v = (y - cy) / half;
      let c = skin;
      if (p.shades) c = 18 + 6 * u;
      else if (p.eyesClosed) c = Math.abs(v - 0.15 * (1 - u * u)) < 0.07 && Math.abs(u) < 1 ? skin * 0.45 : skin * 0.95;
      else if (Math.abs(v) < 0.42 * (1 - u * u)) c = u * u + v * v < 0.16 ? 35 : skin * 0.5 + 105;
      for (let k = 0; k < 3; k++) img[(y * w + x) * 3 + k] = (c + (Math.random() - 0.5) * 2 * noise) * gain;
    }
  }
  return { img, pts: pts.map(q => ({ x: q.x + (Math.random() - 0.5) * 2 * jitter, y: q.y + (Math.random() - 0.5) * 2 * jitter })) };
}

/** The detector, read back from the frame: as deterministic as a pinned wasm build should be. */
export class FakeAnalyzer implements Analyzer {
  readonly size = 1;
  readonly frameMs = null;
  calls = 0;
  async analyze(jpeg: Uint8Array, _inputSize: number, withDescriptor: boolean): Promise<Detection | null> {
    this.calls++;
    const p = poseOf(jpeg);
    if (!p) return null;
    const base = { width: 640, height: 480, luma: 120 };
    if (p.faces !== 1) return { ...base, count: p.faces };
    const picture = paintEyes(p);
    return { ...base, count: 1, pts: landmarksOf(p), eyes: sampleEyes(picture.img, 640, 480, 3, picture.pts) ?? undefined, descriptor: withDescriptor ? descriptorOf(p.who) : undefined };
  }
}

/**
 * A person in front of the camera: answers each `next()` with a fresh frame of
 * what they are doing now, following the last cue after `reactMs`. Keeps every
 * frame it handed out, in order — the frames the judge analysed.
 */
export class ScriptedPerson implements FrameSource {
  closed = false;
  readonly used: Uint8Array[] = [];
  private cue: CaptureCue | null = null;
  private cueAt = 0;
  private pose: Pose;
  /** Overrides applied to every frame (a second face, a different human, a print). */
  constructor(private readonly over: Partial<Pose> = {}, private readonly reactMs = 250) {
    this.pose = { ...REST, ...over };
  }

  onCue = (cue: CaptureCue): void => {
    if (!this.cue || cue.label !== this.cue.label || cue.guide !== this.cue.guide) this.cueAt = Date.now();
    this.cue = cue;
  };

  async next(): Promise<Frame | null> {
    if (this.closed) return null;
    await new Promise(r => setTimeout(r, 5));
    const c = this.cue;
    const reacted = c && Date.now() - this.cueAt >= this.reactMs;
    const p: Pose = { ...this.pose, smile: false, mouth: false, brows: false, eyesClosed: false, turn: false };
    if (c && reacted) {
      if (c.guide === 'depth' && c.depth && c.state !== 'ok') p.span = c.depth === 'in' ? 140 : 108;
      if (c.guide === 'smile') p.smile = true;
      if (c.guide === 'mouth') p.mouth = true;
      if (c.guide === 'brow') p.brows = true;
      if (c.guide === 'eyes') p.eyesClosed = true;
      if (c.guide === 'turn') p.turn = true;
    }
    this.pose = { ...p, ...this.over, span: p.span };
    const bytes = frameOf(this.pose);
    this.used.push(bytes);
    return { bytes, seq: this.used.length - 1 };
  }
}
