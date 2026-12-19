// Per-stage cost of judging one 640x480 frame, single process, back to back.
// Usage: node stages.mjs > out/stages.json   (env: ITERS=200 WARM=20 BACKEND=wasm)
import {
  tf, faceapi, sharp, jpegjs, init, synthFrame, encodeJpeg, decodeSharp, decodeJpegJs,
  detect, landmarks, descriptor, stats, W, H,
} from './common.mjs';

const ITERS = Number(process.env.ITERS || 200);
const WARM = Number(process.env.WARM || 20);

async function bench(name, fn, iters = ITERS) {
  for (let i = 0; i < WARM; i++) await fn(i);
  const before = tf.memory().numTensors;
  const ms = [];
  const cpu0 = process.cpuUsage();
  const w0 = performance.now();
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    await fn(i);
    ms.push(performance.now() - t0);
  }
  const wall = performance.now() - w0;
  const cpu = process.cpuUsage(cpu0);
  const leaked = tf.memory().numTensors - before;
  const s = { stage: name, ...stats(ms), cpuCoreFrac: +(((cpu.user + cpu.system) / 1000) / wall).toFixed(3), leakedTensors: leaked };
  process.stderr.write(`${JSON.stringify(s)}\n`);
  return s;
}

const info = await init();
process.stderr.write(`${JSON.stringify(info)}\n`);

// JPEG size per synthetic frame (content-dependent: reported per noise level).
const jpegSizes = {};
for (const sigma of [0, 2, 4, 8]) {
  const sizes = [];
  for (let seed = 1; seed <= 4; seed++) sizes.push((await encodeJpeg(synthFrame(seed, sigma), 80)).length);
  jpegSizes[`sigma${sigma}`] = { bytes: sizes, mean: Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length) };
}

const POOL = 8;
const rgbPool = Array.from({ length: POOL }, (_, i) => synthFrame(i + 1, 4));
const jpegPool = await Promise.all(rgbPool.map((rgb) => encodeJpeg(rgb, 80)));
const tensor = await decodeSharp(jpegPool[0]);

const results = [];
results.push(await bench('jpeg_encode_q80_sharp', (i) => encodeJpeg(rgbPool[i % POOL], 80), 100));
if (sharp) results.push(await bench('decode_sharp_to_tensor', async (i) => (await decodeSharp(jpegPool[i % POOL])).dispose()));
if (jpegjs) results.push(await bench('decode_jpegjs_to_tensor', async (i) => decodeJpegJs(jpegPool[i % POOL]).dispose()));
results.push(await bench('detect_tiny_320', () => detect(tensor, 320)));
results.push(await bench('detect_tiny_224', () => detect(tensor, 224)));
results.push(await bench('detectAllFaces_320_withLandmarks_composed_noface', () =>
  faceapi.detectAllFaces(tensor, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.3 })).withFaceLandmarks()));
results.push(await bench('extract_crop_plus_landmarks68', () => landmarks(tensor)));
results.push(await bench('extract_aligned_plus_descriptor', () => descriptor(tensor)));
// Composites: what a judging relay does per streamed frame.
results.push(await bench('FRAME_judged_decode_detect320_landmarks', async (i) => {
  const t = await decodeSharp(jpegPool[i % POOL]);
  try { await detect(t, 320); await landmarks(t); } finally { t.dispose(); }
}));
results.push(await bench('FRAME_capture_decode_detect320_landmarks_descriptor', async (i) => {
  const t = await decodeSharp(jpegPool[i % POOL]);
  try { await detect(t, 320); await landmarks(t); await descriptor(t); } finally { t.dispose(); }
}, 100));
results.push(await bench('FRAME_hold_decode_detect224_landmarks', async (i) => {
  const t = await decodeSharp(jpegPool[i % POOL]);
  try { await detect(t, 224); await landmarks(t); } finally { t.dispose(); }
}));
tensor.dispose();

const ru = process.resourceUsage();
console.log(JSON.stringify({
  info, frame: { width: W, height: H }, iters: ITERS, warm: WARM, jpegQ80Bytes: jpegSizes,
  results, maxRssMB: Math.round(ru.maxRSS / 1024), rssEndMB: Math.round(process.memoryUsage().rss / 1048576),
  numTensorsEnd: tf.memory().numTensors,
}, null, 1));
