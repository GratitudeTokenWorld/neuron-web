/**
 * Challenge-trajectory verification for the recovery-share release gate.
 * PURE, so vitest can pin what the relay (relay/routes-identity.ts) enforces.
 *
 * A still photo yields one geometry, not a server-ordered sequence of
 * expression deltas, so this kills photo + stock client and session replay
 * (3 ordered of 5 ≈ 1-in-60 per attempt, under the release backoff). Ceiling:
 * every number is CLIENT-COMPUTED, so per-victim tooling can fabricate them —
 * cost, not impossibility. ARCHITECTURE.md §10.6.
 */

/**
 * Actions the relay may demand: simple deltas from the neutral frame.
 * `close-eyes` is excluded — its client threshold is per-user dynamic, so there
 * is no fixed server-side floor to judge it against.
 */
export const RECOVERY_ACTIONS = ['smile', 'mouth-open', 'raise-brows', 'look-left', 'look-right'] as const;
export type RecoveryAction = typeof RECOVERY_ACTIONS[number];

/** How many actions one relay demands per release challenge. */
export const RECOVERY_SEQUENCE_LENGTH = 3;

/** One performed action, as reported by the client's own detector. */
export interface ActionProof {
  action: string;
  /**
   * Weakest-signal ratio of measured delta over the client detector's threshold
   * when the action armed (≥ 1 on a pass). Action-agnostic: the relay checks the
   * detector fired rather than re-implementing per-action geometry.
   */
  ratio: number;
  /** Client clock at the pass moment — only DIFFERENCES are judged. */
  t: number;
  /** 128-D recognition descriptor captured right after the action passed. */
  descriptor: number[];
}

export interface TrajectoryProof {
  /** Descriptor of the relaxed face, captured at calibration. */
  neutralDescriptor: number[];
  actions: ActionProof[];
}

/**
 * Floor on the client-reported ratio: below 1.0 because detector hysteresis
 * (HOLD_FRACTION 0.75) can report the arming frame just under the peak; a
 * photo reports ~0.
 */
export const MIN_ACTION_RATIO = 0.9;

/**
 * Pacing floor between action passes. Honest runs sit far above it (client
 * SUSTAIN_MS 320 ms + ~1 s inter-action hold); bunched fabricated timestamps below.
 */
export const MIN_ACTION_GAP_MS = 300;

/** A whole performance faster than this is not a human doing 3 expressions. */
export const MIN_TOTAL_MS = 1_500;
export const MAX_TOTAL_MS = 10 * 60 * 1000;

/**
 * Pairwise same-person band across all descriptors (neutral + actions). Ceiling
 * = MATCH_THRESHOLD (further apart means a person swap); floor rejects only a
 * byte-identical replay, since honest still frames sit ~0.05-0.15 apart.
 *
 * ⚠ Holds only for descriptors captured AT REST: at the action peak one person
 * measured 0.501 apart (2026-08-15; face-api is barely pose-invariant), so the
 * client captures during the relax hold (ui/capture.ts recoveryProofCapture). Never
 * fix a false reject by raising this — the relay's nid match is 0.45 too.
 */
export const DESCRIPTOR_MAX_PAIRWISE = 0.45;
export const DESCRIPTOR_MIN_PAIRWISE = 0.001;

export type TrajectoryVerdict = { ok: true } | { ok: false; reason: string };

function validDescriptor(d: unknown): d is number[] {
  return Array.isArray(d) && d.length === 128 &&
    d.every(v => typeof v === 'number' && Number.isFinite(v) && v > -2 && v < 2);
}

function dist(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < 128; i++) s += (a[i] - b[i]) ** 2;
  return Math.sqrt(s);
}

/**
 * Draw `len` DISTINCT actions in a server-chosen order (with replacement, one
 * stolen smile would cover "smile, smile, smile"). Tests inject `rng`.
 */
export function drawRecoverySequence(
  len = RECOVERY_SEQUENCE_LENGTH,
  rng: () => number = Math.random,
): RecoveryAction[] {
  const pool = [...RECOVERY_ACTIONS];
  const seq: RecoveryAction[] = [];
  for (let i = 0; i < len && pool.length; i++) {
    seq.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]);
  }
  return seq;
}

/**
 * Judge a proof against the sequence this relay drew. Every rejection names its
 * rule so a refused owner can see in the relay log which bar they missed.
 */
export function verifyTrajectory(sequence: readonly string[], proof: TrajectoryProof): TrajectoryVerdict {
  if (!proof || !validDescriptor(proof.neutralDescriptor)) {
    return { ok: false, reason: 'neutral descriptor missing or malformed' };
  }
  if (!Array.isArray(proof.actions) || proof.actions.length !== sequence.length) {
    return { ok: false, reason: `expected ${sequence.length} action proofs, got ${proof.actions?.length ?? 0}` };
  }
  for (let i = 0; i < sequence.length; i++) {
    const p = proof.actions[i];
    if (!p || p.action !== sequence[i]) {
      return { ok: false, reason: `action ${i} is '${p?.action}', challenge demanded '${sequence[i]}'` };
    }
    if (typeof p.ratio !== 'number' || !Number.isFinite(p.ratio) || p.ratio < MIN_ACTION_RATIO) {
      return { ok: false, reason: `action '${p.action}' ratio ${p?.ratio} below ${MIN_ACTION_RATIO}` };
    }
    if (typeof p.t !== 'number' || !Number.isFinite(p.t)) {
      return { ok: false, reason: `action '${p.action}' has no timestamp` };
    }
    if (!validDescriptor(p.descriptor)) {
      return { ok: false, reason: `action '${p.action}' descriptor malformed` };
    }
  }
  // Pacing: strictly increasing, humanly spaced, humanly bounded.
  for (let i = 1; i < proof.actions.length; i++) {
    const gap = proof.actions[i].t - proof.actions[i - 1].t;
    if (gap < MIN_ACTION_GAP_MS) {
      return { ok: false, reason: `actions ${i - 1}→${i} only ${gap}ms apart (min ${MIN_ACTION_GAP_MS})` };
    }
  }
  const total = proof.actions[proof.actions.length - 1].t - proof.actions[0].t;
  if (total < MIN_TOTAL_MS) return { ok: false, reason: `whole sequence in ${total}ms (min ${MIN_TOTAL_MS})` };
  if (total > MAX_TOTAL_MS) return { ok: false, reason: `sequence took ${total}ms (max ${MAX_TOTAL_MS})` };

  // Same-person consistency across every descriptor in the packet.
  const all = [proof.neutralDescriptor, ...proof.actions.map(a => a.descriptor)];
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const d = dist(all[i], all[j]);
      if (d > DESCRIPTOR_MAX_PAIRWISE) {
        return { ok: false, reason: `descriptors ${i}/${j} are ${d.toFixed(3)} apart — not one person` };
      }
      if (d < DESCRIPTOR_MIN_PAIRWISE) {
        return { ok: false, reason: `descriptors ${i}/${j} are byte-identical — replayed frame` };
      }
    }
  }
  return { ok: true };
}
