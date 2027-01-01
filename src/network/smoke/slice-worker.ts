import { answerJobs } from './aside';
import { makeSlices } from './slice-maker';

answerJobs(makeSlices, m => ('slices' in m ? m.slices.map(s => s.buffer as ArrayBuffer) : []));
