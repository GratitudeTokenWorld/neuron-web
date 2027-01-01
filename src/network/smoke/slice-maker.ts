/**
 * Cuts a part of a file into slices (engine/content/slices.ts) beside the page: all seventy for their names, once, and a few again whenever a holder fetches one. The storer keeps none:
 * fifty slices of a film would take five times its room.
 * And puts a part together again from any ten, for who reads it.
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
/** The slices that are the part itself. */
const FIRST = Array.from({ length: SLICES_NEEDED }, (_, i) => i);

/** `numbers` left out: the names of all; from ten slices, the part itself. */
export type SliceJob = { part: Uint8Array; numbers?: readonly number[] } | { have: ReadonlyMap<number, Uint8Array>; size: number; numbers?: readonly number[] };
export type MadeSlices = { named: SlicedPart } | { slices: Uint8Array[] } | { part: Uint8Array };

async function others(have: ReadonlyMap<number, Uint8Array>, numbers: readonly number[], out: readonly Uint8Array[]): Promise<void> {
  const len = out[0]?.length ?? 0;
  if ([...have.values()].some(s => s.length !== len)) throw new RangeError('slices of different lengths');
  for (let at = 0; at < len; at += STEP) {
    if (at > 0) await pause();
    slicesFrom(new Map([...have].map(([n, s]) => [n, s.subarray(at, at + STEP)])), numbers).forEach((s, i) => out[i]!.set(s, at));
  }
}

async function cut(part: Uint8Array, numbers: readonly number[]): Promise<Uint8Array[]> {
  const len = sliceLength(part.byteLength), whole = new Uint8Array(len * SLICES_NEEDED), out = numbers.map(() => new Uint8Array(len));
  whole.set(part);
  await others(new Map(FIRST.map(i => [i, whole.subarray(i * len, (i + 1) * len)])), numbers, out);
  return out;
}

export async function makeSlices(job: SliceJob): Promise<MadeSlices> {
  if ('have' in job) {
    const len = sliceLength(job.size);
    if (job.numbers) {
      const out = job.numbers.map(() => new Uint8Array(len));
      await others(job.have, job.numbers, out);
      return { slices: out };
    }
    const whole = new Uint8Array(len * SLICES_NEEDED);
    await others(job.have, FIRST, FIRST.map(i => whole.subarray(i * len, (i + 1) * len)));
    return { part: whole.slice(0, job.size) };
  }
  const { part, numbers } = job;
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
/** After this without a job the worker goes, and its memory with it. */
const IDLE_MS = 60_000;
let busy = 0, idle: ReturnType<typeof setTimeout> | undefined;
async function run(job: SliceJob): Promise<MadeSlices | undefined> {
  busy++;
  clearTimeout(idle);
  try { return await aside.run(job); } finally {
    if (--busy === 0) { idle = setTimeout(() => aside.stop(), IDLE_MS); (idle as { unref?: () => void }).unref?.(); }
  }
}

/** Its row in the slice list. */
export async function nameSlices(part: Uint8Array): Promise<SlicedPart> {
  const made = await run({ part });
  if (!made || !('named' in made)) throw new Error('stopped');
  return made.named;
}
export async function slicesOfPart(part: Uint8Array, numbers: readonly number[]): Promise<Uint8Array[]> {
  const made = await run({ part, numbers });
  if (!made || !('slices' in made)) throw new Error('stopped');
  return made.slices;
}
export async function slicesOfSlices(have: ReadonlyMap<number, Uint8Array>, size: number, numbers: readonly number[]): Promise<Uint8Array[]> {
  const made = await run({ have, size, numbers });
  if (!made || !('slices' in made)) throw new Error('stopped');
  return made.slices;
}
export async function partOfSlices(have: ReadonlyMap<number, Uint8Array>, size: number): Promise<Uint8Array> {
  const made = await run({ have, size });
  if (!made || !('part' in made)) throw new Error('stopped');
  return made.part;
}
