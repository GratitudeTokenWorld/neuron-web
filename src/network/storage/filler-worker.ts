import { answerJobs } from '../smoke/aside';
import { makeFiller } from './filler-maker';

answerJobs(makeFiller, m => [m.block.buffer as ArrayBuffer, m.groups.buffer as ArrayBuffer]);
