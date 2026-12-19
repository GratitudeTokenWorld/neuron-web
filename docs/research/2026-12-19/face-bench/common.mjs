// Shared setup for the D14 face-judging benchmark (stages.mjs, check-sim.mjs).
// Matches the app (src/core/face-verify.ts): face-api 1.7.15 on tfjs 4.22.0,
// tiny face detector at scoreThreshold 0.3 (SOLO_SCORE), inputSize 320
// (capture, calibration, actions) or 224 (holdPresence, blink), 68 landmarks,
// recognition descriptor on the aligned crop. Backend: WebAssembly (SIMD).
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

export const W = 640, H = 480;
export const SOLO_SCORE = 0.3;            // src/core/face-verify.ts:285
export const BACKEND = process.env.BACKEND || 'wasm';

export const tf = require('@tensorflow/tfjs');
const wasm = require('@tensorflow/tfjs-backend-wasm');
// One check per thread (the WOTLK shape in PROPOSALS D14); also keeps
// process-level concurrency the only parallelism being measured.
if (typeof wasm.setThreadsCount === 'function') wasm.setThreadsCount(1);
export const faceapi = require('@vladmandic/face-api/dist/face-api.node-wasm.js');

export let sharp = null;
try { sharp = require('sharp'); sharp.concurrency(1); sharp.cache(false); } catch { /* optional */ }
export let jpegjs = null;
try { jpegjs = require('jpeg-js'); } catch { /* optional */ }

export async function init() {
  const t0 = performance.now();
  await tf.setBackend(BACKEND);
  await tf.ready();
  const models = process.env.MODELS || path.join(here, 'models');
  await faceapi.nets.tinyFaceDetector.loadFromDisk(models);
  await faceapi.nets.faceLandmark68Net.loadFromDisk(models);
  await faceapi.nets.faceRecognitionNet.loadFromDisk(models);
  const info = {
    backend: tf.getBackend(),
    tfjs: tf.version?.tfjs,
    faceapi: faceapi.version,
    node: process.version,
    initMs: +(performance.now() - t0).toFixed(1),
    rssAfterLoadMB: Math.round(process.memoryUsage().rss / 1048576),
  };
  if (BACKEND === 'wasm') {
    info.wasmSimd = await tf.env().getAsync('WASM_HAS_SIMD_SUPPORT');
    info.wasmMultithread = await tf.env().getAsync('WASM_HAS_MULTITHREAD_SUPPORT');
  }
  return info;
}

// ── Synthetic frames: no real person is depicted or downloaded ─────────────
// Network cost is content-independent (fixed-size convolutions after a resize
// to inputSize); JPEG size is NOT, so callers report sizes across noise levels.
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 640x480 RGB: a shaded wall, value-noise texture, six blocks (furniture), a
 *  skin-toned ellipse with darker eye/mouth marks, Gaussian sensor noise. */
export function synthFrame(seed = 1, noiseSigma = 4) {
  const rnd = mulberry32(seed);
  const gauss = () => {
    let u = 0; while (u === 0) u = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
  };
  const gx = 17, gy = 13;
  const grid = Float32Array.from({ length: gx * gy }, () => rnd());
  const rects = Array.from({ length: 6 }, () => ({
    x: rnd() * W, y: rnd() * H, w: 60 + rnd() * 200, h: 60 + rnd() * 200,
    c: [rnd() * 255, rnd() * 255, rnd() * 255],
  }));
  const cx = W / 2 + (rnd() - 0.5) * 40, cy = H / 2, rx = 95, ry = 125;
  const buf = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const fx = (x / W) * (gx - 1), fy = (y / H) * (gy - 1);
      const ix = Math.floor(fx), iy = Math.floor(fy), ax = fx - ix, ay = fy - iy;
      const g = (i, j) => grid[Math.min(gy - 1, j) * gx + Math.min(gx - 1, i)];
      const tex = (g(ix, iy) * (1 - ax) + g(ix + 1, iy) * ax) * (1 - ay)
        + (g(ix, iy + 1) * (1 - ax) + g(ix + 1, iy + 1) * ax) * ay;
      let c = [150 + 40 * y / H + 40 * tex - 20, 140 + 30 * x / W + 40 * tex - 20, 120 + 40 * tex - 20];
      for (const r of rects) {
        if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) c = r.c.map((v) => v * (0.8 + 0.2 * tex));
      }
      const ex = (x - cx) / rx, ey = (y - cy) / ry;
      if (ex * ex + ey * ey < 1) {
        const shade = 1 - 0.25 * ex * ex;
        c = [205 * shade, 160 * shade, 135 * shade];
        const eye = (ox) => ((x - (cx + ox)) / 16) ** 2 + ((y - (cy - 25)) / 8) ** 2 < 1;
        if (eye(-35) || eye(35)) c = [60, 45, 40];
        if (Math.abs(y - (cy + 55)) < 4 && Math.abs(x - cx) < 30) c = [150, 80, 80];
      }
      const o = (y * W + x) * 3;
      for (let k = 0; k < 3; k++) {
        const v = c[k] + (noiseSigma ? gauss() * noiseSigma : 0);
        buf[o + k] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
    }
  }
  return buf;
}

/** Browser canvas.toBlob('image/jpeg', 0.8) analogue (libjpeg-turbo, 4:2:0). */
export async function encodeJpeg(rgb, quality = 80) {
  return sharp(Buffer.from(rgb.buffer, rgb.byteOffset, rgb.byteLength), { raw: { width: W, height: H, channels: 3 } })
    .jpeg({ quality, chromaSubsampling: '4:2:0' }).toBuffer();
}

/** JPEG bytes -> int32 HxWx3 tensor (tf.browser.fromPixels also yields int32). */
export async function decodeSharp(jpeg) {
  const { data, info } = await sharp(jpeg).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return tf.tensor3d(new Int32Array(data), [info.height, info.width, 3], 'int32');
}
export function decodeJpegJs(jpeg) {
  const img = jpegjs.decode(jpeg, { useTArray: true, formatAsRGBA: false });
  return tf.tensor3d(new Int32Array(img.data), [img.height, img.width, 3], 'int32');
}

// A face-sized box in the 640x480 frame. The detector finds no face in a
// synthetic frame, so landmark and descriptor nets are timed on crops from
// these boxes exactly as face-api's composed tasks do (extractFaceTensors).
export const FACE_BOX = () => new faceapi.Rect(200, 110, 240, 260);
export const ALIGNED_BOX = () => new faceapi.Rect(205, 120, 230, 230);

export const detOpts = (inputSize) => new faceapi.TinyFaceDetectorOptions({ inputSize, scoreThreshold: SOLO_SCORE });

export async function detect(t, inputSize = 320) {
  return faceapi.nets.tinyFaceDetector.locateFaces(t, detOpts(inputSize));
}
export async function landmarks(t) {
  const [face] = await faceapi.extractFaceTensors(t, [FACE_BOX()]);
  try { return await faceapi.nets.faceLandmark68Net.detectLandmarks(face); } finally { face.dispose(); }
}
export async function descriptor(t) {
  const [face] = await faceapi.extractFaceTensors(t, [ALIGNED_BOX()]);
  try { return await faceapi.nets.faceRecognitionNet.computeFaceDescriptor(face); } finally { face.dispose(); }
}

export function stats(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const n = s.length;
  const rank = (p) => s[Math.max(0, Math.ceil(p * n) - 1)];
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const r = (v) => +v.toFixed(2);
  return { n, median: r(rank(0.5)), p95: r(rank(0.95)), mean: r(mean), min: r(s[0]), max: r(s[n - 1]) };
}
