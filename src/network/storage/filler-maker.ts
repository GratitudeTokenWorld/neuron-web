/**
 * Makes filler blocks (engine/content/filler.ts) at half a processor's time: a device has other things to do. In a browser a worker does it, or the page would stand still for 12 ms
 * at a time for half an hour, and for an hour behind another tab.
 */
import { fillerBlock } from '../../engine/content/filler';
import { pieceGroups } from '../../engine/content/shelf-root';

export interface FillerJob { network: string; holder: string; index: number }
/** `groups`: the hashes over its 64 KB parts (piece-notes.ts). */
export interface MadeFiller { block: Uint8Array; groups: Uint8Array }

export async function makeFiller({ network, holder, index }: FillerJob): Promise<MadeFiller> {
  let from = performance.now();
  const block = await fillerBlock(network, holder, index, async () => {
    await new Promise(done => { setTimeout(done, performance.now() - from); });
    from = performance.now();
  });
  return { block, groups: pieceGroups(block) };
}

let worker: Worker | null | undefined, stopped: (() => void) | undefined;
/** In a worker where there are any and it starts; else here. Undefined: stopped meanwhile. */
export async function makeFillerAside(job: FillerJob): Promise<MadeFiller | undefined> {
  if (worker === undefined) {
    try { worker = typeof Worker === 'undefined' ? null : new Worker(new URL('./filler-worker.ts', import.meta.url), { type: 'module' }); } catch { worker = null; }
  }
  const w = worker;
  if (!w) return makeFiller(job);
  const made = await new Promise<MadeFiller | 'stopped' | undefined>(done => {
    stopped = () => done('stopped');
    w.onmessage = (e: MessageEvent<MadeFiller>) => done(e.data);
    w.onerror = () => done(undefined);
    w.postMessage(job);
  });
  stopped = undefined;
  if (made) return made === 'stopped' ? undefined : made;
  w.terminate();
  worker = null;
  return makeFiller(job);
}
/** Its eight megabytes are not wanted any more. */
export function stopFillerWorker(): void { worker?.terminate(); worker = undefined; stopped?.(); }
