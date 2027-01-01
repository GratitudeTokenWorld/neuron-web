/**
 * The judged camera session (D14): the client's capture flow — setup with the
 * depth sweep, every expression plus a head turn, three samples — driven from
 * frames the browser streams, on the relay's clock, in an order the relay
 * draws and reveals one action at a time. The DECISIONS are the repo's pure
 * modules (src/core/face/*), unchanged; only the driver is here. Ported from
 * WOTLK.FUN face/src/liveness/session.ts, plus the transcript: every frame
 * analysed is recorded by hash, time and detector input size, and each stage
 * names the frames it was judged on, so a second relay can re-judge them
 * (judge-protocol.ts). Frames themselves are never kept.
 */
import { randomInt } from 'node:crypto';
import type { Analyzer, Detection } from './analyzer.js';
import { sha256Hex, type FrameSource } from './frames.js';
import { CALIBRATION_TIMEOUT_MS, FIRST_FACE_TIMEOUT_MS, NeutralCalibrator, type CalibrationStep } from '../../src/core/face/calibration.js';
import { ACTION_TIMEOUT_MS, ChallengeDetector, CLOSE_HOLD_MS } from '../../src/core/face/challenges.js';
import {
  CHALLENGE_EXPRESSIONS, EXPRESSIONS_PER_RUN, noFaceMessage, type CaptureCue, type ChallengeAction, TURN_IN_PLACE
} from '../../src/core/face/cues.js';
import { NO_LOG } from '../../src/core/face/debug.js';
import { eyeChange, eyeChangeText, type EyePatch } from '../../src/core/face/eye-patch.js';
import { faceScale, metricsOf, rollDegrees, type NeutralBaseline, type Point } from '../../src/core/face/landmarks.js';
import { PoseLog, type PoseStage } from '../../src/core/face/pose3d.js';
import { squareSide } from '../../src/core/capture-guide.js';
import { averageDescriptors, classifySpread, compareFaces, descriptorSpread, ENROLLMENT_SAMPLES } from '../../src/core/face/matching.js';
import { absence, absenceBroken, faceCountVerdict, markMissed, markSeen, newFramePresenceGuard, noFaceCueDue, presenceSummary, type PresenceGuard } from '../../src/core/face/presence.js';
import { MAX_REST_FRAMES, type FrameRecord, type JudgeSegments } from '../../src/core/judge-protocol.js';

export interface SessionEvents {
  cue(cue: CaptureCue): void;
  steps(done: number, active: number, total: number): void;
}

/** Counts and times for the log line of a failed check — never a picture or a face. */
export interface SessionStats {
  /** `misses`: waits in which no frame came (stalls). `maxGapMs`: longest interval between two ANALYSED frames — not a no-face gap. */
  frames: number; faces: number; misses: number; maxGapMs: number; lumaSum: number; width: number; height: number;
  /** Why analysed frames had no single face: none found, more than one, not decodable. */
  noFace: number; multiFrames: number; undecodable: number;
  /** Frames whose face was found only by the second look at the other input size (otherInput). */
  fallbacks: number;
  /** Eye span / square side of the last single face, and the largest seen (-1 = none): says "too close" with a number. */
  lastFrac: number; maxFrac: number;
  /** Where the session was when it ended: setup:frame, setup:leg1..3, setup:baseline, action:<name>, rest:<name>, capture:<n>. */
  stage: string;
  /** Actions passed so far, in order: a failure at one action says little without what came before it. */
  passed: string[];
  /** On an action's timeout only: the closest it came (1 = its limit; the hold may still be missing) and the frames told to stop moving (-1: no timeout). */
  near: number; movedFrames: number;
  /** On a close-eyes timeout only: ChallengeDetector.eyesText. */
  eyesNear: string;
  /** ChallengeDetector.turnText of the head turn, passed or not. Log only. */
  turn: string;
  /** Frames without a face in which the person was told to turn back (ChallengeDetector.missed). */
  overTurned: number;
  /** eyeChangeText: did the picture change when the eyes closed? Logged to choose a limit from; NOTHING may decide on it yet (D0b.8). */
  eyes: string;
  /** PoseLog.text: the head's turn and depth in space. Log only; NOTHING may decide on it yet. */
  pose: string;
  /** Times setup started over because the face was gone too long. */
  restarts: number;
  /** presenceSummary at the end: the no-face run in ms AND frames, the limits, elapsed. */
  presence: string;
  /** Largest sweep-frame distance from the canonical — logged so T1 can measure the gate (a number, not a face). -1 = not reached. */
  sweepMax: number;
  /**
   * The runner-up box of each multi-face frame (detect-worker.ts secondFace), so T1 can tell a real second face from
   * a split detection of one head before anyone proposes changing the one-face rule. Capped; numbers only.
   */
  seconds: { score: number; overlap: number; size: number }[];
}
export const newSessionStats = (): SessionStats => ({
  frames: 0, faces: 0, misses: 0, maxGapMs: 0, lumaSum: 0, width: 0, height: 0, sweepMax: -1, seconds: [],
  noFace: 0, multiFrames: 0, undecodable: 0, fallbacks: 0, lastFrac: -1, maxFrac: -1, stage: 'queued', passed: [], near: -1, movedFrames: 0, eyesNear: '', turn: '', overTurned: 0, eyes: 'none', pose: 'none', restarts: 0, presence: '',
});

export type CaptureFailure =
  | { kind: 'presence'; reason?: 'stalled' }
  | { kind: 'setup'; reason: 'flat' | 'multi-face' | 'timeout' | 'no-face' }
  | { kind: 'challenge'; action: string }
  | { kind: 'capture' }
  | { kind: 'multi' }
  | { kind: 'quality' }
  /** The same bytes over and over: a looped still, never a camera (sensor noise changes every frame). */
  | { kind: 'static' }
  /** The face that did the depth sweep is not the face sampled (a splice: a live head for the sweep, a picture for the identity). */
  | { kind: 'identity' }
  | { kind: 'closed' };

/** The logged-only measurements, in every line of a session whatever its outcome. */
export const measuredText = (s: SessionStats): string => `eyes=[${s.eyes}] pose=[${s.pose}] restarts=${s.restarts}`;

export const meanLuma = (s: SessionStats): string => (s.frames ? String(Math.round(s.lumaSum / s.frames)) : '-');

/**
 * The `[Judge] check failed` line: the outcome, the stage it ended in, why frames missed, the face size, and the
 * presence numbers (no-face run in ms AND frames, limits, elapsed). Counts and times only — never an image or a descriptor.
 */
export function failureLine(f: CaptureFailure, s: SessionStats): string {
  const r = f as { reason?: string; action?: string };
  const frac = (x: number) => (x < 0 ? '-' : x.toFixed(3));
  return `${f.kind}${r.reason ? `:${r.reason}` : r.action ? `:${r.action}` : ''} stage=${s.stage} passed=${s.passed.join(',') || '-'}`
    + (s.near < 0 ? '' : ` near=${s.near.toFixed(2)} moved=${s.movedFrames}f`)
    + (s.eyesNear ? ` ear=${s.eyesNear}` : '')
    + (s.turn ? ` turn=[${s.turn}]` : '')
    + ` frames=${s.frames} faces=${s.faces} noface=${s.noFace} multi=${s.multiFrames} undecodable=${s.undecodable} stalls=${s.misses} fallback=${s.fallbacks} turnback=${s.overTurned}`
    + ` framegap=${s.maxGapMs}ms size=${s.width}x${s.height} luma=${meanLuma(s)} frac=${frac(s.lastFrac)}/max${frac(s.maxFrac)}`
    + (s.sweepMax >= 0 ? ` sweepDist=${s.sweepMax.toFixed(3)}` : '')
    + ` ${measuredText(s)}`
    + (s.seconds.length ? ` second=[${s.seconds.map(x => `s${x.score}/ov${x.overlap}/sz${x.size}`).join(' ')}]` : '')
    + ` | ${s.presence}`;
}

export interface JudgedSession {
  /** The three sample descriptors, computed here. */
  descriptors: number[][];
  frames: FrameRecord[];
  segments: JudgeSegments;
}

/**
 * Consecutive byte-identical analysed frames that end a session. Not a
 * liveness threshold — a camera never repeats a JPEG byte for byte — but the
 * cheap early abort against a looped still that would otherwise hold a judge
 * slot until the 60 s setup deadline (d0-d14 §3.4 "static-photo DoS").
 */
export const STATIC_RUN = 10;
/** Samples retaken when one disagrees with the others, before the capture is refused. */
const EXTRA_SAMPLES = 3;
/** Open-eye patches kept per session (2 KB each). */
const MAX_OPEN_EYES = 40;

/**
 * Second look, at the other input size, for a frame in which the requested size found no face. TinyFaceDetector
 * at 320 misses large and edge-cropped faces that 224 finds (cut off by the edge: 0.28 vs 0.68 of frames), 224
 * misses small ones that 320 finds (frac 0.2: 9/18 vs 12/18); either one finds 0.98 of comfortably framed faces
 * against 0.87 for 320 alone (MEASURED 2026-12-20, 18 real faces; TESTPLAN T1 log). Only on a miss, so the extra
 * worker time is bounded by the miss rate.
 */
export const otherInput = (size: number): 224 | 320 => (size === 224 ? 320 : 224);
/** The size that rescues the depth sweep's close faces — named for the tests. */
export const FALLBACK_INPUT = 224;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const sizeOf = (d: { width: number; height: number }) => ({ videoWidth: d.width, videoHeight: d.height });

type Seen = Detection & { idx: number; t: number };

/** Which of PoseLog's four moments a stage is; none for the rest. */
export const poseStage = (stage: string): PoseStage | null =>
  stage.startsWith('setup:leg') ? 'sweep' : stage === 'setup:baseline' ? 'base'
    : stage.startsWith('action:look-') ? 'turn' : stage.startsWith('capture:') ? 'hold' : null;

/** Exported for the tests only: judgeSession drives it. */
export class Judge {
  readonly frames: FrameRecord[] = [];
  /** Single-face rest frames (judge-protocol MAX_REST_FRAMES, thinned evenly when over). */
  readonly rests: number[] = [];
  private readonly began = Date.now();
  private lastAt = 0;
  private lastHash = '';
  private sameRun = 0;
  stalled = false;
  multi = false;
  static = false;
  /** The newest analysed frame's bytes — held only until the next one, for a depth-leg descriptor. */
  private lastBytes: Uint8Array | null = null;
  private lastSize = 320;
  /** Eye patches, by frame: open eyes (baseline, and rests other than the one after close-eyes) and the closing itself. */
  private readonly openEyes: EyePatch[] = [];
  private readonly closingEyes: { t: number; eyes: EyePatch }[] = [];
  /** Descriptors of the depth sweep's frames (legTags order); null where none came. */
  readonly legDescriptors: (number[] | null)[] = [];

  constructor(
    private readonly det: Analyzer,
    private readonly src: FrameSource,
    private readonly ev: SessionEvents,
    private readonly stats: SessionStats,
    /** ONE guard for the whole session; every analysed frame (and every stall) is marked here, nowhere else. */
    private readonly guard: PresenceGuard,
    /** The session's landmarks for the 3D measurement: gone with the session, never stored or sent. */
    private readonly pose: PoseLog,
  ) {}

  set stage(s: string) { this.stats.stage = s; this.pose.stage = poseStage(s); }

  get closed(): boolean { return this.src.closed || this.static; }

  /** The next frame, analysed and recorded. `idx` −1 = no frame came (or it was not a JPEG). */
  async detect(inputSize: number, withDescriptor = false): Promise<Seen> {
    const f = await this.src.next(1000);
    const now = Date.now();
    this.stalled = !f;
    if (!f) { this.stats.misses++; markMissed(this.guard); return { count: 0, width: 0, height: 0, luma: -1, idx: -1, t: now - this.began }; }
    let a = await this.det.analyze(f.bytes, inputSize, withDescriptor);
    // A face found at neither size is a miss; one found only at the other size is used, and the frame is recorded
    // at the size that found it, so a checker replays exactly that (spot.ts analyses each frame at its `s`).
    if (a && a.count === 0) {
      const other = otherInput(inputSize);
      const b = await this.det.analyze(f.bytes, other, withDescriptor);
      if (b && b.count > 0) { a = b; inputSize = other; this.stats.fallbacks++; }
    }
    this.lastBytes = f.bytes;
    this.lastSize = inputSize;
    const done = Date.now();
    const t = done - this.began;
    const h = sha256Hex(f.bytes);
    this.sameRun = h === this.lastHash ? this.sameRun + 1 : 1;
    this.lastHash = h;
    if (this.sameRun >= STATIC_RUN) this.static = true;
    // Recorded whether or not a face was found: the transcript is every frame analysed.
    const idx = this.frames.push({ h, t, s: inputSize }) - 1;
    const s = this.stats;
    s.frames++;
    if (this.lastAt) s.maxGapMs = Math.max(s.maxGapMs, done - this.lastAt);
    this.lastAt = done;
    if (!a) { s.undecodable++; markMissed(this.guard); return { count: 0, width: 0, height: 0, luma: -1, idx, t }; }
    s.width = a.width; s.height = a.height; s.lumaSum += a.luma;
    if (a.count === 1 && a.pts) {
      s.faces++;
      s.lastFrac = faceScale(a.pts) / squareSide(a.width, a.height);
      s.maxFrac = Math.max(s.maxFrac, s.lastFrac);
      markSeen(this.guard);
      if (a.eyes) this.keepEyes(a.eyes, t);
      try { this.pose.add(a.pts, { width: a.width, height: a.height }); } catch { /* a measurement may not end a check */ }
    } else {
      if (a.count > 1) { s.multiFrames++; if (a.second && s.seconds.length < 8) s.seconds.push(a.second); } else s.noFace++;
      markMissed(this.guard);
    }
    return { ...a, idx, t };
  }

  private keepEyes(eyes: EyePatch, t: number): void {
    const at = this.stats.stage;
    if (at === 'action:close-eyes') this.closingEyes.push({ t, eyes });
    else if ((at === 'setup:baseline' || (at.startsWith('rest:') && at !== 'rest:close-eyes')) && this.openEyes.length < MAX_OPEN_EYES) this.openEyes.push(eyes);
  }

  /** Once close-eyes has passed: its last CLOSE_HOLD_MS are the closed frames, exactly the span the detector required. */
  noteEyes(): void {
    if (!this.stats.passed.includes('close-eyes')) return;
    const end = this.closingEyes.at(-1)?.t ?? 0;
    this.stats.eyes = eyeChangeText(eyeChange(this.openEyes, this.closingEyes.filter(f => end - f.t <= CLOSE_HOLD_MS).map(f => f.eyes)));
  }

  private failCue(label: string): void {
    this.ev.cue({ label, guide: 'search', state: 'fail', left: 0, right: 0 });
  }

  /** A watched pause; its single-face frames are rest frames. */
  async holdPresence(ms: number, guard: PresenceGuard, rest: boolean): Promise<boolean> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (this.closed) return false;
      const d = await this.detect(224);
      const verdict = faceCountVerdict(d.count);
      if (verdict === 'multi') { this.multi = true; this.failCue('One face only'); return false; }
      if (verdict === 'one' && rest) this.addRest(d.idx);
      if (absenceBroken(guard)) { this.failCue(noFaceMessage(d.luma, 'Out of view')); return false; }
      await sleep(80);
    }
    return true;
  }

  private addRest(idx: number): void {
    this.rests.push(idx);
    // Thin to every other one when full: an even spread over every hold, bounded.
    if (this.rests.length > MAX_REST_FRAMES) {
      const kept = this.rests.filter((_, i) => i % 2 === 0);
      this.rests.length = 0;
      this.rests.push(...kept);
    }
  }

  /** Setup starts over: whoever comes back may be someone else, so nothing taken from before may count. */
  private startOver(): NeutralCalibrator {
    this.stats.restarts++;
    this.legDescriptors.length = 0;
    this.openEyes.length = 0;
    this.pose.clear();
    return new NeutralCalibrator(NO_LOG);
  }

  /**
   * A face gone past the limit starts setup over instead of ending the check: nothing is proven yet, so it costs the
   * person the steps and nobody gains. Hard ends stay: the absence ceiling, the first-face limit, the deadline (which a
   * restart does not extend) and a still picture. From the first action on, a lost face ends the check.
   */
  async calibrate(guard: PresenceGuard): Promise<
    { ok: true; neutral: NeutralBaseline; legs: number[]; baseline: number[] } | { ok: false; reason: 'presence' | 'flat' | 'multi-face' | 'timeout' | 'no-face' }
  > {
    const deadline = Date.now() + CALIBRATION_TIMEOUT_MS;
    const firstFaceBy = Date.now() + FIRST_FACE_TIMEOUT_MS;
    let cal = new NeutralCalibrator(NO_LOG);
    let startedOver = false; // once per absence, not once per missed frame
    while (Date.now() < deadline) {
      if (this.closed) return cal.fail('timeout') as { ok: false; reason: 'timeout' };
      this.stage = cal.phase === 'sweep' ? `setup:leg${cal.leg + 1}` : `setup:${cal.phase}`;
      // detect() marks a found face as seen, which erases how long it was gone: keep that from before.
      const before = { ...guard };
      const d = await this.detect(320);
      const multi = faceCountVerdict(d.count) === 'multi';
      if (d.count === 1 && d.pts) {
        if (!startedOver && absence(before) !== 'none') cal = this.startOver();
        startedOver = false;
      }
      // `armed` = one face was seen. Two faces throughout end here too, or a second picture would buy the full 60 s.
      if (!guard.armed && Date.now() > firstFaceBy) return { ok: false, reason: multi ? 'multi-face' : 'no-face' };
      if (!multi && !d.pts) {
        const gone = absence(guard);
        if (gone === 'ceiling') { absenceBroken(guard); return { ok: false, reason: 'presence' }; }
        if (gone === 'limit' && !startedOver) { cal = this.startOver(); startedOver = true; }
        const tooClose = cal.noFace();
        // A lost too-close face is told to move back at once; otherwise the current instruction stays until the
        // face has really been gone (noFaceCueDue) — a single blurred frame used to flicker "Show your face".
        if (d.idx >= 0 && tooClose) this.ev.cue(tooClose);
        else if (noFaceCueDue(guard)) {
          this.ev.cue({ label: d.idx >= 0 ? noFaceMessage(d.luma, 'Show your face') : 'Waiting for camera…', guide: 'search', left: 0, right: 0 });
        }
        await sleep(80);
        continue;
      }
      let step: CalibrationStep;
      if (multi) step = cal.multiFace(d.count);
      else {
        const legs = cal.legTags.length;
        step = cal.frame(metricsOf(d.pts as Point[], sizeOf(d)), rollDegrees(d.pts as Point[]), d.idx);
        // A leg was just confirmed on THIS frame: who did it? The sweep is the step a
        // picture cannot pass, so its frames are where identity is bound to liveness.
        if (cal.legTags.length > legs && this.lastBytes) {
          // At the size the frame is recorded at: that is the size a checker re-judges it at.
          const withId = await this.det.analyze(this.lastBytes, this.lastSize, true);
          this.legDescriptors.push(withId?.count === 1 && withId.descriptor ? withId.descriptor : null);
        }
      }
      if (step.kind === 'done') break;
      if (step.cue) this.ev.cue(step.cue);
      if (step.kind === 'fail') return { ok: false, reason: step.reason as 'flat' };
      if (step.sleepMs) await sleep(step.sleepMs);
    }
    const r = cal.finish();
    if (!r.ok) return { ok: false, reason: r.reason };
    return { ok: true, neutral: r.neutral, legs: [...cal.legTags], baseline: [...cal.baselineTags] };
  }

  /** One action against the user's own neutral, sustained. The analysed-frame range it was judged on, or null. */
  async challenge(type: ChallengeAction, guard: PresenceGuard, neutral: NeutralBaseline): Promise<{ from: number; pass: number } | null> {
    const deadline = Date.now() + ACTION_TIMEOUT_MS;
    const detector = new ChallengeDetector(type, neutral, NO_LOG);
    const from = this.frames.length;
    let near = 0, moved = 0;
    this.stage = `action:${type}`;
    this.ev.cue(detector.initialCue());
    while (Date.now() < deadline) {
      if (this.closed) return null;
      const d = await this.detect(detector.inputSize);
      if (faceCountVerdict(d.count) === 'multi') { this.multi = true; this.failCue('One face only'); return null; }
      if (!d.pts) {
        if (absenceBroken(guard)) { this.failCue(noFaceMessage(d.luma, 'Out of view')); return null; }
        const cue = detector.missed();
        if (cue) { this.stats.overTurned++; this.ev.cue(cue); }
        await sleep(100);
        continue;
      }
      // The recorded offset, not Date.now(): a re-judge replays exactly these times.
      const step = detector.step(metricsOf(d.pts, sizeOf(d)), d.t);
      this.stats.turn = detector.turnText() || this.stats.turn;
      this.ev.cue(step.cue);
      if (step.kind === 'pass') return { from, pass: d.idx };
      if (step.kind === 'progress') { near = Math.max(near, step.progress); if (step.cue.label === TURN_IN_PLACE) moved++; }
      await sleep(step.kind === 'calibrating' ? 30 : detector.pollMs);
    }
    this.stats.near = near;
    this.stats.movedFrames = moved;
    this.stats.eyesNear = detector.eyesText();
    this.ev.cue(detector.timeoutCue());
    return null;
  }

  /**
   * Three descriptors of the face that passed, each after a watched pause. One bad still (a blur, a dim frame) is
   * dropped and retaken: it used to throw away a whole passed session. All are judged live, under the same presence guard,
   * and the three kept must agree with each other and with the sweep, as before.
   */
  async samples(guard: PresenceGuard): Promise<{ descriptors: number[][]; idx: number[] } | 'quality' | null> {
    const descriptors: number[][] = [];
    const idx: number[] = [];
    let retries = 0, extra = 0;
    const pct = (n: number) => Math.round((n / ENROLLMENT_SAMPLES) * 100);
    for (;;) {
      if (descriptors.length === ENROLLMENT_SAMPLES) {
        if (classifySpread(descriptorSpread(descriptors).max) !== 'reject') break;
        if (extra++ >= EXTRA_SAMPLES) { this.failCue('Too dark or moving'); return 'quality'; }
        const apart = descriptors.map(d => descriptors.reduce((s, o) => s + compareFaces(d, o).distance, 0));
        const worst = apart.indexOf(Math.max(...apart));
        descriptors.splice(worst, 1);
        idx.splice(worst, 1);
      }
      const i = descriptors.length;
      this.stage = `capture:${i + 1}`;
      this.ev.cue({ label: `Hold still ${i + 1}/${ENROLLMENT_SAMPLES}`, guide: 'hold', left: pct(i), right: pct(i), sub: { done: i, total: ENROLLMENT_SAMPLES } });
      if (!await this.holdPresence(800, guard, false)) return null;
      const d = await this.detect(320, true);
      if (faceCountVerdict(d.count) === 'multi') { this.multi = true; this.failCue('One face only'); return null; }
      if (!d.descriptor) {
        if (retries++ > 10) return null;
        this.ev.cue({ label: noFaceMessage(d.luma, 'Look at the camera'), guide: 'search', left: pct(i), right: pct(i) });
        if (!await this.holdPresence(1000, guard, false)) return null;
        continue;
      }
      descriptors.push(d.descriptor);
      idx.push(d.idx);
    }
    if (guard.lost) return null;
    this.ev.cue({ label: 'Captured', guide: 'hold', state: 'ok', left: 100, right: 100, sub: { done: ENROLLMENT_SAMPLES, total: ENROLLMENT_SAMPLES } });
    return { descriptors, idx };
  }
}

const secureRandom = (n: number) => randomInt(0, n);

/** Every expression and one head turn, shuffled with the system's CSPRNG — the relay's draw, never the browser's. */
export function challengeOrder(rng: (n: number) => number = secureRandom): ChallengeAction[] {
  const turn: ChallengeAction = rng(2) === 0 ? 'look-left' : 'look-right';
  const seq: ChallengeAction[] = [...CHALLENGE_EXPRESSIONS.slice(0, EXPRESSIONS_PER_RUN), turn];
  for (let i = seq.length - 1; i > 0; i--) {
    const j = rng(i + 1);
    [seq[i], seq[j]] = [seq[j]!, seq[i]!];
  }
  return seq;
}

/**
 * Setup, every action in `sequence`, then three samples, under ONE presence
 * guard so the face that passes is the face sampled. The cue for an action is
 * sent only when it starts, so a client never sees the order ahead.
 */
export async function judgeSession(
  det: Analyzer, src: FrameSource, ev: SessionEvents, sequence: ChallengeAction[], stats: SessionStats = newSessionStats(),
): Promise<JudgedSession | { failure: CaptureFailure }> {
  // Frames AND time (presence.ts FACE_ABSENCE_LIMIT_FRAMES): the relay analyses a frame every 365–572 ms, so a
  // clock-only 1000 ms limit was 2–3 misses. Armed by the first face, as on the client.
  const presence = newFramePresenceGuard();
  const pose = new PoseLog();
  try {
    return await judged(det, src, ev, sequence, stats, presence, pose);
  } finally {
    stats.presence = presenceSummary(presence);
    try { stats.pose = pose.text(); } catch { stats.pose = 'failed'; }
  }
}

async function judged(
  det: Analyzer, src: FrameSource, ev: SessionEvents, sequence: ChallengeAction[], stats: SessionStats, presence: PresenceGuard, pose: PoseLog,
): Promise<JudgedSession | { failure: CaptureFailure }> {
  const judge = new Judge(det, src, ev, stats, presence, pose);
  const gone = (): CaptureFailure => judge.static ? { kind: 'static' } : judge.multi ? { kind: 'multi' }
    : judge.stalled ? { kind: 'presence', reason: 'stalled' } : { kind: 'presence' };
  const ended = (): CaptureFailure | null => (judge.static ? { kind: 'static' } : src.closed ? { kind: 'closed' } : null);
  const total = sequence.length + 2;
  ev.steps(0, 0, total);
  const setup = await judge.calibrate(presence);
  if (ended()) return { failure: ended()! };
  if (!setup.ok) {
    return { failure: setup.reason === 'presence' || ((setup.reason === 'timeout' || setup.reason === 'no-face') && judge.stalled) ? gone() : { kind: 'setup', reason: setup.reason } };
  }
  ev.steps(1, 1, total);
  const actions: JudgeSegments['actions'] = [];
  for (const [i, action] of sequence.entries()) {
    const seg = await judge.challenge(action, presence, setup.neutral);
    if (ended()) return { failure: ended()! };
    if (!seg) return { failure: presence.lost || judge.multi ? gone() : { kind: 'challenge', action } };
    actions.push({ action, ...seg });
    stats.passed.push(action);
    judge.noteEyes();
    ev.steps(i + 2, i + 2, total);
    ev.cue({ label: 'Relax your face', guide: 'hold', left: 0, right: 0 });
    judge.stage = `rest:${action}`;
    if (!await judge.holdPresence(1000, presence, true)) return { failure: ended() ?? gone() };
    judge.noteEyes();
  }
  const s = await judge.samples(presence);
  if (ended()) return { failure: ended()! };
  if (s === 'quality') return { failure: { kind: 'quality' } };
  if (!s) return { failure: presence.lost || judge.multi ? gone() : { kind: 'capture' } };
  if (judge.rests.length === 0) return { failure: { kind: 'capture' } };
  // Same human at the sweep and at the samples (MATCH_THRESHOLD, compareFaces — CLAUDE.md
  // gate list). Without it a live head passes the sweep and actions while a picture of
  // someone else supplies the descriptor that becomes the identity.
  const canonical = averageDescriptors(s.descriptors);
  const sweep = judge.legDescriptors.map(d => (d ? compareFaces(d, canonical) : null));
  stats.sweepMax = Math.max(...sweep.map(c => c?.distance ?? Infinity));
  if (sweep.length !== setup.legs.length || sweep.some(c => !c?.match)) return { failure: { kind: 'identity' } };
  ev.steps(total, total, total);
  return {
    descriptors: s.descriptors,
    frames: judge.frames,
    segments: { legs: setup.legs, baseline: setup.baseline, actions, rests: [...judge.rests], samples: s.idx },
  };
}
