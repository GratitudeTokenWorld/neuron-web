/**
 * Per-frame measurements from face-api's 68 landmarks — pure geometry, no DOM
 * and no detector, so every number a challenge compares against neutral can be
 * computed (and tested) from plain points.
 */
import { squareSide, squareOriginX } from '../capture-guide';

export type Point = { x: number; y: number };

/** Just the two fields the framing maths needs off a video element. */
export interface FrameSize { videoWidth: number; videoHeight: number }

export function dist(a: Point, b: Point): number {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);
}

export function eyeAspectRatio(pts: Point[]): number {
  // pts[0..5] = 6 eye landmarks (one eye)
  // EAR = (||p2-p6|| + ||p3-p5||) / (2 * ||p1-p4||)
  const A = dist(pts[1], pts[5]);
  const B = dist(pts[2], pts[4]);
  const C = dist(pts[0], pts[3]);
  return C < 0.001 ? 0 : (A + B) / (2 * C);
}

/** Mean EAR of both eyes (right 36–41, left 42–47). */
export function meanEyeAspectRatio(pts: Point[]): number {
  const rightEAR = eyeAspectRatio(pts.slice(36, 42));
  const leftEAR = eyeAspectRatio(pts.slice(42, 48));
  return (rightEAR + leftEAR) / 2;
}

/**
 * Scale reference: outer eye corners (36 ↔ 45). Independent of mouth state and
 * of how far the user sits from the camera, so mouth measurements normalised by
 * it are comparable frame to frame.
 */
export function faceScale(pts: Point[]): number {
  return dist(pts[36], pts[45]);
}

/**
 * Mouth geometry, normalised by face scale and compared to the user's own
 * neutral. A smile is `lift` (corners rise above the mouth centre; y grows
 * downward) plus `width`; height/width measured OPENNESS and failed real smiles.
 */
export function mouthMetrics(pts: Point[]): { lift: number; width: number; open: number } {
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
export function frameCentreX(pts: Point[], video: FrameSize): number {
  const side = squareSide(video.videoWidth, video.videoHeight);
  const originX = squareOriginX(video.videoWidth, video.videoHeight);
  // Against the visible square, not the full width, or a face in a cropped-away
  // band could read as centred while off-screen.
  return (((pts[36].x + pts[45].x) / 2) - originX) / side;
}

/**
 * TWO yaw estimates from different landmark groups, which must agree in sign so
 * a deliberate turn is told from perspective drift. `skew`: nose to far vs near
 * outer eye corner over eye span (primary; eyes are the most stable landmarks).
 * `jawRatio`: nose between the jaw edges, 0.5 forward (noisier corroborator).
 */
export function yawSignals(pts: Point[]): { skew: number; jawRatio: number } {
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

/** Eyebrow raise: brow-centre to upper-eyelid gap, normalised by face scale. */
export function browLift(pts: Point[]): number {
  const s = faceScale(pts) || 1;
  const brow = (pts[19].y + pts[24].y) / 2;                       // mid of each eyebrow
  const lid = (pts[37].y + pts[38].y + pts[43].y + pts[44].y) / 4; // upper eyelids
  return (lid - brow) / s;
}

/** Head roll (tilt) in degrees from the outer eye corners, unsigned. */
export function rollDegrees(pts: Point[]): number {
  return Math.abs(Math.atan2(pts[45].y - pts[36].y, pts[45].x - pts[36].x) * 180 / Math.PI);
}

/** Every per-frame measurement the challenges compare against neutral. */
export interface FaceMetrics {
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
  /**
   * Room between the face outline (jaw 0–16, brows 17–26) and the nearest edge of the FULL frame — where
   * detection runs — in eye spans; negative = cut off. Absent when the frame size is unknown.
   */
  room?: number;
}

/** See FaceMetrics.room. */
export function edgeRoom(pts: Point[], video: FrameSize): number | undefined {
  const w = video.videoWidth, h = video.videoHeight, span = faceScale(pts);
  if (!w || !h || span < 1) return undefined;
  let r = Infinity;
  for (let i = 0; i <= 26; i++) {
    const p = pts[i];
    if (p) r = Math.min(r, p.x, w - p.x, p.y, h - p.y);
  }
  return r / span;
}

export function metricsOf(pts: Point[], video: FrameSize): FaceMetrics {
  const m = mouthMetrics(pts);
  const y = yawSignals(pts);
  return {
    ear: meanEyeAspectRatio(pts),
    lift: m.lift, width: m.width, open: m.open,
    yaw: y.jawRatio, skew: y.skew,
    centreX: frameCentreX(pts, video),
    brow: browLift(pts),
    frac: faceScale(pts) / squareSide(video.videoWidth, video.videoHeight),
    shape: (() => {
      const jaw = Math.abs(pts[16].x - pts[0].x);
      return jaw < 1 ? 0 : faceScale(pts) / jaw;
    })(),
    room: edgeRoom(pts, video),
  };
}

/** Neutral plus the measured jitter of the open-eye signal (see close-eyes). */
export interface NeutralStats { earSd: number; }

/** The user's relaxed face, measured once per enrollment. */
export type NeutralBaseline = FaceMetrics & NeutralStats;
