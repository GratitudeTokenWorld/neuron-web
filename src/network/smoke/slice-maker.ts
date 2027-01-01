/**
 * Cuts a part of a file into slices (engine/content/slices.ts) beside the page: all seventy for their names, once, and a few again whenever a holder fetches one. The storer keeps none:
 * fifty slices of a film would take five times its room.
 */
import { sliceLength, slicesFrom, SLICES_MAX, SLICES_NEEDED } from '../../engine/content/slices';
import { Aside } from './aside';
import { computeCID } from './cid';
import { pause, piecesRootOf } from './pieces';
import type { SlicedPart } from './slice-list';

/** So many cost no more than one (slices.ts → combine). */
export const SLICES_AT_ONCE = 4;
/** Of each slice without a pause: about 10 ms, for where there is no worker. */
const STEP = 64 * 1024;

/** `numbers` left out: the names of all. */
export interface SliceJob { part: Uint8Array; numbers?: readonly number[] }
export type MadeSlices = { named: SlicedPart } | { slices: Uint8Array[] };

async function cut(part: Uint8Array, numbers: readonly number[]): Promise<Uint8Array[]> {
  const len = sliceLength(part.byteLength), whole = new Uint8Array(len * SLICES_NEEDED), out = numbers.map(() => new Uint8Array(len));
  whole.set(part);
  for (let at = 0; at < len; at += STEP) {
    if (at > 0) await pause();
    const own = new Map(Array.from({ length: SLICES_NEEDED }, (_, i) => [i, whole.subarray(i * len + at, Math.min((i + 1) * len, i * len + at + STEP))]));
    slicesFrom(own, numbers).forEach((s, i) => out[i]!.set(s, at));
  }
  return out;
}

export async function makeSlices({ part, numbers }: SliceJob): Promise<MadeSlices> {
  if (part.byteLength === 0) throw new RangeError('an empty part');
  if (numbers) return { slices: await cut(part, numbers) };
  const slices: Array<{ cid: string; pieces: string }> = [];
  for (let n = 0; n < SLICES_MAX; n += SLICES_AT_ONCE) {
    const some = Array.from({ length: Math.min(SLICES_AT_ONCE, SLICES_MAX - n) }, (_, i) => n + i);
    for (const s of await cut(part, some)) slices.push({ cid: await computeCID(s), pieces: await piecesRootOf(s) });
  }
  return { named: { size: part.byteLength, slices } };
}

const aside = new Aside<SliceJob, MadeSlices>(() => new Worker(new URL('./slice-worker.ts', import.meta.url), { type: 'module' }), makeSlices);

/** Its row in the slice list. */
export async function nameSlices(part: Uint8Array): Promise<SlicedPart> {
  const made = await aside.run({ part });
  if (!made || !('named' in made)) throw new Error('stopped');
  return made.named;
}
/** Its memory is not wanted any more. */
export const stopSliceWorker = (): void => aside.stop();
export async function slicesOfPart(part: Uint8Array, numbers: readonly number[]): Promise<Uint8Array[]> {
  const made = await aside.run({ part, numbers });
  if (!made || !('slices' in made)) throw new Error('stopped');
  return made.slices;
}
