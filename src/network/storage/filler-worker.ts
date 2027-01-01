import { makeFiller, type FillerJob } from './filler-maker';

const here = self as unknown as { onmessage: (e: MessageEvent<FillerJob>) => void; postMessage(m: unknown, move: Transferable[]): void };
here.onmessage = e => { void makeFiller(e.data).then(m => here.postMessage(m, [m.block.buffer as ArrayBuffer, m.groups.buffer as ArrayBuffer])); };
