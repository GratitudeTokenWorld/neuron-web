/** What the judge and the checker need from a detector, so a test can stand in for the worker pool. */
import type { EyePatch } from '../../src/core/face/eye-patch.js';
import type { Point } from '../../src/core/face/landmarks.js';

/** One decoded frame's faces. `pts` and `descriptor` only when exactly one face was found. */
export interface Detection {
  count: number;
  pts?: Point[];
  descriptor?: number[];
  /** Exactly one face, and its eyes inside the picture: for the log's eye measurement only (eye-patch.ts). */
  eyes?: EyePatch;
  width: number;
  height: number;
  luma: number;
  /** count > 1 only, for the log: the runner-up box (detect-worker.ts secondFace). */
  second?: { score: number; overlap: number; size: number };
}

/** null: not a decodable JPEG, or the worker failed on it — a missed frame. */
export type Analysis = Detection | null;

/** Where a face is looked for: in the picture, or in its contrast copy (core/face/contrast.ts). */
export type Look = 'plain' | 'contrast';

export interface Analyzer {
  /** `look` defaults to 'plain'. */
  analyze(jpeg: Uint8Array, inputSize: number, withDescriptor: boolean, look?: Look): Promise<Analysis>;
  /** Frames it can judge at once (worker processes). */
  readonly size: number;
  /** Measured worker time per frame (moving average), null until measured. */
  readonly frameMs: number | null;
}
