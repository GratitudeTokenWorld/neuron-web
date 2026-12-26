/**
 * One judge worker process (pool.ts): decodes a streamed JPEG and runs
 * face-api (WebAssembly) on it — every face and 68 landmarks — and the face model
 * (face/sface.ts) when asked. Attacker bytes are parsed HERE, never in the relay: this process
 * runs under Node's permission model (read access to the code and models only,
 * no writes, no child processes, no addons) with an empty environment, so a
 * decoder bug cannot reach the relay's keys, shares or face DB (d0-d14 §8 #28).
 *
 * Plain Node (type stripping), not tsx: erasable syntax only, and three files of the
 * repo are imported (face/sface.ts, eye-patch.ts, contrast.ts, which import nothing), so the permission set stays
 * these four files + node_modules + the model weights. The models are the client's own (`public/models`).
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { alignFace, FACE_MODEL, loadSface } from '../../src/core/face/sface.ts';
import { sampleEyes } from '../../src/core/face/eye-patch.ts';
import { localContrast } from '../../src/core/face/contrast.ts';

const require = createRequire(import.meta.url);

type Pt = { x: number; y: number };
type Box = { x: number; y: number; width: number; height: number };
type Det = { detection: { box: Box; score: number }; landmarks?: { positions: Pt[] } };

/** Score floor for the one-face gate (face-verify.ts SOLO_SCORE): a face on a screen scores lower, and this gate exists to see it. */
const SOLO_SCORE = 0.3;

/**
 * Boxes that mostly cover each other are one face found twice (ported from
 * WOTLK.FUN's face/detector.ts, which saw a single close face reported as two);
 * a second real face elsewhere in the picture still counts.
 */
export function distinctFaces<T extends { detection: { box: Box; score: number } }>(dets: T[]): T[] {
  const kept: T[] = [];
  for (const d of [...dets].sort((a, b) => b.detection.score - a.detection.score)) {
    const a = d.detection.box;
    const same = kept.some((k) => {
      const b = k.detection.box;
      const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      return w > 0 && h > 0 && (w * h) / Math.min(a.width * a.height, b.width * b.height) > 0.5;
    });
    if (!same) kept.push(d);
  }
  return kept;
}

/**
 * For the log of a multi-face abort only: how the runner-up box relates to the best one — its score, the share of
 * the smaller box the two overlap (0 = apart, > 0.5 would have been merged above), and its size relative to the
 * best. Tells a real second face (apart, similar size) from a split detection of one turned head. Numbers, no image.
 */
export function secondFace(dets: { detection: { box: Box; score: number } }[]): { score: number; overlap: number; size: number } {
  const [a, b] = [...dets].sort((x, y) => y.detection.score - x.detection.score).map(d => d.detection);
  const w = Math.min(a.box.x + a.box.width, b.box.x + b.box.width) - Math.max(a.box.x, b.box.x);
  const h = Math.min(a.box.y + a.box.height, b.box.y + b.box.height) - Math.max(a.box.y, b.box.y);
  const areaA = a.box.width * a.box.height, areaB = b.box.width * b.box.height;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { score: r(b.score), overlap: r(w > 0 && h > 0 ? (w * h) / Math.min(areaA, areaB) : 0), size: r(areaB / areaA) };
}

async function load(modelDir: string) {
  const tf = require('@tensorflow/tfjs');
  const wasm = require('@tensorflow/tfjs-backend-wasm');
  const api = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
  const pkg = (name: string) => path.dirname(require.resolve(`${name}/package.json`));
  wasm.setWasmPaths(path.join(pkg('@tensorflow/tfjs-backend-wasm'), 'dist') + path.sep);
  await tf.setBackend('wasm');
  await tf.ready();
  await api.nets.tinyFaceDetector.loadFromDisk(modelDir);
  await api.nets.faceLandmark68Net.loadFromDisk(modelDir);
  const faceNet = loadSface(tf, readFileSync(path.join(modelDir, `${FACE_MODEL}.bin`)));
  const jpeg = require('jpeg-js');
  return { tf, api, jpeg, faceNet };
}

/** Mean luma 0-255 (sampled): words a miss as "too dark" instead of "no face". */
function lumaOf(width: number, height: number, rgb: Uint8Array): number {
  let sum = 0, n = 0;
  const step = Math.max(1, Math.floor((width * height) / 3072));
  for (let i = 0; i < width * height; i += step, n++) {
    const o = i * 3;
    sum += 0.2126 * rgb[o] + 0.7152 * rgb[o + 1] + 0.0722 * rgb[o + 2];
  }
  return n ? sum / n : -1;
}

type Job = { id: number; jpeg: Uint8Array; inputSize: number; withDescriptor: boolean; look: 'plain' | 'contrast' };

async function main() {
  const modelDir = process.argv[2];
  if (!modelDir || !process.send) throw new Error('usage: forked with the model directory');
  const { tf, api, jpeg, faceNet } = await load(modelDir);
  process.on('message', async (m: Job) => {
    let result: unknown = null;
    try {
      const bytes = m.jpeg; // a Uint8Array: the pool forks with `serialization: 'advanced'`
      // Bounded twice: the relay checked the header (≤ 640×1280) before sending, and the decoder refuses more anyway.
      const img = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: false, maxMemoryUsageInMB: 64, maxResolutionInMP: 1 });
      const t = tf.tensor3d(img.data, [img.height, img.width, 3], 'int32');
      try {
        const options = new api.TinyFaceDetectorOptions({ inputSize: m.inputSize, scoreThreshold: SOLO_SCORE });
        let dets: Det[] = [];
        if (m.look !== 'contrast') dets = distinctFaces(await api.detectAllFaces(t, options).withFaceLandmarks() as Det[]);
        else {
          const copy = tf.tensor3d(localContrast(img.data, img.width, img.height), [img.height, img.width, 3], 'int32');
          try {
            const found = distinctFaces((await api.detectAllFaces(copy, options)).map((d: Det['detection']) => api.extendWithFaceDetection({}, d)) as Det[]);
            // One face: its landmarks come from the ORIGINAL picture. Several in the copy only stay what they were, a miss.
            if (found.length === 1) dets = await new api.DetectAllFaceLandmarksTask(found, t, false) as Det[];
          } finally {
            copy.dispose();
          }
        }
        const base = { width: img.width, height: img.height, luma: lumaOf(img.width, img.height, img.data) };
        if (dets.length > 1) result = { ...base, count: dets.length, second: secondFace(dets) };
        else if (dets.length !== 1 || !dets[0].landmarks) result = { ...base, count: dets.length };
        else {
          result = {
            ...base, count: 1,
            pts: dets[0].landmarks.positions.map((p) => ({ x: p.x, y: p.y })),
            eyes: sampleEyes(img.data, img.width, img.height, 3, dets[0].landmarks.positions) ?? undefined,
            descriptor: m.withDescriptor ? await faceNet.embed(alignFace(img.data, img.width, img.height, 3, dets[0].landmarks.positions)) : undefined,
          };
        }
      } finally {
        t.dispose();
      }
    } catch {
      result = null; // not a decodable JPEG, or the detector threw: a missed frame, never a dead worker
    }
    process.send!({ id: m.id, result });
  });
  process.send({ ready: true });
}

main().catch((e) => {
  // Only the message: a stack can carry paths, never frame data.
  process.stderr.write(`judge worker failed to start: ${(e as Error)?.message ?? e}\n`);
  process.exit(1);
});
