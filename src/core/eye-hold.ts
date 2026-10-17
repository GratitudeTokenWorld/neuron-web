/**
 * The "eyes held closed" decision, pure so it can be tested at a frame rate.
 * A closure moves EAR only ~6% per frame, so the check tests a window MEAN
 * (noise shrinks by sqrt(n)). SUSTAINED (time) and MEASURED (samples) are
 * separate requirements: never let a time-boxed window carry a minimum sample
 * count — "4 frames in 500 ms" meant >= 8 fps, and a 3-5 fps phone could never
 * pass while the bar read 100%. ARCHITECTURE.md §10.6.
 */

export interface EarSample {
  /** ms timestamp. */
  t: number;
  /** Eye aspect ratio for the frame. */
  ear: number;
}

/** Frames the mean must cover: a statistical floor for the sqrt(n) averaging, not a duration. */
export const MIN_HOLD_SAMPLES = 4;

export interface ClosureHold {
  /** Frames the mean was taken over. */
  samples: readonly EarSample[];
  /** Mean EAR across them (0 when there are none). */
  mean: number;
  /** How long the whole buffer covers — the sustained-for test. */
  bufferSpan: number;
  /** How long the averaged frames themselves cover, for diagnostics. */
  sampleSpan: number;
  /** Observed capture rate, so a slow device is visible in the trace. */
  fps: number;
  /** Sustained long enough AND measured enough times. */
  held: boolean;
}

/**
 * Decide whether a closure has been held, and over which frames to average.
 * `buffer` is recent EAR history, oldest first (the caller prunes it).
 */
export function closureHold(
  buffer: readonly EarSample[],
  now: number,
  holdMs: number,
  minSamples: number = MIN_HOLD_SAMPLES,
): ClosureHold {
  // SUSTAINED: judged on the full buffer, never the averaged frames — those sit
  // inside the last holdMs, so their span reaching holdMs is unsatisfiable (shipped once).
  const bufferSpan = buffer.length ? now - buffer[0]!.t : 0;

  const inHold = buffer.filter(s => now - s.t <= holdMs);
  // MEASURED: prefer frames inside the hold; on a slow device reach further back.
  // Conservative: an older frame predating the closure raises the mean, so no pass yet.
  const samples = inHold.length >= minSamples ? inHold : buffer.slice(-minSamples);

  const mean = samples.length
    ? samples.reduce((a, s) => a + s.ear, 0) / samples.length
    : 0;
  const sampleSpan = samples.length ? now - samples[0]!.t : 0;
  const fps = bufferSpan > 0 ? (buffer.length - 1) / (bufferSpan / 1000) : 0;

  return {
    samples,
    mean,
    bufferSpan,
    sampleSpan,
    fps,
    held: bufferSpan >= holdMs && samples.length >= minSamples,
  };
}
