/**
 * Every progress status the camera header (#cameraStatus) shows, in one
 * place, so a phone-width check can read them all: each must fit on ONE line
 * at 360 px (e2e/camera-status.spec.ts). Plain text — callers escape and add
 * the spinner. Cue labels are the judge's and the face modules' own.
 */
export const CAMERA_STATUS = {
  initializing: 'Initializing…',
  /** Was "…on this device (the first time can take up to a minute)": two lines on a phone (T1, 2026-12-20). */
  preparing: 'Preparing face check…',
  loadingModels: 'Preparing face check…',
  startingCamera: 'Starting camera…',
  contactingAttesters: 'Contacting relays…',
  fetchingKeys: 'Fetching your keys…',
  contactingCustodians: 'Contacting relays…',
  waitingJudge: 'Waiting for the judge…',
  judgeQueue: (ahead: number) => `In line: ${ahead} ahead`,
  template: 'Making face template…',
  contactingChecker: 'Second check…',
  checkerConnected: 'Second check: ready',
  checkerQueue: (ahead: number) => `Second check: ${ahead} ahead`,
  checkerStarting: 'Second check starting…',
  sendingFrames: (n: number) => `Sending ${n} frames…`,
  checkerChecking: (n: number) => `Checking ${n} frames…`,
} as const;
