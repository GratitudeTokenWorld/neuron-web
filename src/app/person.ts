/**
 * What only the person at the device can do, as this layer asks for it: a face check, a new PIN, the PIN of an account
 * that is being recovered. Who shows it is the caller's business (the screens: ui/person.ts). No DOM.
 */
import type { FaceMap } from '../core/face-verify';
import type { TypedAttestation } from '../engine/core/attestation';
import type { JudgeTickets, WrappedShare } from '../network/judge-client';
import { NeuronError } from './errors';

export type FaceFailure =
  // Out of frame or underexposed past the allowance, tracked across the whole run.
  | { kind: 'presence' }
  | { kind: 'setup'; reason: 'flat' | 'multi-face' | 'timeout' | 'no-face' }
  | { kind: 'challenge'; action: string }
  | { kind: 'capture' }
  | { kind: 'quality' }
  // Judged sessions only (D14): what the relay decided.
  | { kind: 'multi' }
  | { kind: 'static' }
  | { kind: 'identity' }
  | { kind: 'spot'; reason?: string }
  | { kind: 'judge'; error: string }
  // After a judged pass: the step on this device (ui/post-judge.ts).
  | { kind: 'template'; reason: 'timeout' | 'error'; detail?: string };

export type Refused = { failure: FaceFailure; refusal?: string; retryAfterS?: number };
/** What a judged session yields besides the face it judged, which alone may seal or open the keys. */
export type JudgedCapture = { faceMap: FaceMap; attestations: TypedAttestation[]; nullifier: string } | Refused;
export type JudgedRecovery = { faceMap: FaceMap; shares: WrappedShare[] } | Refused;
export type JudgedRebind = { faceMap: FaceMap } | Refused;

/** One opened camera. Every method rejects with USER_REJECTED once the person closes it. */
export interface CameraRun {
  /** `p`, or USER_REJECTED the moment the person closes the camera. */
  unlessClosed<T>(p: Promise<T>): Promise<T>;
  /** Judged by the relays, for a new account under `username`. */
  judged(t: JudgeTickets, username: string): Promise<JudgedCapture>;
  /** Judged by the relays, which then release their shares. */
  recovery(t: JudgeTickets): Promise<JudgedRecovery>;
  /** Judged by the relays, which then add this face to the one they hold for the account. */
  rebind(t: JudgeTickets): Promise<JudgedRebind>;
  /** Checked on this device only: enough where it already holds the account's share. */
  local(): Promise<{ faceMap: FaceMap } | Refused>;
  close(): void;
}

/** Where a long step is; the caller words it. */
export type Step = 'connecting' | 'pin' | 'saving' | 'calculating' | 'creating' | 'checking' | 'recovering' | 'preparing';

export type PinAnswer = 'ok' | 'wrong' | { lockedMs: number };

export interface Person {
  /** Opens the camera, ready to run. */
  camera(): Promise<CameraRun>;
  /** A new four-digit PIN, entered twice; null if the person gives up. */
  newPin(): Promise<string | null>;
  /** Asks until `check` says 'ok'; anything else is shown, and asked again. Null if the person gives up. */
  pin(check: (pin: string) => Promise<PinAnswer>): Promise<string | null>;
  progress(step: Step): void;
}

/** A face check that did not pass: `failure` says how, for whoever words it. */
export class FaceCheckError extends NeuronError {
  constructor(readonly failure: FaceFailure, readonly refusal?: string, retryAfterS?: number) {
    super(refusal === 'username' ? 'NAME_TAKEN' : refusal === 'face-limit' ? 'NOT_PERMITTED' : 'FACE_CHECK_FAILED',
      failure.kind === 'judge' ? failure.error : `The face check did not pass (${failure.kind})`, retryAfterS === undefined ? undefined : retryAfterS * 1000);
  }
}

export const cancelled = (what = 'Cancelled'): NeuronError => new NeuronError('USER_REJECTED', what);
