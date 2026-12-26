/**
 * Every progress status the camera header (#cameraStatus) shows, in one place,
 * so tests can read them all: each fits on ONE line at 360 px
 * (e2e/camera-status.spec.ts), and none tells the person how the check works —
 * no frames, templates, judges or relays (camera-status-text.test.ts). The log
 * tab keeps the details. Plain text — callers escape and add the spinner.
 */
export const CAMERA_STATUS = {
  preparing: 'Preparing…',
  startingCamera: 'Starting camera…',
  connecting: 'Connecting…',
  queue: (ahead: number) => `In line: ${ahead} ahead`,
  calculating: 'Calculating…',
  checking: 'Checking…',
} as const;
