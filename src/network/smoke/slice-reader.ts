/**
 * Reads a part of a file from any ten of the people who keep a slice of it (docs/research/2027-01-01/pieces.md §10). Ten are asked; another one whenever one fails, and one, then two, then three more each time nothing
 * new is complete for a while, so that no slow or silent holder is waited for.
 *
 * Drawn from all of them, not the first ten, whose slices are the part itself and need no calculating: those ten would serve five times as much as the others.
 */
import { SLICES_NEEDED } from '../../engine/content/slices';
import type { SlicedPart } from './slice-list';

/** Nothing complete for this long, and one more is asked. ASSUMED: a fresh dial takes 1.6 to 2 s (MEASURED, T9). */
export const SLICE_STALL_MS = 2_500;
/** Asked at the same time, at most: twice what it takes. */
export const SLICES_ASKED_MAX = 2 * SLICES_NEEDED;

export interface SliceFetch {
  /** The slice with this name from that address, held against the name; rejects when it does not come. */
  (addr: string, cid: string, size: number, signal: AbortSignal): Promise<Uint8Array>;
}

/** Ten slices of a part by their numbers, or a rejection when there are not ten to be had. `sources`: who has which number. `kept`: here already. */
export function gatherSlices(
  part: SlicedPart, sliceBytes: number, sources: ReadonlyMap<number, readonly string[]>, fetch: SliceFetch,
  { kept = new Map<number, Uint8Array>(), failed = () => {}, timeoutMs = 600_000, stallMs = SLICE_STALL_MS, random = Math.random }: {
    kept?: ReadonlyMap<number, Uint8Array>; failed?: (addr: string) => void; timeoutMs?: number; stallMs?: number; random?: () => number;
  } = {},
): Promise<Map<number, Uint8Array>> {
  return new Promise((resolve, reject) => {
    const have = new Map([...kept].slice(0, SLICES_NEEDED)), stop = new AbortController(), running = new Map<number, string>();
    /** One address of each number first, in any order; a number's others after that. */
    const queue = [...sources].filter(([n]) => part.slices[n] && !have.has(n)).flatMap(([n, addrs]) => addrs.map((addr, i) => ({ n, addr, at: i + random() }))).sort((a, b) => a.at - b.at);
    let over = false, quiet = 0, stall: ReturnType<typeof setTimeout> | undefined;
    const end = (settle: () => void) => {
      if (over) return;
      over = true;
      clearTimeout(stall);
      clearTimeout(limit);
      settle();
      stop.abort();
    };
    const limit = setTimeout(() => end(() => reject(new Error(`ten slices did not come within ${timeoutMs} ms`))), timeoutMs);
    const waitOn = () => {
      clearTimeout(stall);
      stall = setTimeout(() => { if (over) return; quiet++; for (let i = 0; i < quiet && ask(); i++); waitOn(); }, stallMs);
    };
    const ask = (): boolean => {
      const i = queue.findIndex(q => !have.has(q.n) && !running.has(q.n));
      if (i < 0) return false;
      if (running.size >= SLICES_ASKED_MAX) {
        // The one that was asked first gives its place; what it still sends is taken. Else twenty silent holders would hold up a read.
        const [n, addr] = running.entries().next().value!;
        running.delete(n);
        failed(addr);
      }
      const { n, addr } = queue.splice(i, 1)[0]!;
      running.set(n, addr);
      fetch(addr, part.slices[n]!.cid, sliceBytes, stop.signal).then((s) => {
        if (running.get(n) === addr) running.delete(n);
        if (over) return;
        have.set(n, s);
        if (have.size >= SLICES_NEEDED) { end(() => resolve(have)); return; }
        waitOn();
        fill();
      }, () => {
        if (running.get(n) === addr) running.delete(n);
        if (over) return;
        failed(addr);
        fill();
      });
      return true;
    };
    const fill = () => {
      while (have.size + running.size < SLICES_NEEDED && ask());
      if (have.size + running.size >= SLICES_NEEDED || running.size > 0) return;
      end(() => reject(new Error(`${have.size} slices of a part, and it takes ${SLICES_NEEDED}`)));
    };
    if (have.size >= SLICES_NEEDED) { end(() => resolve(have)); return; }
    waitOn();
    fill();
  });
}
