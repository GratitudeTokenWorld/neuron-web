/** Long work beside the page: in a worker where there are any and it starts, else here, one job after the other. */
export class Aside<Job, Made> {
  /** null: none here. */
  private worker: Worker | null | undefined;
  private line: Promise<unknown> = Promise.resolve();
  private stopped?: () => void;

  /** `start`: written out where it is used, or the build does not find the worker's file. */
  constructor(private readonly start: () => Worker, private readonly here: (job: Job) => Promise<Made>) {}

  /** Undefined: stopped meanwhile. */
  run(job: Job): Promise<Made | undefined> {
    const made = this.line.then(() => this.one(job));
    this.line = made.catch(() => {});
    return made;
  }

  /** Ends the worker, whose memory is not wanted any more, and the job in it. */
  stop(): void {
    this.worker?.terminate();
    this.worker = undefined;
    this.stopped?.();
  }

  private async one(job: Job): Promise<Made | undefined> {
    if (this.worker === undefined) {
      try { this.worker = typeof Worker === 'undefined' ? null : this.start(); } catch { this.worker = null; }
    }
    const w = this.worker;
    if (!w) return this.here(job);
    const made = await new Promise<Made | 'stopped' | undefined>(done => {
      this.stopped = () => done('stopped');
      w.onmessage = (e: MessageEvent<Made>) => done(e.data);
      w.onerror = () => done(undefined);
      w.postMessage(job);
    });
    this.stopped = undefined;
    if (made) return made === 'stopped' ? undefined : made;
    w.terminate();
    this.worker = null;
    return this.here(job);
  }
}

/** The worker's side. A job that fails must be an error of the worker, or the page waits for ever: a rejected promise is none. */
export function answerJobs<Job, Made>(make: (job: Job) => Promise<Made>, move: (made: Made) => Transferable[]): void {
  const here = self as unknown as { onmessage: (e: MessageEvent<Job>) => void; postMessage(m: unknown, move: Transferable[]): void };
  here.onmessage = e => { make(e.data).then(m => here.postMessage(m, move(m)), err => { setTimeout(() => { throw err; }); }); };
}
