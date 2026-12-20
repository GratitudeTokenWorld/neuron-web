/**
 * How often the judge's detector finds a real face in the frames a client streams, by face size and by how
 * close the face outline is to the frame edge — the measurement behind DETECT_MAX_FRAC, EDGE_ROOM_MIN,
 * START_MAX_FRAC (src/core/face/calibration.ts) and the second look at the other input size
 * (relay/judge/session.ts otherInput). TESTPLAN T1 log, 2026-12-20.
 *
 *   npx tsx scripts/judge-detect-rate.mts            (~25 min on a laptop; one worker)
 *
 * Faces: the 18 frontal faces (score ≥ 0.6 at input 608) in face-api's own demo photos
 * (node_modules/@vladmandic/face-api/demo/sample1-6.jpg) — real faces, nothing of ours. Each is re-framed as a
 * 640×480 frame at a target eye span (frac = span / 480, as landmarks.ts measures it) and eye height, bilinear,
 * encoded as JPEG q85 (the client's STREAM_QUALITY), and analysed by the relay's own worker pool at 320 and 224.
 * Caveat: faces above frac ~0.3 are UPSCALED from the photo (×1.3–2.1), softer than a webcam at that distance.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { JudgePool } from '../relay/judge/pool.js';

const require = createRequire(import.meta.url);
const jpeg = require('jpeg-js');
const DEMO = path.join(path.dirname(require.resolve('@vladmandic/face-api/package.json')), 'demo');
type Src = { w: number; h: number; d: Uint8Array };
type Face = { src: Src; ex: number; ey: number; span: number; jawW: number; chin: number; left: number; right: number; top: number };

async function findFaces(): Promise<Face[]> {
  const tf = require('@tensorflow/tfjs');
  const wasm = require('@tensorflow/tfjs-backend-wasm');
  const api = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
  wasm.setWasmPaths(path.join(path.dirname(require.resolve('@tensorflow/tfjs-backend-wasm/package.json')), 'dist') + path.sep);
  await tf.setBackend('wasm'); await tf.ready();
  const models = path.join(process.cwd(), 'public', 'models');
  await api.nets.tinyFaceDetector.loadFromDisk(models);
  await api.nets.faceLandmark68Net.loadFromDisk(models);
  const out: Face[] = [];
  for (let i = 1; i <= 6; i++) {
    const im = jpeg.decode(readFileSync(path.join(DEMO, `sample${i}.jpg`)), { useTArray: true, formatAsRGBA: false, maxMemoryUsageInMB: 1024 });
    const src: Src = { w: im.width, h: im.height, d: im.data };
    const t = tf.tensor3d(im.data, [im.height, im.width, 3], 'int32');
    const dets = await api.detectAllFaces(t, new api.TinyFaceDetectorOptions({ inputSize: 608, scoreThreshold: 0.6 })).withFaceLandmarks();
    t.dispose();
    for (const f of dets as { landmarks: { positions: { x: number; y: number }[] } }[]) {
      const p = f.landmarks.positions, jaw = p.slice(0, 17);
      const ex = (p[36]!.x + p[45]!.x) / 2, ey = (p[36]!.y + p[45]!.y) / 2;
      out.push({
        src, ex, ey, span: Math.hypot(p[45]!.x - p[36]!.x, p[45]!.y - p[36]!.y), jawW: Math.hypot(p[16]!.x - p[0]!.x, p[16]!.y - p[0]!.y),
        chin: Math.max(...jaw.map(q => q.y)) - ey, left: ex - Math.min(...jaw.map(q => q.x)), right: Math.max(...jaw.map(q => q.x)) - ex,
        top: ey - Math.min(p[19]!.y, p[24]!.y),
      });
    }
  }
  return out;
}

/** The face at eye span `frac`×480, eyes at (320 + dx·480, eyeY·480), as a q85 JPEG. */
function frame(f: Face, frac: number, dx: number, eyeY: number): Uint8Array {
  const W = 640, H = 480, k = f.span / (frac * 480), tx = 320 + dx * 480, ty = eyeY * 480, { w, h, d } = f.src;
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const sx = f.ex + (x - tx) * k, sy = f.ey + (y - ty) * k, o = (y * W + x) * 4;
    out[o + 3] = 255;
    const x0 = Math.floor(sx), y0 = Math.floor(sy);
    if (x0 < 0 || y0 < 0 || x0 + 1 >= w || y0 + 1 >= h) { out[o] = out[o + 1] = out[o + 2] = 128; continue; }
    const fx = sx - x0, fy = sy - y0;
    for (let c = 0; c < 3; c++) {
      const p = (yy: number, xx: number) => d[(yy * w + xx) * 3 + c]!;
      out[o + c] = Math.round(p(y0, x0) * (1 - fx) * (1 - fy) + p(y0, x0 + 1) * fx * (1 - fy) + p(y0 + 1, x0) * (1 - fx) * fy + p(y0 + 1, x0 + 1) * fx * fy);
    }
  }
  return new Uint8Array(jpeg.encode({ data: out, width: W, height: H }, 85).data);
}

const faces = await findFaces();
const med = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1]!;
console.log(`${faces.length} faces; eye span / jaw width median ${med(faces.map(f => f.span / f.jawW)).toFixed(3)}`);
const pool = await JudgePool.start(1, () => {});
const bins = ['< -0.2', '-0.2–0', '0–0.15', '0.15–0.3', '≥ 0.3'];
const binOf = (r: number) => (r < -0.2 ? 0 : r < 0 ? 1 : r < 0.15 ? 2 : r < 0.3 ? 3 : 4);
const byRoom = bins.map(() => ({ n: 0, a: 0, b: 0, either: 0 }));
console.log('frac\teyeY\tn\t320\t224\teither');
for (const frac of [0.2, 0.25, 0.3, 0.34, 0.38, 0.42, 0.46, 0.5]) for (const eyeY of [0.34, 0.42, 0.5, 0.58]) {
  let n = 0, a = 0, b = 0, either = 0;
  for (const dx of [0, -0.14]) for (const f of faces) {
    const bytes = frame(f, frac, dx, eyeY);
    const k = f.span / (frac * 480), sp = frac * 480, tx = 320 + dx * 480, ty = eyeY * 480;
    const room = Math.min((480 - (ty + f.chin / k)) / sp, (tx - f.left / k) / sp, (640 - (tx + f.right / k)) / sp, (ty - f.top / k) / sp);
    const hit = async (s: number) => { const r = await pool.analyze(bytes, s, false); return r?.count === 1 && !!r.pts ? 1 : 0; };
    const h320 = await hit(320), h224 = await hit(224), bin = byRoom[binOf(room)]!;
    n++; a += h320; b += h224; either += h320 | h224;
    bin.n++; bin.a += h320; bin.b += h224; bin.either += h320 | h224;
  }
  console.log(`${frac}\t${eyeY}\t${n}\t${a}\t${b}\t${either}`);
}
console.log('\nroom to frame edge (eye spans)\tn\t320\t224\teither');
byRoom.forEach((r, i) => console.log(`${bins[i]}\t${r.n}\t${(r.a / r.n).toFixed(2)}\t${(r.b / r.n).toFixed(2)}\t${(r.either / r.n).toFixed(2)}`));
await pool.close();
