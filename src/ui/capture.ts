/**
 * Camera modal, capture audio + cue, and the two face-capture flows
 * (challengeAndCapture for enrollment/change-face, recoveryProofCapture for recovery).
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { CHALLENGE_EXPRESSIONS, type ChallengeAction, EXPRESSIONS_PER_RUN, calibrateNeutral, captureFaceDescriptor, detectChallenge, enrollFace, faceMapFromFrames, holdPresence, jpegFrame, newPresenceGuard, stopCamera, type FaceMap } from '../core/face-verify';
import { TEST_FACE_BUILD, testFaceSeed } from '../core/test-face';
import type { TypedAttestation } from '../engine/core/attestation';
import { devSyntheticJudgement, judgeSession, spotCheck, type JudgeFailure, type JudgeTickets } from '../network/judge-client';
import { presenceSummary } from '../core/face/presence';
import type { CaptureCue } from '../core/face/cues';
import type { ActionProof, TrajectoryProof } from '../core/recovery-challenge';
import type { RelayRecoveryChallenge } from '../network/recovery-share';
import { $, escHtml } from './dom';
import { addLog } from './log';
import { appState } from './state';

export function showCameraModal() {
  $('#cameraModal').classList.add('active');
  $('#cameraStatus').innerHTML = '<span class="spinner"></span> Initializing...';
  resetCaptureCue();
}

export function hideCameraModal() {
  $('#cameraModal').classList.remove('active');
  if (appState.cameraStream) { stopCamera(appState.cameraStream); appState.cameraStream = null; }
  $('#cameraStatus').textContent = '';
  resetCaptureCue();
}

export function setCameraStatus(html: string) {
  $('#cameraStatus').innerHTML = html;
}

// The wireframe guide's viewBox is a constant in the markup: the feed is cropped
// to a square (core/capture-guide.ts), so nothing is refitted on rotate.

// ──── Capture audio ────────────────────────────────────────────────────────
// A bar cannot be watched with eyes closed, so progress is also a rising tone,
// then a confirmation chime. Best-effort: silent if audio is unavailable.

let toneCtx: AudioContext | null = null;
let toneOsc: OscillatorNode | null = null;
let toneGain: GainNode | null = null;

function audioCtx(): AudioContext | null {
  try {
    if (!toneCtx) {
      const Ctx = window.AudioContext
        ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return null;
      toneCtx = new Ctx();
    }
    if (toneCtx.state === 'suspended') void toneCtx.resume();
    return toneCtx;
  } catch { return null; }
}

/** Peak gains (1.5× the original 0.025 / 0.07); the sweep must stay under the chime or the chime stops reading as an event. */
const TONE_GAIN = 0.0375;
const BEEP_GAIN = 0.105;

/** Map 0–100% onto a rising two-octave sweep (220 Hz → 880 Hz). */
function setProgressTone(pct: number): void {
  const ctx = audioCtx();
  if (!ctx) return;
  try {
    if (!toneOsc) {
      toneOsc = ctx.createOscillator();
      toneGain = ctx.createGain();
      toneOsc.type = 'sine';
      toneGain.gain.value = 0;
      toneOsc.connect(toneGain).connect(ctx.destination);
      toneOsc.start();
    }
    const t = ctx.currentTime;
    if (pct <= 0) { toneGain!.gain.setTargetAtTime(0, t, 0.04); return; }
    // Exponential in pitch so the rise sounds linear to the ear.
    toneOsc.frequency.setTargetAtTime(220 * Math.pow(4, Math.min(1, pct / 100)), t, 0.05);
    toneGain!.gain.setTargetAtTime(TONE_GAIN, t, 0.05);
  } catch { /* ignore */ }
}

function stopProgressTone(): void {
  try {
    if (toneGain && toneCtx) toneGain.gain.setTargetAtTime(0, toneCtx.currentTime, 0.03);
  } catch { /* ignore */ }
}

/** Two-note confirmation, clearly distinct from the sweep that precedes it. */
function beepOk(): void {
  const ctx = audioCtx();
  if (!ctx) return;
  try {
    [[988, 0], [1319, 0.09]].forEach(([freq, at]) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      const t0 = ctx.currentTime + at;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(BEEP_GAIN, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.18);
    });
  } catch { /* ignore */ }
}

/**
 * Render one capture cue — header line, centre-out bar and wireframe guide —
 * from a single source, so the surfaces never disagree. Labels stay
 * sentence-case in source (translatable); CSS uppercases them.
 */
function renderCaptureCue(cue: CaptureCue): void {
  // Audio mirrors the bar: sweep up while approaching, chime on success, silence
  // on failure. Only the action guides get a tone — 'hold'/'search' are waits.
  const progress = Math.max(cue.left ?? 0, cue.right ?? 0);
  if (cue.state === 'ok') { stopProgressTone(); beepOk(); }
  else if (cue.state === 'fail' || cue.guide === 'hold' || cue.guide === 'search') stopProgressTone();
  else setProgressTone(progress);
  const colour = cue.state === 'ok' ? 'var(--success)' : cue.state === 'fail' ? 'var(--danger)' : '';
  setCameraStatus(
    `<span class="cue-label"${colour ? ` style="color:${colour}"` : ''}>${escHtml(cue.label)}</span>`,
  );
  const bar = document.getElementById('captureBar');
  const l = document.getElementById('captureBarL');
  const r = document.getElementById('captureBarR');
  if (bar && l && r) {
    if (cue.state) bar.setAttribute('data-state', cue.state); else bar.removeAttribute('data-state');
    l.style.transform = `scaleX(${Math.max(0, Math.min(100, cue.left ?? 0)) / 100})`;
    r.style.transform = `scaleX(${Math.max(0, Math.min(100, cue.right ?? 0)) / 100})`;
  }
  // Sub-step progress fills the ACTIVE step's box a third at a time (steps 0 and
  // 6 — the depth legs and the capture samples). Applied to whichever box is
  // active, so the phases stay the single source of "which step am I in".
  if (cue.sub) {
    const active = document.querySelector<HTMLElement>('#captureSteps > i.active');
    const frac = cue.sub.total > 0 ? Math.max(0, Math.min(1, cue.sub.done / cue.sub.total)) : 0;
    active?.style.setProperty('--fill', frac.toFixed(3));
  }
  const guide = document.getElementById('captureGuide');
  if (guide) {
    guide.setAttribute('data-guide', cue.guide);
    // Chevrons point the way the user is ASKED to turn, never inferred from the fill.
    if (cue.dir) guide.setAttribute('data-dir', cue.dir);
    // Depth: the inner oval follows the bar's progress (0.5 → 1.0 lands on the
    // target oval on approach), so it moves only when the user does.
    if (cue.guide === 'depth' && cue.depth) {
      // Which way to travel: the arrows point + drift outward on a "move back"
      // leg and inward on a "move closer" one (see .cg-depth-arrow).
      guide.setAttribute('data-depth', cue.depth);
      const p = Math.max(0, Math.min(100, progress)) / 100;
      const scale = cue.depth === 'in' ? 0.5 + 0.5 * p : 1 - 0.5 * p;
      guide.style.setProperty('--depth-scale', scale.toFixed(3));
    }
  }
}

/**
 * Step tracker: `done` boxes go green, `active` is in progress (-1 = none). In
 * enrollment 0 = setup, 1-5 = the actions, 6 = capture. `--fill` is cleared on
 * every box so a retried phase starts empty.
 */
function setCaptureSteps(done: number, active = -1): void {
  document.querySelectorAll<HTMLElement>('#captureSteps > i').forEach((el, i) => {
    el.classList.toggle('done', i < done);
    el.classList.toggle('active', i === active);
    el.style.removeProperty('--fill');
  });
}

/**
 * Render the tracker for `n` phases: 7 for enrollment (setup + 5 actions +
 * capture), 2 + the demanded actions for a fresh-device recovery (8 for two relays × 3).
 */
function setCaptureStepCount(n: number): void {
  const host = document.getElementById('captureSteps');
  if (!host) return;
  const count = Math.max(1, n);
  host.innerHTML = Array.from({ length: count }, (_, i) => `<i>${i}</i>`).join('');
  // CSS sizes boxes from `100cqw / --steps` and cannot count its own children.
  host.style.setProperty('--steps', String(count));
}

/** Clear bar + guide between phases so a stale animation never lingers. */
function resetCaptureCue(): void {
  stopProgressTone();
  setCaptureSteps(0);
  const bar = document.getElementById('captureBar');
  bar?.removeAttribute('data-state');
  (document.getElementById('captureBarL') as HTMLElement | null)?.style.setProperty('transform', 'scaleX(0)');
  (document.getElementById('captureBarR') as HTMLElement | null)?.style.setProperty('transform', 'scaleX(0)');
  const g = document.getElementById('captureGuide');
  g?.setAttribute('data-guide', '');
  // Drop the depth size so the next run starts from "far away", not wherever
  // the previous one left the ring.
  g?.style.removeProperty('--depth-scale');
}

/** Why a face capture run was rejected — callers render their own copy. */
type FaceCaptureFailure =
  | { kind: 'presence' }
  | { kind: 'setup'; reason: 'flat' | 'multi-face' | 'timeout' }
  | { kind: 'challenge'; action: string }
  | { kind: 'capture' }
  | { kind: 'quality' }
  // Judged sessions only (D14): what the relay decided.
  | { kind: 'multi' }
  | { kind: 'static' }
  | { kind: 'identity' }
  | { kind: 'spot'; reason?: string }
  | { kind: 'judge'; error: string };

export function faceCaptureErrorHtml(f: FaceCaptureFailure): string {
  if (f.kind === 'presence') {
    return '<span style="color:var(--danger)">Out of frame or too dark! Stay in view, and well lit, from the first check to the last sample.</span>';
  }
  if (f.kind === 'setup') {
    if (f.reason === 'flat') {
      return '<span style="color:var(--danger)">That looks like a photo or a screen, not a real face — the image did not change shape as it moved. Use your own face in front of the camera.</span>';
    }
    if (f.reason === 'multi-face') {
      return '<span style="color:var(--danger)">More than one face was in shot. Make sure you are alone in frame and try again.</span>';
    }
    return '<span style="color:var(--danger)">Could not set up the camera — get your face framed, level and lit, then follow the prompts: closer, back, then closer again.</span>';
  }
  if (f.kind === 'challenge') {
    return `<span style="color:var(--danger)">Timed out on "${escHtml(f.action)}". Try again.</span>`;
  }
  if (f.kind === 'quality') {
    // Spelled out because this is the one failure the user can definitively fix,
    // and the one that silently cost people their accounts: a capture this
    // inconsistent enrolls a face that will not match again later.
    return '<span style="color:var(--danger)">The captures of your face did not agree with each other — usually too little light, or movement during capture. Face a light source (a window or lamp in front of you, not behind), hold still, and try again.</span>';
  }
  if (f.kind === 'multi') {
    return '<span style="color:var(--danger)">A second face came into shot. Make sure you are alone in frame and try again.</span>';
  }
  if (f.kind === 'static') {
    return '<span style="color:var(--danger)">The camera image stopped changing — a frozen camera, or a still picture. Check the camera and try again.</span>';
  }
  if (f.kind === 'identity') {
    return '<span style="color:var(--danger)">The face at the start of the check was not the face at the end. Stay in front of the camera, alone, for the whole check.</span>';
  }
  if (f.kind === 'spot') {
    return '<span style="color:var(--danger)">The second relay could not confirm what the first one saw. Try again, in steady light.</span>';
  }
  if (f.kind === 'judge') return `<span style="color:var(--danger)">${escHtml(f.error)}</span>`;
  return '<span style="color:var(--danger)">No face detected. Try again with better lighting.</span>';
}

/** How long the completed bar stays up: long enough to read "done" and hear the chime, short of a stall. */
const CAPTURE_DONE_DWELL_MS = 450;

/**
 * The anti-spoofing half of every face flow: setup, every expression plus a head
 * turn in random order, then capture, under ONE presence guard so the face that
 * passes is the face captured. Shared by creation and change-face so neither is
 * easier to spoof. `turnHint`: the relay-issued turn (also the attestation nonce).
 */
export async function challengeAndCapture(
  video: HTMLVideoElement,
  turnHint?: 'look-left' | 'look-right',
): Promise<{ faceMap: FaceMap } | { failure: FaceCaptureFailure }> {
  const presence = newPresenceGuard(undefined, undefined, false);   // armed by the first face
  const turn = turnHint ?? (Math.random() < 0.5 ? 'look-left' : 'look-right');
  // Every expression plus the head turn, order drawn fresh each run.
  const sequence: ChallengeAction[] = [...CHALLENGE_EXPRESSIONS.slice(0, EXPRESSIONS_PER_RUN), turn];
  for (let i = sequence.length - 1; i > 0; i--) {             // Fisher–Yates
    const j = Math.floor(Math.random() * (i + 1));
    [sequence[i], sequence[j]] = [sequence[j], sequence[i]];
  }
  addLog(`FaceID: challenge sequence ${sequence.join(' → ')}`, 'info');
  // setup + one box per action + capture
  setCaptureStepCount(sequence.length + 2);

  // SETUP first (see calibrateNeutral): framing, depth sweep, one face, then the
  // neutral baseline once, at a known-good distance.
  setCaptureSteps(0, 0);
  const setup = await calibrateNeutral(video, cue => renderCaptureCue(cue), presence);
  if (!setup.ok) {
    addLog(`FaceID: setup failed (${setup.reason}) [${presenceSummary(presence)}]`, 'error');
    return { failure: setup.reason === 'presence' ? { kind: 'presence' } : { kind: 'setup', reason: setup.reason } };
  }
  const neutral = setup.neutral;
  setCaptureSteps(1, 1);

  for (const [i, action] of sequence.entries()) {
    const done = await detectChallenge(video, action, undefined, cue => renderCaptureCue(cue), presence, neutral);
    if (!done) {
      addLog(`FaceID: ${presence.lost ? 'out of frame or too dark' : `challenge "${action}" not detected`} [${presenceSummary(presence)}]`, 'error');
      return { failure: presence.lost ? { kind: 'presence' } : { kind: 'challenge', action } };
    }
    // Step 0 was setup, so action i completes step i+1; the next one becomes
    // active. After the last action `done` is 6 and step 6 (capture) is next.
    setCaptureSteps(i + 2, i + 2);
    // Watched pause — a blind sleep here would be a free window to swap faces —
    // and a beat for the user to drop the previous expression before the next
    // prompt (the baseline itself is now immune, measured once up front).
    renderCaptureCue({ label: 'Relax your face', guide: 'hold', left: 0, right: 0 });
    if (!await holdPresence(video, 1000, presence, cue => renderCaptureCue(cue))) {
      addLog(`FaceID: out of frame or too dark between checks [${presenceSummary(presence)}]`, 'error');
      return { failure: { kind: 'presence' } };
    }
  }

  const faceMap = await enrollFace(video, (_s, _t, cue) => renderCaptureCue(cue), presence);
  if (faceMap === 'low-quality') {
    // Refused BEFORE anything is sealed. Enrolling this would create an account
    // that cannot be recovered once the lighting changes, and by then the
    // descriptor is inside the key blob and on-chain — unfixable.
    addLog(`FaceID: capture quality too poor to enroll (samples disagree — add light, hold still) [${presenceSummary(presence)}]`, 'error');
    return { failure: { kind: 'quality' } };
  }
  if (!faceMap) {
    addLog(`FaceID: ${presence.lost ? 'out of frame or too dark during capture' : 'capture failed'} [${presenceSummary(presence)}]`, 'error');
    return { failure: presence.lost ? { kind: 'presence' } : { kind: 'capture' } };
  }
  // Tick the capture box and let the completed bar be SEEN before teardown.
  setCaptureSteps(sequence.length + 2);   // derived, not 7: the box count is per-run now
  addLog(`FaceID: passed [${presenceSummary(presence)}]`, 'info');
  await new Promise(resolve => setTimeout(resolve, CAPTURE_DONE_DWELL_MS));
  return { faceMap };
}

export type JudgedCapture =
  | { faceMap: FaceMap; attestations: TypedAttestation[]; nullifier: string }
  | { failure: FaceCaptureFailure; refusal?: string };

function fromJudge(f: JudgeFailure | undefined, error: string): FaceCaptureFailure {
  switch (f?.kind) {
    case 'presence': case 'capture': case 'quality': case 'multi': case 'static': case 'identity': return { kind: f.kind };
    case 'setup': return { kind: 'setup', reason: (f.reason ?? 'timeout') as 'flat' | 'multi-face' | 'timeout' };
    case 'challenge': return { kind: 'challenge', action: f.action ?? '' };
    case 'spot': return { kind: 'spot', reason: f.reason };
    default: return { kind: 'judge', error };
  }
}

/**
 * D14 enrollment: the camera session is judged by the picked relay, not here —
 * frames go up, cues come back and are drawn as-is — then the picked second
 * relay re-judges the frames it draws. The custody canonical is computed on
 * this device from the judge's own sample frames (faceMapFromFrames), so the
 * face that unlocks the key blob is the face that was judged.
 */
export async function judgedCapture(video: HTMLVideoElement, t: JudgeTickets, username: string): Promise<JudgedCapture> {
  // ⚠ DEV ONLY — REMOVE BEFORE PRODUCTION: synthetic face, no camera judged (CLAUDE.md table).
  if (TEST_FACE_BUILD) {
    const seed = testFaceSeed();
    if (seed) {
      const faceMap = await enrollFace(video, () => {});
      if (!faceMap || faceMap === 'low-quality') return { failure: { kind: 'capture' } };
      const r = await devSyntheticJudgement(t, username, faceMap.canonical);
      if (!r.ok) return { failure: { kind: 'judge', error: r.error }, refusal: r.refusal };
      return { faceMap, attestations: [r.attestation], nullifier: r.nullifier };
    }
  }
  let stepTotal = 0;
  const judged = await judgeSession(t, username, {
    status: (text) => setCameraStatus(text ? `<span class="spinner"></span> ${escHtml(text)}` : ''),
    cue: (cue) => renderCaptureCue(cue),
    steps: (done, active, total) => {
      if (total !== stepTotal) { stepTotal = total; setCaptureStepCount(total); }
      setCaptureSteps(done, active);
    },
    frame: () => jpegFrame(video),
  });
  if (!judged.ok) {
    addLog(`FaceID: judge refused — ${judged.error}${judged.failure ? ` (${JSON.stringify(judged.failure)})` : ''}`, 'error');
    return { failure: fromJudge(judged.failure, judged.error), refusal: judged.refusal };
  }
  addLog(`FaceID: judged by ${t.pick.judge.slice(0, 10)}… on ${judged.receipt.frames.length} frames`, 'info');

  const faceMap = await faceMapFromFrames(judged.receipt.segments.samples.map(i => judged.frames.get(i)!).filter(Boolean));
  if (faceMap === 'low-quality') return { failure: { kind: 'quality' } };
  if (faceMap === 'multi') return { failure: { kind: 'multi' } };
  if (!faceMap) return { failure: { kind: 'capture' } };

  if (!t.pick.checker) return { faceMap, attestations: [judged.attestation], nullifier: judged.nullifier };
  setCameraStatus('<span class="spinner"></span> Second relay checking…');
  const spot = await spotCheck(t, username, judged.receipt, judged.frames, (text) => setCameraStatus(`<span class="spinner"></span> ${escHtml(text)}`));
  judged.frames.clear();
  if (!spot.ok) {
    addLog(`FaceID: spot-check refused — ${spot.error}${spot.failure ? ` (${JSON.stringify(spot.failure)})` : ''}`, 'error');
    return { failure: fromJudge(spot.failure, spot.error), refusal: spot.refusal };
  }
  setCaptureSteps(stepTotal);
  await new Promise(resolve => setTimeout(resolve, CAPTURE_DONE_DWELL_MS));
  return { faceMap, attestations: [judged.attestation, spot.attestation], nullifier: judged.nullifier };
}

/**
 * Recovery capture with per-relay trajectory proofs: the sequences are DICTATED
 * BY THE RELAYS, and each action's detector numbers + a descriptor are recorded
 * for that relay to verify (recovery-challenge.ts). Every relay's sequence runs
 * in ONE session under ONE presence guard, so there are no separate runs to
 * splice. Setup runs first, as in enrollment, and yields the neutral descriptor.
 */
export async function recoveryProofCapture(
  video: HTMLVideoElement,
  challenges: readonly RelayRecoveryChallenge[],
): Promise<{ proofs: Map<string, TrajectoryProof>; faceMap: FaceMap } | { failure: FaceCaptureFailure }> {
  const presence = newPresenceGuard(undefined, undefined, false);   // armed by the first face
  const totalSteps = challenges.reduce((n, c) => n + c.sequence.length, 0) + 2; // setup + actions + capture
  setCaptureStepCount(totalSteps);

  setCaptureSteps(0, 0);
  const setup = await calibrateNeutral(video, cue => renderCaptureCue(cue), presence);
  if (!setup.ok) {
    addLog(`FaceID: setup failed (${setup.reason}) [${presenceSummary(presence)}]`, 'error');
    return { failure: setup.reason === 'presence' ? { kind: 'presence' } : { kind: 'setup', reason: setup.reason } };
  }
  setCaptureSteps(1, 1);

  // Neutral descriptor: the relaxed-face anchor every relay compares against.
  const neutralShot = await captureFaceDescriptor(video);
  if (neutralShot === 'multi' || !neutralShot) {
    addLog(`FaceID: could not capture the neutral reference [${presenceSummary(presence)}]`, 'error');
    return { failure: neutralShot === 'multi' ? { kind: 'setup', reason: 'multi-face' } : { kind: 'capture' } };
  }

  const proofs = new Map<string, TrajectoryProof>();
  let step = 1;
  for (const ch of challenges) {
    const actions: ActionProof[] = [];
    for (const action of ch.sequence) {
      let peak = 0;
      const done = await detectChallenge(
        video, action as unknown as ChallengeAction, undefined,
        cue => renderCaptureCue(cue), presence, setup.neutral,
        (ratio) => { peak = ratio; },
      );
      if (!done) {
        addLog(`FaceID: ${presence.lost ? 'out of frame or too dark' : `challenge "${action}" not detected`} [${presenceSummary(presence)}]`, 'error');
        return { failure: presence.lost ? { kind: 'presence' } : { kind: 'challenge', action } };
      }
      // `t` is the PASS moment (what the pacing check judges); the descriptor
      // is taken a beat later, at rest — see below.
      const passedAt = Date.now();
      setCaptureSteps(++step, step);
      renderCaptureCue({ label: 'Relax your face', guide: 'hold', left: 0, right: 0 });
      if (!await holdPresence(video, 1000, presence, cue => renderCaptureCue(cue))) {
        addLog(`FaceID: out of frame or too dark between checks [${presenceSummary(presence)}]`, 'error');
        return { failure: { kind: 'presence' } };
      }

      // DESCRIPTOR AT REST, NOT AT THE ACTION PEAK: one person measured 0.501
      // apart mid-action vs mid-turn (> the 0.45 gate), false-rejecting the
      // owner here and at the relay's nid match. The ratio still proves the
      // action and the presence guard ties this frame to the same face
      // (recovery-challenge.ts DESCRIPTOR_MAX_PAIRWISE).
      const shot = await captureFaceDescriptor(video);
      if (shot === 'multi') return { failure: { kind: 'setup', reason: 'multi-face' } };
      if (!shot) return { failure: { kind: 'capture' } };
      actions.push({ action, ratio: peak, t: passedAt, descriptor: shot.data });
    }
    proofs.set(ch.base, { neutralDescriptor: neutralShot.data, actions });
  }

  // Finally the 3-sample enrollment capture: this is the descriptor that
  // unlocks the blob locally (the biometric gate in recoverKeysWithFace).
  const faceMap = await enrollFace(video, (_s, _t, cue) => renderCaptureCue(cue), presence);
  if (faceMap === 'low-quality') {
    addLog(`FaceID: capture quality too poor (samples disagree — add light, hold still) [${presenceSummary(presence)}]`, 'error');
    return { failure: { kind: 'quality' } };
  }
  if (!faceMap) {
    addLog(`FaceID: ${presence.lost ? 'out of frame or too dark during capture' : 'capture failed'} [${presenceSummary(presence)}]`, 'error');
    return { failure: presence.lost ? { kind: 'presence' } : { kind: 'capture' } };
  }
  setCaptureSteps(totalSteps);
  addLog(`FaceID: passed [${presenceSummary(presence)}]`, 'info');
  await new Promise(resolve => setTimeout(resolve, CAPTURE_DONE_DWELL_MS));
  return { proofs, faceMap };
}
