import { describe, it, expect, beforeAll } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { alignFace, CROP, FACE_MODEL, loadSface, unitLength, type FaceNet } from '../../src/core/face/sface.js';
import { MODEL_DIR } from './pool.js';

/**
 * The face model against numbers computed by ONNX Runtime from the file whose accuracy was measured
 * (research/2026-12-24/face-models-2.md): the same crop must give the same vector, or the measurements do not apply.
 */
const file = readFileSync(path.join(MODEL_DIR, `${FACE_MODEL}.bin`));
const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'face-net.golden.json'), 'utf8')) as { seeds: number[]; vectors: number[][] };
/** Any crop will do to compare two runtimes; no photograph of a person is kept in the repo. */
const pattern = (seed: number) => Float32Array.from({ length: CROP * CROP * 3 }, (_, i) =>
  Math.round(127.5 + 127.5 * Math.sin(seed + (i % 336) * 0.05 * seed) * Math.cos(Math.floor(i / 336) * 0.09)));

let net: FaceNet;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let tf: any;
beforeAll(async () => {
  const require = createRequire(import.meta.url);
  tf = require('@tensorflow/tfjs');
  const wasm = require('@tensorflow/tfjs-backend-wasm');
  wasm.setWasmPaths(path.join(path.dirname(require.resolve('@tensorflow/tfjs-backend-wasm/package.json')), 'dist') + path.sep);
  await tf.setBackend('wasm');
  await tf.ready();
  net = loadSface(tf, file);
});

describe('the face model', () => {
  it('is the exact file convert-sface.py builds: new weights need a new FACE_MODEL name', () => {
    expect(FACE_MODEL).toBe('sface-w8-1');
    expect(createHash('sha256').update(file).digest('hex')).toBe('ca88d24f82090b37e6569bb394ffbb1d218fab86c49dc6413266b6efcb542f89');
  });

  it('gives the measured model\'s vector for the same crop, at length 1, and frees its tensors', async () => {
    const before = tf.memory().numTensors;
    for (const [k, seed] of golden.seeds.entries()) {
      const v = await net.embed(pattern(seed));
      expect(Math.hypot(...v)).toBeCloseTo(1, 9);
      expect(Math.hypot(...v.map((x, i) => x - golden.vectors[k]![i]!))).toBeLessThan(1e-4);
    }
    expect(tf.memory().numTensors).toBe(before);
  });

  it('refuses a damaged, foreign or cut-short file', () => {
    expect(() => loadSface(tf, new TextEncoder().encode('<!doctype html>'))).toThrow('not an SFace');
    expect(() => loadSface(tf, file.subarray(0, file.length - 4))).toThrow();
    expect(() => loadSface(tf, new Uint8Array([...file, 0]))).toThrow('unexpected');
  });

  it('never returns a vector that is not a face: NaN and zero are errors', () => {
    expect(() => unitLength([NaN, 1])).toThrow();
    expect(() => unitLength([0, 0])).toThrow();
  });
});

describe('alignFace', () => {
  /** Landmarks that sit on the template after a turn, a scale and a shift. */
  const placed = (scale: number, turn: number, dx: number, dy: number) => {
    const five = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]]
      .map(([x, y]) => ({ x: scale * (x! * Math.cos(turn) - y! * Math.sin(turn)) + dx, y: scale * (x! * Math.sin(turn) + y! * Math.cos(turn)) + dy }));
    const pts = Array.from({ length: 68 }, () => ({ x: 0, y: 0 }));
    for (let i = 36; i < 42; i++) pts[i] = five[0]!;
    for (let i = 42; i < 48; i++) pts[i] = five[1]!;
    pts[30] = five[2]!; pts[48] = five[3]!; pts[54] = five[4]!;
    return pts;
  };
  const W = 320, H = 300;
  /** Red rises with x, green with y: a crop pixel tells where in the picture it came from. */
  const picture = (channels: 3 | 4) => Uint8Array.from({ length: W * H * channels }, (_, i) => {
    const p = Math.floor(i / channels), c = i % channels;
    return c === 0 ? (p % W) / 2 : c === 1 ? Math.floor(p / W) / 2 : 200;
  });

  it('undoes a turn, a scale and a shift, for JPEG and canvas pixels alike', () => {
    const s = 1.5, t = 0.3, pts = placed(s, t, 120, 20);
    const rgb = alignFace(picture(3), W, H, 3, pts), rgba = alignFace(picture(4), W, H, 4, pts);
    expect(rgba).toEqual(rgb);
    for (const [u, v] of [[56, 56], [30, 80], [90, 20]] as const) {
      const x = s * (u * Math.cos(t) - v * Math.sin(t)) + 120, y = s * (u * Math.sin(t) + v * Math.cos(t)) + 20;
      const o = (v * CROP + u) * 3;
      expect(Math.abs(rgb[o]! - x / 2)).toBeLessThan(0.6);
      expect(Math.abs(rgb[o + 1]! - y / 2)).toBeLessThan(0.6);
      expect(rgb[o + 2]).toBeCloseTo(200, 3);
    }
  });

  it('fills what lies outside the picture with grey, and degenerate landmarks end as an error, not a face', async () => {
    expect(alignFace(picture(3), W, H, 3, placed(1, 0, -500, 0))[0]).toBe(127);
    const none = alignFace(picture(3), W, H, 3, Array.from({ length: 68 }, () => ({ x: 5, y: 5 })));
    await expect(net.embed(none)).rejects.toThrow('no usable vector');
  });
});
