import { answerJobs } from './aside';
import { makeSlices } from './slice-maker';

answerJobs(makeSlices, m => ('slices' in m ? m.slices : 'part' in m ? [m.part] : []).map(s => s.buffer as ArrayBuffer));
