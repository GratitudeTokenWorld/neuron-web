// Use face-api's bundled tfjs via `faceapi.tf`: a separate @tensorflow/tfjs import
// made a second instance that re-registered every kernel.
//
// This file is the I/O layer of face capture: model loading, the camera, the
// detector, the canvas, the clock and the synthetic-face guards. Every DECISION
// (thresholds, pass/fail, progress bars, references, matching) lives in pure
// modules under ./face/ that take measurements as plain numbers and are tested
// there. The UI imports from here; pure callers (face-store, tests) import ./face/ directly.
import * as faceapi from '@vladmandic/face-api';
import { testFaceSeed, syntheticDescriptor, TEST_FACE_BUILD } from './test-face';
import { FrameGate } from './face/frame-gate';
import type { CaptureCue, ChallengeAction } from './face/cues';
import { noFaceMessage, DARK_LUMA, ONE_FACE, DIM_OR_UNSTEADY } from './face/cues';
import { debugMetrics, debugFrames, CONSOLE_LOG } from './face/debug';
import { type Point, type NeutralBaseline, metricsOf, rollDegrees } from './face/landmarks';
import {
  ENROLLMENT_SAMPLES, ENROLL_SPREAD_LIMIT, ENROLL_SPREAD_WARN,
  quantizeDescriptor, descriptorSpread, classifySpread, averageDescriptors,
} from './face/matching';
import { alignFace, CROP, FACE_MODEL, type FaceNet, loadSface } from './face/sface';
import { hashDescriptor } from './face/face-crypto';
import { type PresenceGuard, markSeen, absenceBroken, faceCountVerdict, noFaceCueDue } from './face/presence';
import { type CalibrationResult, type CalibrationStep, NeutralCalibrator, CALIBRATION_TIMEOUT_MS } from './face/calibration';
import { ACTION_TIMEOUT_MS, ChallengeDetector } from './face/challenges';

// ── Re-exported for the UI ─────────────────────────────────────────────────
export { type ChallengeAction, CHALLENGE_EXPRESSIONS, EXPRESSIONS_PER_RUN } from './face/cues';
export { newPresenceGuard } from './face/presence';
export { quantizeDescriptor } from './face/matching';
export { deriveFaceKey, deriveFaceRawBits, encryptWithFaceKey } from './face/face-crypto';

let modelsLoaded: Promise<void> | null = null;
/** Set by `loadModels`. */
let faceNet: FaceNet | null = null;

const MODEL_URL = '/models';

export interface FaceDescriptor {
  data: number[];
  capturedAt: number;
}

export interface FaceMap {
  canonical: number[];
  quantized: number[];
  hash: string;
  samples: number;
  createdAt: number;
}

// ──── Model Loading ────

/**
 * Load the three nets AND run each once (warmUp). Shared by every caller and
 * retried after a failure. The run matters since D14: the browser no longer
 * detects during a judged session, so the first inference used to be
 * faceMapFromFrames right after "Captured" — 6.1–7.8 s on a desktop, mostly
 * WebGL shader compile (MEASURED, scripts/facemap-cold.mts; 0.26–0.74 s once
 * warmed), longer on a phone GPU, with nothing on screen (TESTPLAN T1, 2026-12-20).
 */
export function loadModels(): Promise<void> {
  modelsLoaded ??= loadAndWarm().catch((e: unknown) => { modelsLoaded = null; throw e; });
  return modelsLoaded;
}

async function loadAndWarm(): Promise<void> {
  // Synthetic face: no detector runs, so skip the ~10 MB of weights.
  const seed = testFaceSeed();
  if (seed) { testFaceNotice(seed); return; }
  // face-api's typings list a subset of tfjs; the bundled namespace has ready().
  await (faceapi.tf as typeof faceapi.tf & { ready(): Promise<void> }).ready();
  await faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL);
  await faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL);
  const res = await fetch(`${MODEL_URL}/${FACE_MODEL}.bin`);
  if (!res.ok) throw new Error(`face model: HTTP ${res.status}`);
  faceNet = loadSface(faceapi.tf, new Uint8Array(await res.arrayBuffer()));
  await warmUp();
}

/**
 * One pass of each net at each input size the capture code uses: a tfjs WebGL
 * program is compiled per shape, on first use. A blank canvas finds no face,
 * so the landmark and face nets are run directly, not through detectAllFaces.
 */
async function warmUp(): Promise<void> {
  const t0 = performance.now();
  const c = document.createElement('canvas');
  c.width = 160; c.height = 160;
  const ctx = c.getContext('2d');
  if (ctx) { ctx.fillStyle = '#808080'; ctx.fillRect(0, 0, 160, 160); }
  for (const inputSize of [224, 320]) {
    await faceapi.nets.tinyFaceDetector.locateFaces(c, new faceapi.TinyFaceDetectorOptions({ inputSize, scoreThreshold: SOLO_SCORE }));
  }
  await faceapi.nets.faceLandmark68Net.detectLandmarks(c);
  await faceNet!.embed(new Float32Array(CROP * CROP * 3).fill(128));
  debugMetrics(`models warmed in ${Math.round(performance.now() - t0)} ms (backend ${(faceapi.tf as typeof faceapi.tf & { getBackend(): string }).getBackend()})`);
}

// ──── Synthetic face (⚠ DEV/TEST ONLY) ────

/**
 * Every camera entry point short-circuits on a synthetic face. The guards live
 * here, beside the capture code, not in callers: a bypass spread across call
 * sites is one missed branch from a test that exercises neither path.
 * `testFaceSeed()` is `null` in any real build (see test-face.ts).
 */
let announcedTestFace = false;
function testFaceNotice(seed: string): void {
  // Gated on the BAKED constant, not the seed, so the bundler can drop the body
  // and the warning text never ships (checked by grepping dist/).
  if (!TEST_FACE_BUILD) return;
  if (announcedTestFace) return;
  announcedTestFace = true;
  console.warn(`[face] ⚠ SYNTHETIC FACE ACTIVE (seed "${seed}") — liveness is NOT being checked. Dev builds only.`);
}

/** The FaceMap a capture would have produced, built by the real helpers. */
async function syntheticFaceMap(seed: string): Promise<FaceMap> {
  // Same construction as the tail of `enrollFace` — one source of truth for the
  // quantization and hash that key derivation and the relay's faceMapHash check read.
  const canonical = syntheticDescriptor(seed);
  const quantized = quantizeDescriptor(canonical);
  const hash = await hashDescriptor(quantized);
  return { canonical, quantized, hash, samples: ENROLLMENT_SAMPLES, createdAt: Date.now() };
}

// ──── Camera ────

export async function startCamera(video: HTMLVideoElement): Promise<MediaStream> {
  const testSeed = testFaceSeed();
  if (testSeed) {
    // Empty stream: callers only pass it to `stopCamera`, and the <video> stays visibly blank.
    testFaceNotice(testSeed);
    return new MediaStream();
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
  });
  video.srcObject = stream;
  // Resolve only once playback has begun: onloadedmetadata fires before any frame
  // renders, and detection on a not-yet-streaming element sees nothing.
  await new Promise<void>((resolve) => {
    video.onloadedmetadata = () => { void video.play().catch(() => {}).finally(resolve); };
  });
  return stream;
}

export function stopCamera(stream: MediaStream): void {
  stream.getTracks().forEach((t) => t.stop());
}

// ──── Presence continuity (anti-swap) ────

/**
 * Wait `ms` while keeping the presence guard fed, so the pauses between actions
 * and samples are not blind windows. False if continuity broke or a second face appeared.
 */
export async function holdPresence(
  video: HTMLVideoElement,
  ms: number,
  guard?: PresenceGuard,
  onStatus?: (cue: CaptureCue) => void,
): Promise<boolean> {
  if (testFaceSeed()) return true;
  const until = Date.now() + ms;
  if (!guard) { await sleep(ms); return true; }
  while (Date.now() < until) {
    // Same one-face rule here: an unwatched pause would make a second face free.
    const solo = await detectSolo(video, 224);
    const verdict = faceCountVerdict(solo.count);
    if (verdict === 'multi') {
      debugMetrics(`hold ABORT: ${solo.count} faces in frame`);
      onStatus?.({ label: ONE_FACE, guide: 'search', state: 'fail', left: 0, right: 0 });
      return false;
    }
    if (verdict === 'one') markSeen(guard);
    if (absenceBroken(guard)) {
      onStatus?.({ label: noFaceLabel(video, 'Out of frame / Too dark!'), guide: 'search', state: 'fail', left: 0, right: 0 });
      return false;
    }
    await sleep(80);
  }
  return true;
}

// ──── Face Descriptor Capture ────

/** Every face in a picture and, when it is exactly one, its descriptor. Read from one still, so a video cannot move between the two. */
async function describeFace(picture: HTMLCanvasElement, inputSize: number): Promise<{ count: number; descriptor?: number[] }> {
  await loadModels();
  const dets = await faceapi
    .detectAllFaces(picture, new faceapi.TinyFaceDetectorOptions({ inputSize, scoreThreshold: SOLO_SCORE }))
    .withFaceLandmarks() as unknown as { landmarks: { positions: Point[] } }[];
  if (dets.length !== 1) return { count: dets.length };
  const { data, width, height } = picture.getContext('2d')!.getImageData(0, 0, picture.width, picture.height);
  return { count: 1, descriptor: await faceNet!.embed(alignFace(data, width, height, 4, dets[0]!.landmarks.positions)) };
}

function canvasOfVideo(video: HTMLVideoElement): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = video.videoWidth; c.height = video.videoHeight;
  c.getContext('2d')!.drawImage(video, 0, 0);
  return c;
}

/**
 * Returns 'multi' when more than one face is in shot: this descriptor becomes
 * the identity, and picking the highest-scoring face would enroll a different
 * face than the one that passed the liveness actions.
 */
export async function captureFaceDescriptor(
  video: HTMLVideoElement,
): Promise<FaceDescriptor | 'multi' | null> {
  const testSeed = testFaceSeed();
  if (testSeed) return { data: syntheticDescriptor(testSeed), capturedAt: Date.now() };
  try {
    // 320, not 416: 416 missed 9 times across 3 samples. Input size only sets
    // the box; the descriptor comes from a fixed-size aligned crop.
    const d = await describeFace(canvasOfVideo(video), 320);
    if (faceCountVerdict(d.count) === 'multi') return 'multi';
    return d.descriptor ? { data: d.descriptor, capturedAt: Date.now() } : null;
  } catch {
    return null;
  }
}

/**
 * Enroll a face: average ENROLLMENT_SAMPLES into the canonical descriptor and
 * quantize it for key derivation. `'low-quality'` when the samples disagree so
 * badly the identity could never match again (ENROLL_SPREAD_LIMIT) — better than
 * sealing an unrecoverable descriptor into the blob and on-chain.
 */
export async function enrollFace(
  video: HTMLVideoElement,
  onProgress: (step: number, total: number, cue: CaptureCue) => void,
  guard?: PresenceGuard,
): Promise<FaceMap | 'low-quality' | null> {
  const testSeed = testFaceSeed();
  if (testSeed) return syntheticFaceMap(testSeed);
  const descriptors: number[][] = [];
  /** Luma at each banked sample — trace only, so the spread has context. */
  const lumas: number[] = [];
  let retries = 0;
  const pct = (n: number) => Math.round((n / ENROLLMENT_SAMPLES) * 100);

  for (let i = 0; i < ENROLLMENT_SAMPLES; i++) {
    onProgress(i + 1, ENROLLMENT_SAMPLES, {
      label: `Hold still ${i + 1}/${ENROLLMENT_SAMPLES}`,
      guide: 'hold', left: pct(i), right: pct(i),
      sub: { done: i, total: ENROLLMENT_SAMPLES },
    });
    // Watched pause, not a blind sleep: the last place a swapped face could slip in.
    if (!await holdPresence(video, 800, guard, c => onProgress(i + 1, ENROLLMENT_SAMPLES, c))) return null;

    const desc = await captureFaceDescriptor(video);
    debugMetrics(`enroll sample ${i + 1}/${ENROLLMENT_SAMPLES} descriptor=${desc === 'multi' ? 'MULTI' : desc ? 'ok' : 'MISS'} retries=${retries}`);
    if (desc === 'multi') {
      // Not a retry: which face would we be retrying for?
      debugMetrics('enroll ABORT: more than one face in frame');
      onProgress(i + 1, ENROLLMENT_SAMPLES, {
        label: ONE_FACE, guide: 'search', state: 'fail', left: 0, right: 0,
      });
      return null;
    }
    if (!desc) {
      if (retries++ > 10) { debugMetrics('enroll GAVE UP after 10 misses'); return null; }
      onProgress(i + 1, ENROLLMENT_SAMPLES, {
        label: noFaceLabel(video, 'Look at the camera'), guide: 'search', left: pct(i), right: pct(i),
      });
      i--;
      if (!await holdPresence(video, 1000, guard, c => onProgress(i + 2, ENROLLMENT_SAMPLES, c))) return null;
      continue;
    }
    markSeen(guard);
    descriptors.push(desc.data);
    lumas.push(frameBrightness(video));
    onProgress(i + 1, ENROLLMENT_SAMPLES, {
      label: `Hold still ${i + 1}/${ENROLLMENT_SAMPLES}`,
      guide: 'hold', left: pct(i + 1), right: pct(i + 1),
      sub: { done: i + 1, total: ENROLLMENT_SAMPLES },
    });
  }

  if (guard?.lost) return null;
  if (descriptors.length < ENROLLMENT_SAMPLES) return null;

  // ── Capture quality ───────────────────────────────────────────────────────
  // How far apart three samples of one face landed — logged with luma, checked
  // before the identity is sealed (see ENROLL_SPREAD_LIMIT).
  const spread = descriptorSpread(descriptors);
  const lumaTxt = lumas.map(l => (l < 0 ? 'n/a' : l.toFixed(0))).join('/');
  debugMetrics(
    `enroll quality spread mean=${spread.mean.toFixed(3)} max=${spread.max.toFixed(3)} ` +
    `(warn ${ENROLL_SPREAD_WARN.toFixed(2)}, reject ${ENROLL_SPREAD_LIMIT.toFixed(2)}) luma=${lumaTxt}`,
  );
  const quality = classifySpread(spread.max);
  if (quality === 'reject') {
    debugMetrics('enroll REJECTED: samples of one face are as far apart as two different people');
    onProgress(ENROLLMENT_SAMPLES, ENROLLMENT_SAMPLES, {
      label: DIM_OR_UNSTEADY,
      guide: 'search', state: 'fail', left: 0, right: 0,
    });
    return 'low-quality';
  }
  if (quality === 'warn') {
    // Logged only, until traces show where good and bad captures separate.
    debugMetrics('enroll MARGINAL: capture quality is in the warn band; recovery may be fragile');
  }

  // Terminal cue (full bar + chime): otherwise the last frame drawn was
  // "Hold still 3/3" at 2/3 fill. Emitted before the hashing so it paints
  // meanwhile; the caller holds it (CAPTURE_DONE_DWELL_MS).
  onProgress(ENROLLMENT_SAMPLES, ENROLLMENT_SAMPLES, {
    label: 'Captured', guide: 'hold', state: 'ok', left: 100, right: 100,
    sub: { done: ENROLLMENT_SAMPLES, total: ENROLLMENT_SAMPLES },
  });

  const canonical = averageDescriptors(descriptors);
  const quantized = quantizeDescriptor(canonical);
  const hash = await hashDescriptor(quantized);

  return { canonical, quantized, hash, samples: descriptors.length, createdAt: Date.now() };
}

/**
 * D14: the custody canonical from the SAME sample frames the judge computed
 * its descriptor on (receipt `segments.samples`), so the face that unlocks the
 * key blob is the face that was judged. Computed here, not taken from a relay:
 * v3 custody keys off the client's own canonical, and a relay never learns it.
 * Same gates as `enrollFace` — one face per frame, and the spread check.
 */
export async function faceMapFromFrames(
  frames: readonly { bytes: Uint8Array; inputSize: number }[],
): Promise<FaceMap | 'low-quality' | 'multi' | null> {
  const testSeed = testFaceSeed();
  if (testSeed) return syntheticFaceMap(testSeed);
  await loadModels();
  const descriptors: number[][] = [];
  for (const f of frames) {
    const canvas = await canvasOfJpeg(f.bytes);
    if (!canvas) return null;
    // At the size the judge recorded the frame at (it falls back to 224 on a miss at 320, session.ts otherInput).
    const d = await describeFace(canvas, f.inputSize);
    if (faceCountVerdict(d.count) === 'multi') return 'multi';
    if (!d.descriptor) return null;
    descriptors.push(d.descriptor);
  }
  if (descriptors.length < ENROLLMENT_SAMPLES) return null;
  const spread = descriptorSpread(descriptors);
  debugMetrics(`judged samples spread mean=${spread.mean.toFixed(3)} max=${spread.max.toFixed(3)} (reject ${ENROLL_SPREAD_LIMIT.toFixed(2)})`);
  if (classifySpread(spread.max) === 'reject') return 'low-quality';
  const canonical = averageDescriptors(descriptors);
  const quantized = quantizeDescriptor(canonical);
  return { canonical, quantized, hash: await hashDescriptor(quantized), samples: descriptors.length, createdAt: Date.now() };
}

async function canvasOfJpeg(bytes: Uint8Array): Promise<HTMLCanvasElement | null> {
  try {
    const bmp = await createImageBitmap(new Blob([bytes as BlobPart], { type: 'image/jpeg' }));
    const c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    c.getContext('2d')!.drawImage(bmp, 0, 0);
    bmp.close();
    return c;
  } catch { return null; }
}

/** Frames the judge receives: ≤ 640 wide (relay/judge/frames.ts MAX_WIDTH), JPEG. */
const STREAM_WIDTH = 640;
/** WOTLK.FUN's measured setting; 12.5–41 KB a 640×480 frame (d0-d14 §3.2). */
const STREAM_QUALITY = 0.85;
let streamCanvas: HTMLCanvasElement | null = null;

/** One gate per video element: a new camera stream is a new element or a fresh srcObject on it. */
const frameGates = new WeakMap<HTMLVideoElement, FrameGate>();
type FrameCallbackVideo = HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };

function gateFor(video: HTMLVideoElement): FrameGate {
  let g = frameGates.get(video);
  if (g) return g;
  const v = video as FrameCallbackVideo;
  g = new FrameGate(typeof v.requestVideoFrameCallback === 'function');
  frameGates.set(video, g);
  if (g.callbackDriven) {
    const gate = g;
    const tick = () => { gate.presentedFrame(); v.requestVideoFrameCallback!(tick); };
    v.requestVideoFrameCallback!(tick);
  }
  return g;
}

/**
 * The camera's next NEW frame as JPEG bytes for the judge, or null — no frame
 * yet, or none since the last one sent (a stalled camera; core/face/frame-gate.ts).
 * The judge client waits and asks again on null.
 */
export async function jpegFrame(video: HTMLVideoElement): Promise<Uint8Array | null> {
  if (!video.videoWidth || !video.videoHeight) return null;
  const gate = gateFor(video);
  if (!gate.hasNew()) return null;
  gate.begin();
  const scale = Math.min(1, STREAM_WIDTH / video.videoWidth);
  if (!streamCanvas) streamCanvas = document.createElement('canvas');
  streamCanvas.width = Math.round(video.videoWidth * scale);
  streamCanvas.height = Math.round(video.videoHeight * scale);
  streamCanvas.getContext('2d')!.drawImage(video, 0, 0, streamCanvas.width, streamCanvas.height);
  const blob = await new Promise<Blob | null>(r => streamCanvas!.toBlob(r, 'image/jpeg', STREAM_QUALITY));
  if (!blob) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return gate.accept(bytes) ? bytes : null;
}

// ──── Detection I/O ────

/**
 * Score floor for the one-face gate, below the usual 0.4: a face on a screen
 * scores lower (glare, resolution, moire), and this gate exists to SEE it.
 */
const SOLO_SCORE = 0.3;

/**
 * Mean frame luminance 0-255, or -1. A dim face just drops under the score
 * threshold, identical to an empty frame; this tells "nobody there" from "too
 * dark". 64x48, and only called on a miss or a banked sample.
 */
let lumaCanvas: HTMLCanvasElement | null = null;
function frameBrightness(video: HTMLVideoElement): number {
  try {
    if (!video.videoWidth) return -1;
    if (!lumaCanvas) {
      lumaCanvas = document.createElement('canvas');
      lumaCanvas.width = 64; lumaCanvas.height = 48;
    }
    const ctx = lumaCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return -1;
    ctx.drawImage(video, 0, 0, 64, 48);
    const { data } = ctx.getImageData(0, 0, 64, 48);
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
      sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    }
    return sum / (data.length / 4);
  } catch { return -1; }
}

/** Measures luma, traces it, and words the miss (see `noFaceMessage`). */
function noFaceLabel(video: HTMLVideoElement, fallback: string): string {
  const luma = frameBrightness(video);
  if (luma >= 0) debugFrames(`no face detected; frame luma=${luma.toFixed(0)} (dark below ${DARK_LUMA})`);
  return noFaceMessage(luma, fallback);
}

/**
 * Exactly one face, or nothing. `detectSingleFace` returns the highest-scoring
 * face, which let a photo held beside a live head supply the enrolled descriptor
 * (reported). Callers branch on `count`: >1 aborts, never picks a winner.
 */
async function detectSolo(
  video: HTMLVideoElement,
  inputSize: number,
): Promise<{ pts?: Point[]; count: number }> {
  try {
    const dets = await faceapi
      .detectAllFaces(video, new faceapi.TinyFaceDetectorOptions({ inputSize, scoreThreshold: SOLO_SCORE }))
      .withFaceLandmarks() as unknown as { landmarks?: { positions: Point[] } }[];
    if (dets.length !== 1 || !dets[0]?.landmarks) return { count: dets.length };
    return { pts: dets[0].landmarks.positions as Point[], count: 1 };
  } catch {
    return { count: 0 };
  }
}

// ──── Setup: framing, depth sweep, neutral (decisions in face/calibration.ts) ────

/**
 * SETUP, before any expression: frame at a known-good distance (normalised
 * ratios pass across the room while every delta is noise), run the depth sweep
 * (the one check a flat screen cannot pass — see FaceMetrics.shape), and check
 * one face and a level frontal pose. Then measure the neutral face ONCE: taken
 * per action, baselines caught the previous action's tail (width 0.70 / open
 * 0.70 vs true 0.55 / 0.30), making the next check unpassable or free.
 * Stages: frame → closer → back → closer → baseline (median of FRAMES).
 */
export async function calibrateNeutral(
  video: HTMLVideoElement,
  onStatus?: (cue: CaptureCue) => void,
  guard?: PresenceGuard,
): Promise<CalibrationResult> {
  if (testFaceSeed()) {
    // Plausible resting values, not zeros: unread on this path, but a zeroed
    // baseline that did get read would make every action free.
    return {
      ok: true,
      neutral: {
        ear: 0.30, lift: 0.00, width: 0.55, open: 0.30,
        yaw: 0.55, skew: 0.00, centreX: 0.50, brow: 0.28,
        frac: 0.40, shape: 0.62, earSd: 0.01,
      },
    };
  }
  const deadline = Date.now() + CALIBRATION_TIMEOUT_MS;
  const cal = new NeutralCalibrator(CONSOLE_LOG);

  while (Date.now() < deadline) {
    let dets: { landmarks?: { positions: Point[] } }[] = [];
    try {
      dets = await faceapi
        // detectAllFaces at SOLO_SCORE, so a second (screen) face is seen.
        .detectAllFaces(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: SOLO_SCORE }))
        .withFaceLandmarks() as unknown as { landmarks?: { positions: Point[] } }[];
    } catch { await sleep(80); continue; }

    if (!dets.length || !dets[0]?.landmarks) {
      if (absenceBroken(guard)) return cal.fail('presence');
      const tooClose = cal.noFace();
      // Keep the current instruction through a blurred frame or two (noFaceCueDue): cue text only.
      if (tooClose) onStatus?.(tooClose);
      else if (noFaceCueDue(guard)) onStatus?.({ label: noFaceLabel(video, 'Show your face'), guide: 'search', left: 0, right: 0 });
      await sleep(80);
      continue;
    }
    let step: CalibrationStep;
    if (faceCountVerdict(dets.length) === 'multi') {
      step = cal.multiFace(dets.length);
    } else {
      markSeen(guard);
      const pts = dets[0].landmarks!.positions as Point[];
      step = cal.frame(metricsOf(pts, video), rollDegrees(pts));
    }
    if (step.kind === 'done') break;
    if (step.cue) onStatus?.(step.cue);
    if (step.kind === 'fail') return cal.fail(step.reason);
    if (step.sleepMs) await sleep(step.sleepMs);
  }

  return cal.finish();
}

// ──── Challenges (decisions in face/challenges.ts) ────

/**
 * Detect one facial action, measured against the user's OWN neutral face (the
 * caller's `neutral`, else a per-action calibration of CALIBRATION_FRAMES) —
 * absolute thresholds cannot hold across faces, glasses, angle and distance.
 * Every action must be SUSTAINED. True on a pass, false on timeout or abort.
 */
export async function detectChallenge(
  video: HTMLVideoElement,
  type: ChallengeAction,
  timeoutMs = ACTION_TIMEOUT_MS,
  onStatus?: (cue: CaptureCue) => void,
  guard?: PresenceGuard,
  neutral?: NeutralBaseline,
): Promise<boolean> {
  // ⚠ The liveness gate reported as passed — the reason a synthetic face must never ship.
  if (testFaceSeed()) return true;
  const deadline = Date.now() + timeoutMs;
  const detector = new ChallengeDetector(type, neutral, CONSOLE_LOG);

  onStatus?.(detector.initialCue());

  while (Date.now() < deadline) {
    const solo = await detectSolo(video, detector.inputSize);
    if (faceCountVerdict(solo.count) === 'multi') {
      // Abort, never pick a winner: a second face is a photo/screen beside the head.
      debugMetrics(`challenge ABORT: ${solo.count} faces in frame`);
      onStatus?.({ label: ONE_FACE, guide: 'search', state: 'fail', left: 0, right: 0 });
      return false;
    }
    if (!solo.pts) {
      // A miss counts toward the continuity budget — this is where a swap shows up.
      if (absenceBroken(guard)) {
        onStatus?.({ label: noFaceLabel(video, 'Out of frame / Too dark!'), guide: 'search', state: 'fail', left: 0, right: 0 });
        return false;
      }
      const cue = detector.missed();
      if (cue) onStatus?.(cue);
      await sleep(100); continue;
    }
    markSeen(guard);

    const step = detector.step(metricsOf(solo.pts, video), Date.now());
    onStatus?.(step.cue);
    if (step.kind === 'pass') {
      return true;
    }
    await sleep(step.kind === 'calibrating' ? 30 : detector.pollMs);
  }

  onStatus?.(detector.timeoutCue());
  return false;
}

// ──── Helpers ────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
