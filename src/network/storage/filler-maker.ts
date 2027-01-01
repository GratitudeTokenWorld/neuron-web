/**
 * Makes filler blocks (engine/content/filler.ts) at half a processor's time: a device has other things to do. In a browser a worker does it, or the page would stand still for 12 ms
 * at a time for half an hour, and for an hour behind another tab.
 */
import { fillerBlock } from '../../engine/content/filler';
import { pieceGroups } from '../../engine/content/shelf-root';
import { Aside } from '../smoke/aside';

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

const aside = new Aside<FillerJob, MadeFiller>(() => new Worker(new URL('./filler-worker.ts', import.meta.url), { type: 'module' }), makeFiller);
/** Undefined: stopped meanwhile. */
export const makeFillerAside = (job: FillerJob): Promise<MadeFiller | undefined> => aside.run(job);
/** Its eight megabytes are not wanted any more. */
export const stopFillerWorker = (): void => aside.stop();
