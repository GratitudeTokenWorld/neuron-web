/**
 * Closing the camera window with the X ends the run at once. It used to hide the window only: the check went on without
 * a camera until the relay gave up ("out of frame"), holding the relay's place, and a camera still starting stayed on.
 */

import { NeuronError } from '../api/neuronchain-api';

/** Thrown by whatever was waiting when the person closed the window: not a failure, nothing to report. */
export class CameraClosed extends NeuronError {
  constructor() { super('USER_REJECTED', 'Cancelled.'); }
}

/** `p`, or CameraClosed the moment the window is closed; a result that arrives later is dropped. */
export function untilClosed<T>(closed: AbortSignal, p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new CameraClosed());
    if (closed.aborted) stop();
    else closed.addEventListener('abort', stop, { once: true });
    p.then(resolve, reject).finally(() => closed.removeEventListener('abort', stop));
  });
}

/** Never abandoned while starting: the caller must be able to turn off a camera that came on after the window closed. */
export async function openCamera<S>(closed: AbortSignal, start: () => Promise<S>, stop: (s: S) => void): Promise<S> {
  if (closed.aborted) throw new CameraClosed();
  const stream = await start();
  if (closed.aborted) { stop(stream); throw new CameraClosed(); }
  return stream;
}
