// ──── Capture cues (UI contract) ────
//
// Every user-visible capture string lives in the module that emits it; this one
// holds the shared types and the per-action prompt/guide/label tables. e2e and
// docs grep these strings — do not reword them.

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

/** The wireframe animation for an action. */
export function actionGuide(type: ChallengeAction): CaptureGuide {
  return type === 'blink' ? 'blink' : type === 'smile' ? 'smile' :
    type === 'mouth-open' ? 'mouth' : type === 'raise-brows' ? 'brow' :
    type === 'close-eyes' ? 'eyes' : 'turn';
}

/**
 * Landmarks are in RAW video coordinates (their left = higher x) and the feed
 * is mirrored, so "their left" is the bar's left half and what they see.
 */
export function turnSideOf(type: ChallengeAction): 'left' | 'right' {
  return type === 'look-right' ? 'right' : 'left';
}

/** The opening imperative for an action. */
export function actionPrompt(type: ChallengeAction): string {
  return type === 'blink' ? 'Blink' : type === 'smile' ? 'Smile' :
    type === 'mouth-open' ? 'Open your mouth' :
    type === 'raise-brows' ? 'Raise your eyebrows' :
    type === 'close-eyes' ? 'Close your eyes' :
    `Turn head ${turnSideOf(type)}`;
}

/**
 * UNMEASURED starting value; it only changes a message's wording, never a pass.
 * Every miss logs its luma, so a dim-room trace gives the real number.
 */
export const DARK_LUMA = 45;

/**
 * Message for a frame with no usable face, naming darkness when likely. Does NOT
 * relax the presence budget: covering the lens is dark too, and forgiving it
 * would hand an attacker an unwatched window. `luma` is -1 when unmeasurable.
 */
export function noFaceMessage(luma: number, fallback: string): string {
  return luma >= 0 && luma < DARK_LUMA ? TOO_DARK : fallback;
}

/**
 * Cue labels shared by the judge and the device-local checks. Each fits on ONE
 * line of the camera header at 360 px, uppercased (e2e/camera-status.spec.ts);
 * the longer wordings wrapped on a phone (T1, 2026-12-20).
 */
export const TOO_DARK = 'Add more light';
export const ONE_FACE = 'One face only';
export const TURN_IN_PLACE = "Turn, don't move";
/** The face vanished while well turned: past about 45° the detector no longer finds it. */
export const TURN_BACK = 'Turn back a little';
export const FLAT_IMAGE = 'Use your real face';
export const DIM_OR_UNSTEADY = 'Add light, hold still';
