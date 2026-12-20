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
import { CALIBRATION_TIMEOUT_MS, NeutralCalibrator, type CalibrationStep } from '../../src/core/face/calibration.js';
import { ACTION_TIMEOUT_MS, ChallengeDetector } from '../../src/core/face/challenges.js';
import {
  CHALLENGE_EXPRESSIONS, EXPRESSIONS_PER_RUN, noFaceMessage, type CaptureCue, type ChallengeAction,
} from '../../src/core/face/cues.js';
import { NO_LOG } from '../../src/core/face/debug.js';
import { metricsOf, rollDegrees, type NeutralBaseline, type Point } from '../../src/core/face/landmarks.js';
import { averageDescriptors, classifySpread, compareFaces, descriptorSpread, ENROLLMENT_SAMPLES } from '../../src/core/face/matching.js';
import { absenceBroken, faceCountVerdict, markSeen, newPresenceGuard, type PresenceGuard } from '../../src/core/face/presence.js';
import { MAX_REST_FRAMES, type FrameRecord, type JudgeSegments } from '../../src/core/judge-protocol.js';

export interface SessionEvents {
  cue(cue: CaptureCue): void;
  steps(done: number, active: number, total: number): void;
}

/** Counts and times for the log line of a failed check — never a picture or a face. */
export interface SessionStats {
  frames: number; faces: number; misses: number; maxGapMs: number; lumaSum: number; width: number; height: number;
  /** Largest sweep-frame distance from the canonical — logged so T1 can measure the gate (a number, not a face). -1 = not reached. */
  sweepMax: number;
}
export const newSessionStats = (): SessionStats => ({ frames: 0, faces: 0, misses: 0, maxGapMs: 0, lumaSum: 0, width: 0, height: 0, sweepMax: -1 });

export type CaptureFailure =
  | { kind: 'presence'; reason?: 'stalled' }
  | { kind: 'setup'; reason: 'flat' | 'multi-face' | 'timeout' }
  | { kind: 'challenge'; action: string }
  | { kind: 'capture' }
  | { kind: 'multi' }
  | { kind: 'quality' }
  /** The same bytes over and over: a looped still, never a camera (sensor noise changes every frame). */
  | { kind: 'static' }
  /** The face that did the depth sweep is not the face sampled (a splice: a live head for the sweep, a picture for the identity). */
  | { kind: 'identity' }
  | { kind: 'closed' };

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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const sizeOf = (d: { width: number; height: number }) => ({ videoWidth: d.width, videoHeight: d.height });

type Seen = Detection & { idx: number; t: number };

class Judge {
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
  /** Descriptors of the depth sweep's frames (legTags order); null where none came. */
  readonly legDescriptors: (number[] | null)[] = [];

  constructor(
    private readonly det: Analyzer,
    private readonly src: FrameSource,
    private readonly ev: SessionEvents,
    private readonly stats: SessionStats,
  ) {}

  get closed(): boolean { return this.src.closed || this.static; }

  /** The next frame, analysed and recorded. `idx` −1 = no frame came (or it was not a JPEG). */
  async detect(inputSize: number, withDescriptor = false): Promise<Seen> {
    const f = await this.src.next(1000);
    const now = Date.now();
    this.stalled = !f;
    if (!f) { this.stats.misses++; return { count: 0, width: 0, height: 0, luma: -1, idx: -1, t: now - this.began }; }
    const a = await this.det.analyze(f.bytes, inputSize, withDescriptor);
    this.lastBytes = f.bytes;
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
    if (!a) return { count: 0, width: 0, height: 0, luma: -1, idx, t };
    s.width = a.width; s.height = a.height; s.lumaSum += a.luma;
    if (a.count === 1) s.faces++;
    return { ...a, idx, t };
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
      if (verdict === 'one') {
        markSeen(guard);
        if (rest) this.addRest(d.idx);
      }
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

  async calibrate(guard: PresenceGuard): Promise<
    { ok: true; neutral: NeutralBaseline; legs: number[]; baseline: number[] } | { ok: false; reason: 'presence' | 'flat' | 'multi-face' | 'timeout' }
  > {
    const deadline = Date.now() + CALIBRATION_TIMEOUT_MS;
    const cal = new NeutralCalibrator(NO_LOG);
    while (Date.now() < deadline) {
      if (this.closed) return cal.fail('timeout') as { ok: false; reason: 'timeout' };
      const d = await this.detect(320);
      const multi = faceCountVerdict(d.count) === 'multi';
      if (!multi && !d.pts) {
        if (absenceBroken(guard)) return { ok: false, reason: 'presence' };
        this.ev.cue({ label: d.idx >= 0 ? noFaceMessage(d.luma, 'Show your face') : 'Waiting for camera…', guide: 'search', left: 0, right: 0 });
        cal.noFace();
        await sleep(80);
        continue;
      }
      let step: CalibrationStep;
      if (multi) step = cal.multiFace(d.count);
      else {
        markSeen(guard);
        const legs = cal.legTags.length;
        step = cal.frame(metricsOf(d.pts as Point[], sizeOf(d)), rollDegrees(d.pts as Point[]), d.idx);
        // A leg was just confirmed on THIS frame: who did it? The sweep is the step a
        // picture cannot pass, so its frames are where identity is bound to liveness.
        if (cal.legTags.length > legs && this.lastBytes) {
          const withId = await this.det.analyze(this.lastBytes, 320, true);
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
    this.ev.cue(detector.initialCue());
    while (Date.now() < deadline) {
      if (this.closed) return null;
      const d = await this.detect(detector.inputSize);
      if (faceCountVerdict(d.count) === 'multi') { this.multi = true; this.failCue('One face only'); return null; }
      if (!d.pts) {
        if (absenceBroken(guard)) { this.failCue(noFaceMessage(d.luma, 'Out of view')); return null; }
        await sleep(100);
        continue;
      }
      markSeen(guard);
      // The recorded offset, not Date.now(): a re-judge replays exactly these times.
      const step = detector.step(metricsOf(d.pts, sizeOf(d)), d.t);
      this.ev.cue(step.cue);
      if (step.kind === 'pass') return { from, pass: d.idx };
      await sleep(step.kind === 'calibrating' ? 30 : detector.pollMs);
    }
    this.ev.cue(detector.timeoutCue());
    return null;
  }

  /** Three descriptors of the face that passed, each after a watched pause. */
  async samples(guard: PresenceGuard): Promise<{ descriptors: number[][]; idx: number[] } | 'quality' | null> {
    const descriptors: number[][] = [];
    const idx: number[] = [];
    let retries = 0;
    const pct = (n: number) => Math.round((n / ENROLLMENT_SAMPLES) * 100);
    for (let i = 0; i < ENROLLMENT_SAMPLES; i++) {
      this.ev.cue({ label: `Hold still ${i + 1}/${ENROLLMENT_SAMPLES}`, guide: 'hold', left: pct(i), right: pct(i), sub: { done: i, total: ENROLLMENT_SAMPLES } });
      if (!await this.holdPresence(800, guard, false)) return null;
      const d = await this.detect(320, true);
      if (faceCountVerdict(d.count) === 'multi') { this.multi = true; this.failCue('One face only'); return null; }
      if (!d.descriptor) {
        if (retries++ > 10) return null;
        this.ev.cue({ label: noFaceMessage(d.luma, 'Look at the camera'), guide: 'search', left: pct(i), right: pct(i) });
        i--;
        if (!await this.holdPresence(1000, guard, false)) return null;
        continue;
      }
      markSeen(guard);
      descriptors.push(d.descriptor);
      idx.push(d.idx);
    }
    if (guard.lost || descriptors.length < ENROLLMENT_SAMPLES) return null;
    if (classifySpread(descriptorSpread(descriptors).max) === 'reject') {
      this.failCue('Too dark or moving');
      return 'quality';
    }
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
  const judge = new Judge(det, src, ev, stats);
  const presence = newPresenceGuard(undefined, undefined, false);
  const gone = (): CaptureFailure => judge.static ? { kind: 'static' } : judge.multi ? { kind: 'multi' }
    : judge.stalled ? { kind: 'presence', reason: 'stalled' } : { kind: 'presence' };
  const ended = (): CaptureFailure | null => (judge.static ? { kind: 'static' } : src.closed ? { kind: 'closed' } : null);
  const total = sequence.length + 2;
  ev.steps(0, 0, total);
  const setup = await judge.calibrate(presence);
  if (ended()) return { failure: ended()! };
  if (!setup.ok) {
    return { failure: setup.reason === 'presence' || (setup.reason === 'timeout' && judge.stalled) ? gone() : { kind: 'setup', reason: setup.reason } };
  }
  ev.steps(1, 1, total);
  const actions: JudgeSegments['actions'] = [];
  for (const [i, action] of sequence.entries()) {
    const seg = await judge.challenge(action, presence, setup.neutral);
    if (ended()) return { failure: ended()! };
    if (!seg) return { failure: presence.lost || judge.multi ? gone() : { kind: 'challenge', action } };
    actions.push({ action, ...seg });
    ev.steps(i + 2, i + 2, total);
    ev.cue({ label: 'Relax your face', guide: 'hold', left: 0, right: 0 });
    if (!await judge.holdPresence(1000, presence, true)) return { failure: ended() ?? gone() };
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
