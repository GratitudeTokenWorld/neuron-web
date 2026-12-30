/**
 * What the app layer asks of the person at this device (app/person.ts), as this app's screens show it: the camera window,
 * the PIN dialog, a status line. And how a step that did not work out is said: what to do, never which part failed (D34).
 */
import { FaceCheckError, type CameraRun, type FaceFailure, type Person, type Step } from '../api/wallet-api';
import { NeuronError } from '../api/neuronchain-api';
import { CAMERA_STATUS } from '../core/camera-status-text';
import { loadModels, startCamera, stopCamera } from '../core/face-verify';
import { openCamera, untilClosed } from './camera-run';
import { challengeAndCapture, faceCaptureErrorHtml, hideCameraModal, judgedCapture, judgedRebindCapture, judgedRecoveryCapture, setCameraStatus, showCameraModal, spin } from './capture';
import { $, escHtml, toast } from './dom';
import { fmtLockRemaining } from './format';
import { promptPin, promptSetPin } from './pin';
import { modelsReady } from './post-judge';
import { appState } from './state';

const STEPS: Record<Step, string> = {
  preparing: CAMERA_STATUS.preparing, connecting: CAMERA_STATUS.connecting, calculating: CAMERA_STATUS.calculating, checking: CAMERA_STATUS.checking,
  pin: 'Face enrolled. Now set your account PIN...', saving: 'Saving…', creating: 'Creating your account…', recovering: 'Recovering…',
};

const danger = (html: string): string => `<span style="color:var(--danger)">${html}</span>`;

export function personAt(statusEl: HTMLElement): Person {
  let open = false;
  return {
    async camera(): Promise<CameraRun> {
      const video = $<HTMLVideoElement>('#faceVideo'), closed = showCameraModal();
      const close = () => { if (open) { open = false; hideCameraModal(); } };
      const run = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => (...a: A): Promise<R> => { setCameraStatus(''); return f(...a); };
      open = true;
      try {
        // Loads AND warms the nets, so nothing compiles after the judged session (post-judge.ts).
        setCameraStatus(spin(CAMERA_STATUS.preparing));
        await untilClosed(closed, modelsReady(loadModels));
        setCameraStatus(spin(CAMERA_STATUS.startingCamera));
        appState.cameraStream = await openCamera(closed, () => startCamera(video), stopCamera);
      } catch (e) { close(); throw e; }
      return {
        unlessClosed: p => untilClosed(closed, p), close,
        judged: run((t, username) => judgedCapture(video, t, username, closed)),
        recovery: run(t => judgedRecoveryCapture(video, t, closed)),
        rebind: run(t => judgedRebindCapture(video, t, closed)),
        local: run(() => challengeAndCapture(video, closed)),
      };
    },
    newPin: promptSetPin,
    pin: check => promptPin('Enter your account PIN', 'Required to recover your keys', async p => {
      const a = await check(p);
      return a === 'ok' ? 'ok' : a === 'wrong' ? 'Wrong PIN' : `Too many wrong PINs. Try again in ${fmtLockRemaining(a.lockedMs)}.`;
    }),
    progress(step) {
      if (open) setCameraStatus(spin(STEPS[step]));
      else statusEl.innerHTML = `<span style="color:var(--accent)">${step === 'pin' ? '' : '<span class="spinner"></span> '}${escHtml(STEPS[step])}</span>`;
    },
  };
}

const headline = (f: FaceFailure, refusal?: string): string =>
  refusal === 'username' ? 'Username already taken' : refusal === 'face-limit' ? 'Face limit reached for this face' : refusal === 'face' ? 'Face does not match this account'
  : f.kind === 'presence' ? 'Out of frame / Too dark!' : f.kind === 'quality' ? 'Not enough light — face not captured cleanly' : 'Face check failed';

/** Says on the status line, and in a toast, why something a person asked for did not happen. */
export function showRefusal(statusEl: HTMLElement, e: unknown, network: string): void {
  if (e instanceof NeuronError && e.code === 'USER_REJECTED') {
    statusEl.innerHTML = `<span style="color:var(--text-muted)">${escHtml(e.message)}</span>`;
    return;
  }
  if (e instanceof FaceCheckError) {
    toast(headline(e.failure, e.refusal), 'error');
    statusEl.innerHTML = e.refusal === 'username' ? danger('That username is already registered to another account. Choose a different one.')
      : e.refusal === 'face-limit' ? danger(`${escHtml(e.message)} You cannot create more accounts with this face on ${escHtml(network)}.`)
      : faceCaptureErrorHtml(e.failure);
    if (e.retryAfterMs) statusEl.innerHTML += danger(` Too many attempts. Try again in ${fmtLockRemaining(e.retryAfterMs)}.`);
    return;
  }
  const text = e instanceof Error ? e.message : String(e);
  toast(text, 'error');
  statusEl.innerHTML = danger(escHtml(text));
}
