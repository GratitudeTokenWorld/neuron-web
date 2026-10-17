// Use face-api's bundled tfjs via `faceapi.tf`: a separate @tensorflow/tfjs import
// made a second instance that re-registered every kernel.
import * as faceapi from '@vladmandic/face-api';
import { bytesToHex } from './dag-block';
import { squareSide, squareOriginX } from './capture-guide';
import { closureHold, MIN_HOLD_SAMPLES } from './eye-hold';

let modelsLoaded = false;

const MODEL_URL = '/models';
import { testFaceSeed, syntheticDescriptor, TEST_FACE_BUILD } from './test-face';

/**
 * Euclidean distance below which two RAW descriptors are the same person —
 * enforced in `compareFaces` (recovery) and the relay's `findMatchingFace`
 * (Sybil); the two gates must agree. Measured 2026-08-15, enrol dim → recover
 * daylight 0.295 PASS, reverse 0.285 PASS: a lighting change costs a stable
 * ~0.29. Do not lower toward 0.29 — the margin is room for every other
 * lighting/pose/camera, and the face is the last factor once a PIN leaks.
 * ARCHITECTURE.md §10.6.
 */
const MATCH_THRESHOLD = 0.45;
const ENROLLMENT_SAMPLES = 3;
/**
 * Quantization bin size. ⚠ For KEY DERIVATION ONLY (`deriveFaceKey` /
 * `deriveFaceRawBits` / `hashDescriptor`), applied to the stored canonical from
 * the blob, so the bins reproduce exactly. NEVER quantize before a distance
 * comparison: 0.1 bins vs per-component RMS ~0.088 amplify distance
 * (raw 0.20 → 0.42, 0.35 → 0.55, 0.45 → 0.65), i.e. a ~0.21 raw gate.
 */
const QUANT_BIN = 0.1;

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

export async function loadModels(): Promise<void> {
  if (modelsLoaded) return;
  // Synthetic face: no detector runs, so skip the ~6 MB of weights.
  const seed = testFaceSeed();
  if (seed) { testFaceNotice(seed); modelsLoaded = true; return; }
  // face-api's typings list a subset of tfjs; the bundled namespace has ready().
  await (faceapi.tf as typeof faceapi.tf & { ready(): Promise<void> }).ready();
  await faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL);
  await faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL);
  await faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL);
  modelsLoaded = true;
}

export function areModelsLoaded(): boolean {
  return modelsLoaded;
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

// ──── Capture cues (UI contract) ────

/** Which wireframe animation the UI should overlay on the camera feed. */
export type CaptureGuide = 'search' | 'turn' | 'blink' | 'eyes' | 'smile' | 'mouth' | 'brow' | 'depth' | 'hold';

/** An action the user can be challenged to perform. */
export type ChallengeAction = 'blink' | 'close-eyes' | 'smile' | 'mouth-open' | 'raise-brows' | 'look-left' | 'look-right';

/**
 * The expressions demanded per enrollment, in random order alongside a head turn.
 * `close-eyes` replaces `blink`: measured EAR moves only ~6% on closure (0.296 vs
 * 0.314, per-frame sd 0.009) and a blink is a ~100 ms transient between frames;
 * a held closure averaged over ~6 frames makes the gap ~4.8 sigma.
 */
export const CHALLENGE_EXPRESSIONS: readonly ChallengeAction[] =
  ['smile', 'mouth-open', 'raise-brows', 'close-eyes'];

/**
 * All of them: with the head turn, five actions in random order, so a replayed
 * video must match one of 120 orderings.
 */
export const EXPRESSIONS_PER_RUN = CHALLENGE_EXPRESSIONS.length;

/**
 * One frame of capture feedback, structured so the UI drives a bar and an
 * animation from one signal. `left`/`right` are independent 0–100 fills of a
 * centre-anchored bar: a head turn fills the side turned toward, all else both.
 */
export interface CaptureCue {
  /** Short imperative, already free of step/sample bookkeeping. */
  label: string;
  guide: CaptureGuide;
  left?: number;
  right?: number;
  /** For a head turn: which way the user is being ASKED to turn. */
  dir?: 'left' | 'right';
  /** For a depth-sweep leg: approach or retreat (progress alone is a magnitude). */
  depth?: 'in' | 'out';
  state?: 'ok' | 'fail';
  /** Sub-step progress for multi-part phases (the three depth legs, the three capture samples). */
  sub?: { done: number; total: number };
}

// ──── Presence continuity (anti-swap) ────

/**
 * Longest gap with NO detected face before an enrollment is void. 1000 ms at
 * ~80–100 ms per sample tolerates ~10 misses (blur, dropped frames) but is too
 * short to swap a phone/print in front of the lens; 2000 ms was enough to swap.
 */
export const FACE_ABSENCE_LIMIT_MS = 1000;

/**
 * Continuity across a whole enrollment, so the live face that passed the
 * challenges cannot be swapped for a photo at capture. Shared by reference
 * across stages so the gaps between them — where a swap happens — are measured too.
 */
export interface PresenceGuard {
  lastSeenAt: number;
  maxAbsenceMs: number;
  /** Latched: once continuity breaks the enrollment cannot be salvaged. */
  lost: boolean;
}

export function newPresenceGuard(maxAbsenceMs = FACE_ABSENCE_LIMIT_MS): PresenceGuard {
  return { lastSeenAt: Date.now(), maxAbsenceMs, lost: false };
}

function markSeen(guard?: PresenceGuard): void {
  if (guard) guard.lastSeenAt = Date.now();
}

/** True when the face has been gone too long (latches `lost`). */
function absenceBroken(guard?: PresenceGuard): boolean {
  if (!guard) return false;
  if (guard.lost) return true;
  if (Date.now() - guard.lastSeenAt > guard.maxAbsenceMs) guard.lost = true;
  return guard.lost;
}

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
    if (solo.count > 1) {
      debugMetrics(`hold ABORT: ${solo.count} faces in frame`);
      onStatus?.({ label: 'Only one face in frame', guide: 'search', state: 'fail', left: 0, right: 0 });
      return false;
    }
    if (solo.count === 1) markSeen(guard);
    if (absenceBroken(guard)) {
      onStatus?.({ label: noFaceLabel(video, 'Out of frame / Too dark!'), guide: 'search', state: 'fail', left: 0, right: 0 });
      return false;
    }
    await sleep(80);
  }
  return true;
}

// ──── Face Descriptor Capture ────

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
    const dets = await faceapi
      // 320, not 416: 416 missed 9 times across 3 samples. Input size only sets
      // the box; the descriptor comes from a fixed-size aligned crop.
      .detectAllFaces(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: SOLO_SCORE }))
      .withFaceLandmarks()
      .withFaceDescriptors() as unknown as { descriptor: Float32Array }[];

    if (dets.length > 1) return 'multi';
    if (dets.length !== 1 || !dets[0]?.descriptor) return null;

    return {
      data: Array.from(dets[0].descriptor),
      capturedAt: Date.now(),
    };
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
        label: 'Only one face in frame', guide: 'search', state: 'fail', left: 0, right: 0,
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
  if (spread.max >= ENROLL_SPREAD_LIMIT) {
    debugMetrics('enroll REJECTED: samples of one face are as far apart as two different people');
    onProgress(ENROLLMENT_SAMPLES, ENROLLMENT_SAMPLES, {
      label: 'Too dark or unsteady — add light and try again',
      guide: 'search', state: 'fail', left: 0, right: 0,
    });
    return 'low-quality';
  }
  if (spread.max >= ENROLL_SPREAD_WARN) {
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

  const canonical = new Array(128).fill(0);
  for (const d of descriptors) {
    for (let i = 0; i < 128; i++) canonical[i] += d[i];
  }
  for (let i = 0; i < 128; i++) canonical[i] /= descriptors.length;

  const quantized = quantizeDescriptor(canonical);
  const hash = await hashDescriptor(quantized);

  return { canonical, quantized, hash, samples: descriptors.length, createdAt: Date.now() };
}

// ──── Challenge Action Detection ────

type Point = { x: number; y: number };

function dist(a: Point, b: Point): number {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);
}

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

/**
 * UNMEASURED starting value; it only changes a message's wording, never a pass.
 * Every miss logs its luma, so a dim-room trace gives the real number.
 */
const DARK_LUMA = 45;

/**
 * Message for a frame with no usable face, naming darkness when likely. Does NOT
 * relax the presence budget: covering the lens is dark too, and forgiving it
 * would hand an attacker an unwatched window.
 */
function noFaceLabel(video: HTMLVideoElement, fallback: string): string {
  const luma = frameBrightness(video);
  if (luma >= 0) debugFrames(`no face detected; frame luma=${luma.toFixed(0)} (dark below ${DARK_LUMA})`);
  return luma >= 0 && luma < DARK_LUMA ? 'Too dark, add more light.' : fallback;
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

function eyeAspectRatio(pts: Point[]): number {
  // pts[0..5] = 6 eye landmarks (one eye)
  // EAR = (||p2-p6|| + ||p3-p5||) / (2 * ||p1-p4||)
  const A = dist(pts[1], pts[5]);
  const B = dist(pts[2], pts[4]);
  const C = dist(pts[0], pts[3]);
  return C < 0.001 ? 0 : (A + B) / (2 * C);
}

/**
 * Scale reference: outer eye corners (36 ↔ 45). Independent of mouth state and
 * of how far the user sits from the camera, so mouth measurements normalised by
 * it are comparable frame to frame.
 */
function faceScale(pts: Point[]): number {
  return dist(pts[36], pts[45]);
}

/**
 * Mouth geometry, normalised by face scale and compared to the user's own
 * neutral. A smile is `lift` (corners rise above the mouth centre; y grows
 * downward) plus `width`; height/width measured OPENNESS and failed real smiles.
 */
function mouthMetrics(pts: Point[]): { lift: number; width: number; open: number } {
  const s = faceScale(pts) || 1;
  const centreY = (pts[51].y + pts[57].y) / 2;
  const cornerY = (pts[48].y + pts[54].y) / 2;
  const w = dist(pts[48], pts[54]);
  return {
    lift: (centreY - cornerY) / s,
    width: w / s,
    // Jaw drop: lip gap / mouth width (neutral ~0.1, open ~0.5+), the most reliable signal.
    open: w < 0.001 ? 0 : dist(pts[51], pts[57]) / w,
  };
}

/**
 * Where the face sits across the visible square, 0–1. Separates a head turn
 * from a body slide, which also yields real apparent yaw (10 cm at 60 cm ≈ 10°):
 * a turn pivots at the neck and barely moves the face, a slide carries it.
 */
function frameCentreX(pts: Point[], video: FrameSize): number {
  const side = squareSide(video.videoWidth, video.videoHeight);
  const originX = squareOriginX(video.videoWidth, video.videoHeight);
  // Against the visible square, not the full width, or a face in a cropped-away
  // band could read as centred while off-screen.
  return (((pts[36].x + pts[45].x) / 2) - originX) / side;
}

/** Just the two fields the framing maths needs off a video element. */
interface FrameSize { videoWidth: number; videoHeight: number }

/**
 * TWO yaw estimates from different landmark groups, which must agree in sign so
 * a deliberate turn is told from perspective drift. `skew`: nose to far vs near
 * outer eye corner over eye span (primary; eyes are the most stable landmarks).
 * `jawRatio`: nose between the jaw edges, 0.5 forward (noisier corroborator).
 */
function yawSignals(pts: Point[]): { skew: number; jawRatio: number } {
  const nose = pts[30];
  const eyeR = pts[36];               // subject's right eye, outer corner
  const eyeL = pts[45];               // subject's left eye, outer corner
  const eyeSpan = dist(eyeR, eyeL) || 1;
  const jawSpan = pts[16].x - pts[0].x;
  return {
    skew: (dist(nose, eyeR) - dist(nose, eyeL)) / eyeSpan,
    jawRatio: Math.abs(jawSpan) < 1 ? 0.5 : (nose.x - pts[0].x) / jawSpan,
  };
}

/** Every per-frame measurement the challenges compare against neutral. */
interface FaceMetrics {
  ear: number; lift: number; width: number; open: number;
  yaw: number; skew: number; centreX: number; brow: number;
  /** Eye span as a fraction of the SQUARE crop's side — how big the head is. */
  frac: number;
  /**
   * PERSPECTIVE shape: eye span / jaw width. Eyes sit ~8-10 cm nearer the lens
   * than the jaw, so on a real head it RISES on approach; on a flat screen or
   * print it does not change. The depth sweep tests this.
   */
  shape: number;
}

/** Neutral plus the measured jitter of the open-eye signal (see close-eyes). */
export interface NeutralStats { earSd: number; }

/** Eyebrow raise: brow-centre to upper-eyelid gap, normalised by face scale. */
function browLift(pts: Point[]): number {
  const s = faceScale(pts) || 1;
  const brow = (pts[19].y + pts[24].y) / 2;                       // mid of each eyebrow
  const lid = (pts[37].y + pts[38].y + pts[43].y + pts[44].y) / 4; // upper eyelids
  return (lid - brow) / s;
}

function metricsOf(pts: Point[], video: FrameSize): FaceMetrics {
  const m = mouthMetrics(pts);
  const y = yawSignals(pts);
  const rightEAR = eyeAspectRatio(pts.slice(36, 42));
  const leftEAR = eyeAspectRatio(pts.slice(42, 48));
  return {
    ear: (rightEAR + leftEAR) / 2,
    lift: m.lift, width: m.width, open: m.open,
    yaw: y.jawRatio, skew: y.skew,
    centreX: frameCentreX(pts, video),
    brow: browLift(pts),
    frac: faceScale(pts) / squareSide(video.videoWidth, video.videoHeight),
    shape: (() => {
      const jaw = Math.abs(pts[16].x - pts[0].x);
      return jaw < 1 ? 0 : faceScale(pts) / jaw;
    })(),
  };
}

/** The user's relaxed face, measured once per enrollment. */
export type NeutralBaseline = FaceMetrics & NeutralStats;

export type CalibrationFailure = 'presence' | 'flat' | 'multi-face' | 'timeout';
export type CalibrationResult =
  | { ok: true; neutral: NeutralBaseline }
  | { ok: false; reason: CalibrationFailure };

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
  const FRAMES = 8;
  const FRONTAL_YAW = 0.13;      // |yaw − 0.55| — covers normal facial asymmetry
  const FRONTAL_SKEW = 0.15;
  const STABLE_YAW_RANGE = 0.04;
  const MAX_ROLL_DEG = 16;       // head tilt; beyond this the landmarks skew
  // Eye span as a fraction of the SQUARE crop's side (capture-guide.ts), mid-range
  // so the sweep has room both ways. 0.15 / 0.32 are the TRACED values, measured
  // against a 640x480 feed's 640 px width; × 640/480 converts them to the 480 px
  // short side (kept as a ratio so measured and derived stay distinguishable).
  const SHORT_SIDE_RATIO = 4 / 3;
  const MIN_FACE_FRAC = 0.15 * SHORT_SIDE_RATIO;
  const MAX_FACE_FRAC = 0.32 * SHORT_SIDE_RATIO;
  const CENTRE_MIN = 0.25, CENTRE_MAX = 0.75;
  // Depth sweep, THREE legs, each measured from the end of the last: perspective
  // must reverse on demand, which a coincidental wobble cannot. Ending "closer"
  // leaves a good distance for the baseline and capture.
  const LEGS = [
    { in: true,  label: 'Move closer' },
    { in: false, label: 'Move back' },
    { in: true,  label: 'Move closer' },
  ];
  const LEG_SIZE_RATIO = 1.25;   // per leg, inverted when receding
  const SHAPE_DELTA = 0.022;     // relative change in eye-span / jaw-width, per leg
  // "Flat" must be egregious: the jaw silhouette is the least reliable landmark
  // group (same face measured 0.007 on one approach, 0.030 the next), and a false
  // "flat" locks a real person out — worse than a spoof getting another try.
  const FLAT_SIZE_MIN = 2.5;     // multiples of the required size change
  const FLAT_SHAPE_MAX = 0.12;   // fraction of SHAPE_DELTA that still reads as "flat"
  const deadline = Date.now() + 60000;

  type Phase = 'frame' | 'sweep' | 'baseline';
  let phase: Phase = 'frame';
  let leg = 0;
  let startFrac = 0, startShape = 0;
  /**
   * Pre-sweep snapshot. The baseline must come after (actions happen at the
   * settled distance), but distance-invariant ratios should survive the sweep,
   * so drift suggests the subject changed. Logged, not enforced, until measured.
   */
  let preNeutral: FaceMetrics | null = null;
  const samples: FaceMetrics[] = [];

  const fail = (reason: CalibrationFailure): CalibrationResult => {
    debugMetrics(`calibration failed: ${reason}`);
    return { ok: false, reason };
  };

  while (Date.now() < deadline) {
    let dets: { landmarks?: { positions: Point[] } }[] = [];
    try {
      dets = await faceapi
        // detectAllFaces at SOLO_SCORE, so a second (screen) face is seen.
        .detectAllFaces(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: SOLO_SCORE }))
        .withFaceLandmarks() as unknown as { landmarks?: { positions: Point[] } }[];
    } catch { await sleep(80); continue; }

    if (!dets.length || !dets[0]?.landmarks) {
      if (absenceBroken(guard)) return fail('presence');
      onStatus?.({ label: noFaceLabel(video, 'Show your face'), guide: 'search', left: 0, right: 0 });
      samples.length = 0;
      await sleep(80);
      continue;
    }
    if (dets.length > 1) {
      // A screen held next to a real head, a bystander, a poster on the wall.
      samples.length = 0;
      debugMetrics(`calibration: ${dets.length} faces in frame`);
      onStatus?.({ label: 'Only one face in frame', guide: 'search', state: 'fail', left: 0, right: 0 });
      await sleep(150);
      continue;
    }
    markSeen(guard);

    const pts = dets[0].landmarks!.positions as Point[];
    const m = metricsOf(pts, video);
    const rollDeg = Math.abs(Math.atan2(pts[45].y - pts[36].y, pts[45].x - pts[36].x) * 180 / Math.PI);

    // ── framing + pose, enforced in every phase ──────────────────────────────
    const badFrame =
      m.frac < MIN_FACE_FRAC ? 'Move closer' :
      m.frac > MAX_FACE_FRAC ? 'Move back' :
      (m.centreX < CENTRE_MIN || m.centreX > CENTRE_MAX) ? 'Centre your face' :
      rollDeg > MAX_ROLL_DEG ? 'Hold your head level' :
      (Math.abs(m.yaw - 0.55) > FRONTAL_YAW || Math.abs(m.skew) > FRONTAL_SKEW) ? 'Look straight at the camera' : null;

    if (phase !== 'sweep' && badFrame) {
      samples.length = 0;
      onStatus?.({ label: badFrame, guide: 'search', left: 0, right: 0 });
      await sleep(80);
      continue;
    }

    if (phase === 'frame') {
      // Hold a good frame briefly, then record the reference for the sweep.
      samples.push(m);
      if (samples.length > FRAMES) samples.shift();
      const yaws = samples.map(x => x.yaw);
      if (samples.length === FRAMES && Math.max(...yaws) - Math.min(...yaws) <= STABLE_YAW_RANGE) {
        startFrac = m.frac;
        startShape = m.shape;
        const midOf = (pick: (x: FaceMetrics) => number) => {
          const v = samples.map(pick).sort((a, b) => a - b);
          return v[Math.floor(v.length / 2)];
        };
        preNeutral = { ...m, width: midOf(x => x.width), lift: midOf(x => x.lift), brow: midOf(x => x.brow) };
        samples.length = 0;
        phase = 'sweep';
        debugMetrics(`calibration: framed at frac=${startFrac.toFixed(3)} shape=${startShape.toFixed(4)}`);
        continue;
      }
      onStatus?.({
        label: 'Hold still', guide: 'hold',
        left: Math.round((samples.length / FRAMES) * 100),
        right: Math.round((samples.length / FRAMES) * 100),
      });
      await sleep(40);
      continue;
    }

    if (phase === 'sweep') {
      const { in: goIn, label } = LEGS[leg];
      const sizeProgress = goIn
        ? (m.frac / startFrac - 1) / (LEG_SIZE_RATIO - 1)
        : (1 - m.frac / startFrac) / (1 - 1 / LEG_SIZE_RATIO);
      const shapeRel = startShape > 0 ? (m.shape / startShape - 1) : 0;
      const shapeProgress = (goIn ? shapeRel : -shapeRel) / SHAPE_DELTA;
      debugFrames(`depth leg${leg + 1}/${LEGS.length} ${goIn ? 'in' : 'out'} frac=${m.frac.toFixed(3)}/${startFrac.toFixed(3)} size=${sizeProgress.toFixed(2)} shapeRel=${shapeRel.toFixed(4)} shape=${shapeProgress.toFixed(2)}`);

      if (sizeProgress >= 1 && shapeProgress >= 1) {
        leg++;
        startFrac = m.frac;          // next leg is measured from here
        startShape = m.shape;
        if (leg >= LEGS.length) {
          phase = 'baseline';
          samples.length = 0;
          debugMetrics('depth: all legs confirmed');
        }
        // state:'ok' fires the completion chime, as for a challenge.
        onStatus?.({
          label: 'Good', guide: 'depth', depth: goIn ? 'in' : 'out', state: 'ok',
          left: 100, right: 100, sub: { done: leg, total: LEGS.length },
        });
        await sleep(150);
        continue;
      }
      // Moved a long way with no perspective response ⇒ the surface is flat.
      if (sizeProgress >= FLAT_SIZE_MIN && shapeProgress < FLAT_SHAPE_MAX) {
        onStatus?.({ label: 'Flat image detected — use your real face', guide: 'depth', state: 'fail', left: 0, right: 0 });
        return fail('flat');
      }
      const pct = Math.max(0, Math.min(99, Math.round(Math.min(sizeProgress, Math.max(shapeProgress, 0)) * 100)));
      onStatus?.({
        label, guide: 'depth', depth: goIn ? 'in' : 'out', left: pct, right: pct,
        sub: { done: leg, total: LEGS.length },
      });
      await sleep(50);
      continue;
    }

    // ── baseline ─────────────────────────────────────────────────────────────
    samples.push(m);
    if (samples.length > FRAMES) samples.shift();
    if (samples.length === FRAMES) {
      const yaws = samples.map(x => x.yaw);
      if (Math.max(...yaws) - Math.min(...yaws) <= STABLE_YAW_RANGE) break;
      samples.shift();
    }
    onStatus?.({
      label: 'Relax your face', guide: 'hold',
      left: Math.round((samples.length / FRAMES) * 100),
      right: Math.round((samples.length / FRAMES) * 100),
    });
    await sleep(30);
  }

  if (samples.length < FRAMES) return fail('timeout');

  const kept = samples;
  const med = (pick: (m: FaceMetrics) => number) => {
    const v = kept.map(pick).sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)];
  };
  // EAR ignores frames caught mid-blink so the open-eye reference stays honest.
  const open = kept.map(m => m.ear).filter(e => e > 0.15).sort((a, b) => a - b);
  const neutral: NeutralBaseline = {
    ear: open.length ? open[Math.floor(open.length * 0.7)] : med(m => m.ear),
    lift: med(m => m.lift), width: med(m => m.width), open: med(m => m.open),
    yaw: med(m => m.yaw), skew: med(m => m.skew), centreX: med(m => m.centreX),
    brow: med(m => m.brow), frac: med(m => m.frac), shape: med(m => m.shape),
    earSd: (() => {
      const xs = kept.map(m => m.ear);
      const mu = xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
      return Math.sqrt(xs.reduce((a, b) => a + (b - mu) ** 2, 0) / (xs.length || 1));
    })(),
  };
  if (preNeutral) {
    debugMetrics(`consistency pre→post: width ${(neutral.width - preNeutral.width).toFixed(4)} lift ${(neutral.lift - preNeutral.lift).toFixed(4)} brow ${(neutral.brow - preNeutral.brow).toFixed(4)}`);
  }
  debugMetrics(`neutral(once): ear=${neutral.ear.toFixed(3)} lift=${neutral.lift.toFixed(4)} width=${neutral.width.toFixed(4)} open=${neutral.open.toFixed(3)} yaw=${neutral.yaw.toFixed(3)} skew=${neutral.skew.toFixed(3)} cx=${neutral.centreX.toFixed(3)} brow=${neutral.brow.toFixed(4)} earSd=${neutral.earSd.toFixed(4)} frac=${neutral.frac.toFixed(3)} shape=${neutral.shape.toFixed(4)}`);
  return { ok: true, neutral };
}

/**
 * `[face]` trace. `localStorage.neuron_debug = '1'`: one EVENT line per outcome
 * (quality, calibration, aborts, timeouts, recovery match); `'2'` adds the
 * per-frame stream (~15 lines/s) threshold tuning needs (ARCHITECTURE.md §10.6).
 * Exported so face-store logs the recovery distance on the same channel.
 */
export function debugMetrics(msg: string): void {
  try {
    const v = localStorage.getItem('neuron_debug');
    if (v === '1' || v === '2') console.log(`[face] ${msg}`);
  } catch { /* no localStorage */ }
}

/** Per-frame tier — only at neuron_debug='2' (see debugMetrics). */
function debugFrames(msg: string): void {
  try { if (localStorage.getItem('neuron_debug') === '2') console.log(`[face] ${msg}`); } catch { /* no localStorage */ }
}

/**
 * Detect one facial action, measured against the user's OWN neutral face (the
 * caller's `neutral`, else a per-action calibration of CALIBRATION_FRAMES) —
 * absolute thresholds cannot hold across faces, glasses, angle and distance.
 * Every action must be SUSTAINED. True on a pass, false on timeout or abort.
 */
export async function detectChallenge(
  video: HTMLVideoElement,
  type: ChallengeAction,
  timeoutMs = 12000,
  onStatus?: (cue: CaptureCue) => void,
  guard?: PresenceGuard,
  neutral?: NeutralBaseline,
  /**
   * Recovery-proof hook, called once at the pass with the PEAK weakest-signal
   * ratio (delta / this detector's threshold, ≥ 1). The relay verifies these
   * (recovery-challenge.ts), so they must be the detector's own numbers.
   */
  onPass?: (peakRatio: number) => void,
): Promise<boolean> {
  // ⚠ The liveness gate reported as passed — the reason a synthetic face must never ship.
  if (testFaceSeed()) return true;
  const deadline = Date.now() + timeoutMs;
  // Fallback calibration when no `neutral` is given: by SAMPLE COUNT, not
  // wall-clock (first inference costs 1-3 s of kernel compilation, which emptied
  // an 800 ms window). Collect 10, drop the first 4 (the previous action's tail:
  // yaw 0.198 / open 0.495 vs neutral ~0.59 / ~0.33), take the median.
  const CALIBRATION_FRAMES = 10;
  const CALIBRATION_DROP = 4;
  const median = (a: number[]) => {
    const s = [...a].sort((x, y) => x - y);
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  };
  const settled = (a: number[]) => median(a.slice(CALIBRATION_DROP));
  // Blink: EAR must fall to this fraction of the user's open-eye value. A real
  // closure only reaches ~0.70-0.80 of open on this model (0.62 rejected every
  // blink); 0.80 is deeper than jitter, shallower than a blink.
  const BLINK_DROP = 0.80;
  // One sub-threshold frame counts: the closed phase (~100 ms) is about one
  // frame (60-150 ms). The open→closed transition defeats a photo; the 20% drop
  // rejects noise.
  const BLINK_FRAMES = 1;
  // Smile: corners rise AND mouth widens (rejects mouth-open and jaw drop).
  // Fractions of inter-eye distance; tightened 15% / 10% after real runs passed too easily.
  const SMILE_LIFT_DELTA = 0.0175;
  const SMILE_WIDTH_DELTA = 0.0550;
  // Jaw drop over neutral: neutral ~0.1, a deliberate open mouth clears 0.4.
  const MOUTH_OPEN_DELTA = 0.22;
  // Head turn, jaw-ratio delta. Measured: rest jitter ≤ 0.028, slight turn
  // 0.045-0.084, deliberate 0.105-0.33. Raised 0.13 → 0.22 on request (bar fills
  // ~half as fast); still inside the deliberate band, though the last trace
  // stopped at 0.133 on passing so its ceiling is unknown. Skew runs ~1.4x jaw.
  const YAW_DELTA = 0.22;
  const SKEW_DELTA = 0.15;
  // Max face drift across the frame while turning. A neck pivot moves it ~5-7%,
  // a yaw-faking slide 15-20% (0.035 rejected honest turns). rotationDominates is
  // the real slide defence: a pure slide reaching YAW_DELTA would travel ~0.6 of
  // the frame (DERIVED: 0.22 / TRANSLATION_YAW_GAIN).
  const CENTRE_DRIFT_MAX = 0.08;
  // Yaw a pure slide explains: ~0.35 jaw-ratio per unit of frame-width drift
  // (60° lens, arm's length); observed yaw must be ROTATION_MARGIN times that.
  const TRANSLATION_YAW_GAIN = 0.35;
  const ROTATION_MARGIN = 3.0;
  // Brow raise as a ~400 ms WINDOWED MEAN over a rolling relaxed reference: per
  // frame, rest swings ±0.013 vs a 0.028 raise; windowed, rest sd 0.003 (8 sigma).
  // Measured: rest max +0.0081 (sd 0.0046), sustained raise 0.032-0.066. 0.038 =
  // 0.032 + 20% on request; the last raise ran 0.031 → 0.042, so if genuine
  // raises time out, walk this back first.
  const BROW_DELTA = 0.038;
  const BROW_WINDOW_MS = 400;
  // Eyes CLOSED AND HELD: a state, sampled many times at any frame rate (eye-hold.ts).
  const CLOSE_HOLD_MS = 500;
  /** How far back the rolling open-eye reference looks. */
  const OPEN_REF_MS = 3000;
  let earBelowCount = 0;
  let sawEyesOpen = false;
  const earWindow: { t: number; ear: number }[] = [];
  /** Open-eye reference history, fed only by frames that are NOT a closure. */
  const openRefHist: { t: number; ear: number }[] = [];
  /** Relaxed-brow reference history, fed only by frames that are NOT a raise. */
  const browRefHist: { t: number; v: number }[] = [];
  const browWindow: { t: number; v: number }[] = [];
  // Every action must be HELD: jitter crosses a threshold for a frame, a
  // deliberate expression stays.
  const SUSTAIN_MS = 320;
  let metSince = 0;
  /**
   * Hysteresis: `met` ARMS the hold, `holding` KEEPS it, so one noisy dip does
   * not restart the 320 ms. Arming still costs the full threshold.
   */
  const HOLD_FRACTION = 0.75;
  const sustained = (met: boolean, holding?: boolean): boolean => {
    const t = Date.now();
    const keep = metSince ? (holding ?? met) : met;
    if (!keep) { metSince = 0; return false; }
    if (!metSince) metSince = t;
    return t - metSince >= SUSTAIN_MS;
  };
  let browNeutral = 0;
  let earSdNeutral = 0;
  /** Peak weakest-signal ratio seen so far — what onPass reports. */
  let peakRatio = 0;
  // Calibrated neutrals (filled during the calibration frames).
  const earOpenSamples: number[] = [];
  const liftSamples: number[] = [];
  const widthSamples: number[] = [];
  const openSamples: number[] = [];
  const yawSamples: number[] = [];
  const skewSamples: number[] = [];
  const centreSamples: number[] = [];
  let openNeutral = 0, yawNeutral = 0.5, skewNeutral = 0, centreNeutral = 0.5;
  let earOpen = 0, liftNeutral = 0, widthNeutral = 0;
  /** Deepest closure seen — reported on timeout so a near-miss is tunable. */
  let earMin = Infinity;

  const actionLabel =
    type === 'blink' ? 'blink' : type === 'smile' ? 'smile' :
    type === 'mouth-open' ? 'open mouth' : type === 'raise-brows' ? 'raise eyebrows' :
    type === 'close-eyes' ? 'close eyes' :
    type === 'look-left' ? 'look left' : 'look right';
  const guide: CaptureGuide =
    type === 'blink' ? 'blink' : type === 'smile' ? 'smile' :
    type === 'mouth-open' ? 'mouth' : type === 'raise-brows' ? 'brow' :
    type === 'close-eyes' ? 'eyes' : 'turn';
  // Landmarks are in RAW video coordinates (their left = higher x) and the feed
  // is mirrored, so "their left" is the bar's left half and what they see.
  const turnSide: 'left' | 'right' = type === 'look-right' ? 'right' : 'left';
  const prompt =
    type === 'blink' ? 'Blink' : type === 'smile' ? 'Smile' :
    type === 'mouth-open' ? 'Open your mouth' :
    type === 'raise-brows' ? 'Raise your eyebrows' :
    type === 'close-eyes' ? 'Close your eyes' :
    `Turn head ${turnSide}`;

  onStatus?.({ label: prompt, guide, dir: guide === 'turn' ? turnSide : undefined, left: 0, right: 0 });

  // Blink needs maximum frame rate for a ~100 ms closure; eye landmarks survive
  // the smaller input, the rest keep 320 for stability.
  const inputSize = type === 'blink' ? 224 : 320;

  while (Date.now() < deadline) {
    const solo = await detectSolo(video, inputSize);
    if (solo.count > 1) {
      // Abort, never pick a winner: a second face is a photo/screen beside the head.
      debugMetrics(`challenge ABORT: ${solo.count} faces in frame`);
      onStatus?.({ label: 'Only one face in frame', guide: 'search', state: 'fail', left: 0, right: 0 });
      return false;
    }
    const det: { landmarks?: { positions: Point[] } } | undefined =
      solo.pts ? { landmarks: { positions: solo.pts } } : undefined;
    if (!det?.landmarks) {
      // A miss counts toward the continuity budget — this is where a swap shows up.
      if (absenceBroken(guard)) {
        onStatus?.({ label: noFaceLabel(video, 'Out of frame / Too dark!'), guide: 'search', state: 'fail', left: 0, right: 0 });
        return false;
      }
      await sleep(100); continue;
    }
    markSeen(guard);

    const pts = det.landmarks.positions as Point[];

    // ── Calibration: learn this user's neutral face ───────────────────────────
    if (neutral && !widthNeutral) {
      // Caller's baseline, measured before ANY action.
      earOpen = neutral.ear; liftNeutral = neutral.lift; widthNeutral = neutral.width;
      openNeutral = neutral.open; yawNeutral = neutral.yaw; skewNeutral = neutral.skew;
      centreNeutral = neutral.centreX;
      browNeutral = neutral.brow;
      earSdNeutral = neutral.earSd;
    }
    if (!neutral && widthSamples.length < CALIBRATION_FRAMES) {
      const rightEAR = eyeAspectRatio(pts.slice(36, 42));
      const leftEAR  = eyeAspectRatio(pts.slice(42, 48));
      const ear = (rightEAR + leftEAR) / 2;
      if (ear > 0.15) earOpenSamples.push(ear);   // ignore frames caught mid-blink
      const m = mouthMetrics(pts);
      liftSamples.push(m.lift);
      widthSamples.push(m.width);
      openSamples.push(m.open);
      const y = yawSignals(pts);
      yawSamples.push(y.jawRatio);
      skewSamples.push(y.skew);
      centreSamples.push(frameCentreX(pts, video));
      const pct = Math.round((widthSamples.length / CALIBRATION_FRAMES) * 100);
      onStatus?.({ label: 'Relax your face', guide, left: pct, right: pct });
      await sleep(30);
      continue;
    }
    // 70th percentile, not the mean: a blink during calibration would drag a mean
    // down and make the real blink undetectable.
    if (!earOpen && earOpenSamples.length) {
      const sorted = [...earOpenSamples].sort((a, b) => a - b);
      earOpen = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.7))];
    }
    if (!widthNeutral && widthSamples.length) {
      liftNeutral = settled(liftSamples);
      widthNeutral = settled(widthSamples);
      openNeutral = settled(openSamples);
      yawNeutral = settled(yawSamples);
      skewNeutral = settled(skewSamples);
      centreNeutral = settled(centreSamples);
      debugMetrics(`neutral: earOpen=${earOpen.toFixed(3)} lift=${liftNeutral.toFixed(4)} width=${widthNeutral.toFixed(4)} open=${openNeutral.toFixed(3)} yaw=${yawNeutral.toFixed(3)} skew=${skewNeutral.toFixed(3)}`);
    }

    if (type === 'blink') {
      const rightEAR = eyeAspectRatio(pts.slice(36, 42));
      const leftEAR  = eyeAspectRatio(pts.slice(42, 48));
      const ear = (rightEAR + leftEAR) / 2;
      const closedBelow = (earOpen || 0.30) * BLINK_DROP;
      earMin = Math.min(earMin, ear);
      debugFrames(`blink ear=${ear.toFixed(3)} min=${earMin.toFixed(3)} threshold=${closedBelow.toFixed(3)} open=${earOpen.toFixed(3)}`);
      if (ear < closedBelow) {
        // Requires a real open→closed transition, defeating a static photo.
        if (sawEyesOpen) {
          earBelowCount++;
          if (earBelowCount >= BLINK_FRAMES) {
            onStatus?.({ label: 'Blink detected', guide: 'blink', left: 100, right: 100, state: 'ok' });
            onPass?.(Math.max(peakRatio, (earOpen - ear) / Math.max(1e-6, earOpen - closedBelow)));
            return true;
          }
        }
      } else {
        sawEyesOpen = true;
        earBelowCount = 0;
      }
      const closure = earOpen > 0
        ? Math.max(0, Math.min(99, Math.round(((earOpen - ear) / (earOpen - closedBelow)) * 100)))
        : 0;
      onStatus?.({
        label: sawEyesOpen ? 'Blink now' : 'Open your eyes',
        guide: 'blink', left: closure, right: closure,
      });

    } else if (type === 'look-left' || type === 'look-right') {
      // Acceptance is direction-agnostic (a sign rule would hard-block enrollment
      // under an inverted mirror convention); the BAR uses the signed value.
      const y = yawSignals(pts);
      const signed = y.jawRatio - yawNeutral;
      const skewΔ = y.skew - skewNeutral;
      const delta = Math.abs(signed);
      // Yaw must arrive WITHOUT the face moving (see frameCentreX).
      const driftΔ = Math.abs(frameCentreX(pts, video) - centreNeutral);
      const stayedPut = driftΔ <= CENTRE_DRIFT_MAX;
      // ...and the yaw must be far more than the drift by itself could produce.
      const explained = TRANSLATION_YAW_GAIN * driftΔ;
      const rotationDominates = delta >= ROTATION_MARGIN * explained;
      const agree = Math.sign(signed) === Math.sign(skewΔ);
      debugFrames(`turn jawΔ=${signed.toFixed(4)}/±${YAW_DELTA} skewΔ=${skewΔ.toFixed(4)}/±${SKEW_DELTA} drift=${driftΔ.toFixed(4)}/${CENTRE_DRIFT_MAX} explains=${explained.toFixed(4)} agree=${agree}`);
      // Safety terms hold throughout; only the magnitudes get hysteresis, so a
      // slide never sneaks through the hold.
      const safe = agree && stayedPut && rotationDominates;
      if (safe) peakRatio = Math.max(peakRatio, Math.min(delta / YAW_DELTA, Math.abs(skewΔ) / SKEW_DELTA));
      const armTurn = delta >= YAW_DELTA && Math.abs(skewΔ) >= SKEW_DELTA && safe;
      const holdTurn = delta >= YAW_DELTA * HOLD_FRACTION
        && Math.abs(skewΔ) >= SKEW_DELTA * HOLD_FRACTION && safe;
      if (sustained(armTurn, holdTurn)) {
        onStatus?.({ label: 'Turn detected', guide: 'turn', dir: turnSide, left: 100, right: 100, state: 'ok' });
        onPass?.(peakRatio);
        return true;
      }
      if (!stayedPut) {
        onStatus?.({ label: 'Keep your head in place — turn, don\'t move', guide: 'turn', left: 0, right: 0 });
        await sleep(60);
        continue;
      }
      // Bar = the WEAKER signal, and empty while the safety terms fail: on
      // magnitudes alone a slide filled it to 99% that could never pass.
      const pct = (agree && rotationDominates)
        ? Math.min(99, Math.round(Math.min(
          delta / YAW_DELTA, Math.abs(skewΔ) / SKEW_DELTA,
        ) * 100))
        : 0;
      const movingLeft = signed > 0;   // nose drifts toward higher x when turning to their left
      onStatus?.({
        label: `Turn head ${turnSide}`,
        guide: 'turn', dir: turnSide,
        left: movingLeft ? pct : 0,
        right: movingLeft ? 0 : pct,
      });

    } else if (type === 'smile') {
      const m = mouthMetrics(pts);
      const liftΔ = m.lift - liftNeutral;
      const widthΔ = m.width - widthNeutral;
      debugFrames(`smile liftΔ=${liftΔ.toFixed(4)}/${SMILE_LIFT_DELTA} widthΔ=${widthΔ.toFixed(4)}/${SMILE_WIDTH_DELTA}`);
      // BOTH must move: a jaw drop widens nothing; lift without widening is a head tilt.
      peakRatio = Math.max(peakRatio, Math.min(liftΔ / SMILE_LIFT_DELTA, widthΔ / SMILE_WIDTH_DELTA));
      if (sustained(liftΔ >= SMILE_LIFT_DELTA && widthΔ >= SMILE_WIDTH_DELTA)) {
        onStatus?.({ label: 'Smile detected', guide: 'smile', left: 100, right: 100, state: 'ok' });
        onPass?.(peakRatio);
        return true;
      }
      const pct = Math.max(0, Math.min(99, Math.round(Math.min(
        (liftΔ / SMILE_LIFT_DELTA), (widthΔ / SMILE_WIDTH_DELTA),
      ) * 100)));
      onStatus?.({ label: 'Smile', guide: 'smile', left: pct, right: pct });

    } else if (type === 'mouth-open') {
      const openΔ = mouthMetrics(pts).open - openNeutral;
      debugFrames(`mouth openΔ=${openΔ.toFixed(3)}/${MOUTH_OPEN_DELTA}`);
      peakRatio = Math.max(peakRatio, openΔ / MOUTH_OPEN_DELTA);
      if (sustained(openΔ >= MOUTH_OPEN_DELTA)) {
        onStatus?.({ label: 'Mouth open detected', guide: 'mouth', left: 100, right: 100, state: 'ok' });
        onPass?.(peakRatio);
        return true;
      }
      const pct = Math.max(0, Math.min(99, Math.round((openΔ / MOUTH_OPEN_DELTA) * 100)));
      onStatus?.({ label: 'Open your mouth', guide: 'mouth', left: pct, right: pct });

    } else if (type === 'raise-brows') {
      // Rolling RELAXED reference, not the baseline: brow-to-lid shifts with
      // pitch and distance (rest sat 0.030 above neutral while a raise added
      // 0.015). Fed only by non-raise frames, so holding cannot erase it.
      const browNow = browLift(pts);
      const sortedBrow = browRefHist.map(e => e.v).sort((a, b) => a - b);
      const browRef = sortedBrow.length >= 6
        ? sortedBrow[Math.floor(sortedBrow.length * 0.3)]
        : browNeutral;
      const nowMs = Date.now();
      browWindow.push({ t: nowMs, v: browNow });
      while (browWindow.length && nowMs - browWindow[0].t > BROW_WINDOW_MS) browWindow.shift();
      const browMean = browWindow.reduce((a, b) => a + b.v, 0) / (browWindow.length || 1);
      const browΔ = browMean - browRef;
      if (browNow - browRef < BROW_DELTA * 0.5) {
        browRefHist.push({ t: Date.now(), v: browNow });
        while (browRefHist.length && Date.now() - browRefHist[0].t > OPEN_REF_MS) browRefHist.shift();
      }
      debugFrames(`brow browΔ=${browΔ.toFixed(4)}/${BROW_DELTA} ref=${browRef.toFixed(4)} raw=${browNow.toFixed(4)} n=${browWindow.length}`);
      peakRatio = Math.max(peakRatio, browΔ / BROW_DELTA);
      if (sustained(browΔ >= BROW_DELTA)) {
        onStatus?.({ label: 'Eyebrows detected', guide: 'brow', left: 100, right: 100, state: 'ok' });
        onPass?.(peakRatio);
        return true;
      }
      const pct = Math.max(0, Math.min(99, Math.round((browΔ / BROW_DELTA) * 100)));
      onStatus?.({ label: 'Raise your eyebrows', guide: 'brow', left: pct, right: pct });

    } else if (type === 'close-eyes') {
      const rightEAR = eyeAspectRatio(pts.slice(36, 42));
      const leftEAR = eyeAspectRatio(pts.slice(42, 48));
      const ear = (rightEAR + leftEAR) / 2;
      const now = Date.now();
      earWindow.push({ t: now, ear });
      // Keep MORE than the hold: pruning at CLOSE_HOLD_MS kept the span just under
      // it by construction (observed stuck at ~330 ms), so it never passed.
      while (earWindow.length && now - earWindow[0].t > OPEN_REF_MS) earWindow.shift();

      // WINDOW MEAN against the RECENT open eye: EAR drifts ~0.05 per session vs
      // a ~0.017 closure, so a fixed baseline false-passed open eyes (mean 0.311
      // vs 0.314). MEDIAN, not 80th percentile: mean-vs-high-percentile builds in
      // a gap that false-passed open eyes (mean 0.321 vs 0.321, openRef 0.336).
      const sortedOpen = openRefHist.map(e => e.ear).sort((a, b) => a - b);
      const openRef = sortedOpen.length >= 6
        ? sortedOpen[Math.floor(sortedOpen.length * 0.5)]
        : (earOpen || 0.30);
      // Floor 0.018: a real closure drops 0.018-0.027, drift alone 0.015; 3-sigma
      // of frame noise does not bound drift, so the floor governs.
      const margin = Math.max(3.0 * (earSdNeutral || 0.008), 0.018);
      const closedBelow = openRef - margin;
      if (ear >= closedBelow + margin * 0.5) sawEyesOpen = true;   // clearly open first

      // Sustained-for and measured-enough resolved separately (eye-hold.ts);
      // `fps` is logged so a slow device is visible in the trace.
      const hold = closureHold(earWindow, now, CLOSE_HOLD_MS);
      const { mean: windowMean, held } = hold;
      const span = hold.bufferSpan;
      debugFrames(`eyes ear=${ear.toFixed(3)} mean=${windowMean.toFixed(3)} openRef=${openRef.toFixed(3)} threshold=${closedBelow.toFixed(3)} span=${span}ms sampleSpan=${hold.sampleSpan}ms n=${hold.samples.length} fps=${hold.fps.toFixed(1)} held=${held}`);

      if (sawEyesOpen && held && windowMean <= closedBelow) {
        onStatus?.({ label: 'Eyes closed detected', guide: 'eyes', left: 100, right: 100, state: 'ok' });
        onPass?.(Math.max(peakRatio, margin > 0 ? (openRef - windowMean) / margin : 1));
        return true;
      }
      // Bar (for the approach; the pass is announced by tone) reads openRef, the
      // SAME reference as the test: against the setup snapshot, drift (0.333 →
      // 0.312, eyes open) showed 99% while the test could not fire.
      const depth = openRef > 0 ? (openRef - windowMean) / margin : 0;
      // Scaled by EVERY term the pass depends on — depth, time and sample count.
      const coverage = Math.min(1, span / CLOSE_HOLD_MS)
        * Math.min(1, hold.samples.length / MIN_HOLD_SAMPLES);
      const pct = Math.max(0, Math.min(99, Math.round(depth * coverage * 100)));
      // Feed the reference only CLEARLY open frames (within 0.4 margin of it).
      // "Not passing yet" includes the whole descent, which dragged the reference
      // after the eyes (0.318 → 0.292) until a good closure could never pass.
      if (ear >= openRef - margin * 0.4) {
        openRefHist.push({ t: now, ear });
        while (openRefHist.length && now - openRefHist[0].t > OPEN_REF_MS) openRefHist.shift();
      }
      onStatus?.({
        label: sawEyesOpen ? (windowMean <= closedBelow ? 'Keep them closed' : 'Close your eyes') : 'Look at the camera',
        guide: 'eyes', left: pct, right: pct,
      });
    }

    // Blink polls as tight as detection allows, or a ~100 ms closure falls between frames.
    await sleep(type === 'blink' ? 20 : 60);
  }

  // Log the near-miss: tells "did nothing" from "threshold too tight".
  if (type === 'blink') {
    debugMetrics(`blink TIMEOUT deepest=${earMin === Infinity ? 'n/a' : earMin.toFixed(3)} needed<${((earOpen || 0.30) * BLINK_DROP).toFixed(3)} open=${earOpen.toFixed(3)}`);
  }
  onStatus?.({ label: 'Timed out — try again', guide, state: 'fail', left: 0, right: 0 });
  return false;
}

// ──── Quantization ────

/** Round each component to QUANT_BIN — for key derivation only, never before a comparison. */
export function quantizeDescriptor(descriptor: number[]): number[] {
  return descriptor.map((v) => Math.round(v / QUANT_BIN) * QUANT_BIN);
}

// ──── Face-Derived Key ────

/** AES key from a quantized descriptor; the per-account salt stops cross-account precomputation. */
export async function deriveFaceKey(quantized: number[], accountPub: string): Promise<CryptoKey> {
  const descriptorStr = quantized.map((v) => v.toFixed(4)).join(',');
  const encoded = new TextEncoder().encode(descriptorStr);
  const salt = new TextEncoder().encode(`neuronchain-face-v2:${accountPub}`);

  const keyMaterial = await crypto.subtle.importKey(
    'raw', encoded, 'PBKDF2', false, ['deriveKey'],
  );

  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** 32 raw bytes from a quantized descriptor; same KDF and salt as deriveFaceKey. */
export async function deriveFaceRawBits(quantized: number[], accountPub: string): Promise<Uint8Array> {
  const descriptorStr = quantized.map((v) => v.toFixed(4)).join(',');
  const encoded = new TextEncoder().encode(descriptorStr);
  const salt = new TextEncoder().encode(`neuronchain-face-v2:${accountPub}`);

  const keyMaterial = await crypto.subtle.importKey(
    'raw', encoded, 'PBKDF2', false, ['deriveBits'],
  );

  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMaterial,
    256,
  );
  return new Uint8Array(bits);
}

/** Encrypt with a face-derived AES-GCM key; base64(IV || ciphertext). */
export async function encryptWithFaceKey(data: string, faceKey: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(data);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    faceKey,
    encoded,
  );
  const combined = new Uint8Array(iv.length + new Uint8Array(ciphertext).length);
  combined.set(iv);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return uint8ToBase64(combined);
}

/** Decrypt with a face-derived AES-GCM key; null on wrong key / corrupted data. */
export async function decryptWithFaceKey(encrypted: string, faceKey: CryptoKey): Promise<string | null> {
  try {
    const raw = atob(encrypted);
    const combined = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) combined[i] = raw.charCodeAt(i);
    const iv = combined.slice(0, 12);
    const ciphertext = combined.slice(12);
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      faceKey,
      ciphertext,
    );
    return new TextDecoder().decode(decrypted);
  } catch {
    return null; // Wrong face - decryption failed
  }
}

// ──── Comparison ────

/**
 * "Same person?" on RAW descriptors. Passing quantized ones roughly halves the
 * effective threshold (see QUANT_BIN) — the cross-lighting recovery bug.
 */
export function compareFaces(a: number[], b: number[]): { distance: number; match: boolean } {
  let sum = 0;
  for (let i = 0; i < 128; i++) sum += (a[i] - b[i]) ** 2;
  const distance = Math.sqrt(sum);
  return { distance, match: distance < MATCH_THRESHOLD };
}

/**
 * How much one sitting's enrollment samples disagree (pairwise `max`, `mean`).
 * Measures capture STABILITY, not fidelity (see ENROLL_SPREAD_LIMIT). No luma
 * floor is used: webcam auto-gain makes a dark room read bright.
 */
export function descriptorSpread(descriptors: number[][]): { mean: number; max: number } {
  let sum = 0, max = 0, pairs = 0;
  for (let i = 0; i < descriptors.length; i++) {
    for (let j = i + 1; j < descriptors.length; j++) {
      const d = compareFaces(descriptors[i], descriptors[j]).distance;
      sum += d; pairs++;
      if (d > max) max = d;
    }
  }
  return { mean: pairs ? sum / pairs : 0, max };
}

/**
 * Reject an enrollment whose own samples are as far apart as two different
 * people may be — a backstop against captures that cannot work, not a lighting
 * gate. Measured 2026-08-15, same face: dim + flashlight max 0.150 (luma 147),
 * daylight max 0.154 (luma 172) — so tightening would reject the good capture
 * first. Recoverability is decided by the cross-session distance (`matchOrLog`).
 * ARCHITECTURE.md §10.6.
 */
export const ENROLL_SPREAD_LIMIT = MATCH_THRESHOLD;
/** Logged, not enforced; nothing measured so far (~0.15) has reached it. */
export const ENROLL_SPREAD_WARN = MATCH_THRESHOLD / 2;

// ──── Hashing ────

export async function hashDescriptor(descriptor: number[]): Promise<string> {
  const str = descriptor.map((v) => v.toFixed(4)).join(',');
  const encoded = new TextEncoder().encode(str);
  const hashBuffer = await crypto.subtle.digest('SHA-256', encoded);
  return bytesToHex(new Uint8Array(hashBuffer));
}

// ──── Helpers ────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Base64 without the spread operator (safe for large arrays). */
function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export { MATCH_THRESHOLD, ENROLLMENT_SAMPLES, QUANT_BIN };
