/**
 * The judge's detector: a FIXED pool of separate worker processes
 * (detect-worker.ts), each with its own models, one frame at a time. Separate
 * processes, not threads: a frame is attacker bytes, and the decoder runs where
 * the relay's keys, shares and face DB cannot be read (Node's permission
 * model: read access to the worker, node_modules and the models only; no
 * writes, child processes, workers or addons; an empty environment). A worker
 * that dies or hangs is replaced and its frame counts as missed.
 *
 * Memory is per worker, not per check: 300–424 MB peak MEASURED on a
 * b2i.2c-2g box (d0-d14 §3.2), so a 2 GB box beside the relay fits one or two.
 */
import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Analysis, Analyzer, Look } from './analyzer.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const WORKER = path.join(HERE, 'detect-worker.ts');
const FACE_NET = path.join(ROOT, 'src', 'core', 'face', 'sface.ts');
const EYE_PATCH = path.join(ROOT, 'src', 'core', 'face', 'eye-patch.ts');
const CONTRAST = path.join(ROOT, 'src', 'core', 'face', 'contrast.ts');
/** The client's own weights, so judge and browser run one model set. */
export const MODEL_DIR = path.join(ROOT, 'public', 'models');
/** A frame that takes this long hung its worker (measured ~130–170 ms a frame, d0-d14 §3.3): kill and replace. */
export const FRAME_TIMEOUT_MS = 10_000;

type Task = { id: number; jpeg: Uint8Array; inputSize: number; withDescriptor: boolean; look: Look; resolve: (a: Analysis) => void };
type Slot = { proc: ChildProcess; task: Task | null; since: number; timer: NodeJS.Timeout | null };

/** Node's permission flags for a worker: read the code and models, nothing else. */
export function workerExecArgv(): string[] {
  return [
    '--permission',
    `--allow-fs-read=${WORKER}`,
    `--allow-fs-read=${FACE_NET}`,
    `--allow-fs-read=${EYE_PATCH}`,
    `--allow-fs-read=${CONTRAST}`,
    `--allow-fs-read=${path.join(ROOT, 'node_modules')}`,
    `--allow-fs-read=${MODEL_DIR}`,
    // The nearest package.json decides ESM vs CJS for the worker file.
    `--allow-fs-read=${path.join(ROOT, 'package.json')}`,
    '--disable-warning=ExperimentalWarning',
  ];
}

export class JudgePool implements Analyzer {
  private readonly slots: Slot[] = [];
  private readonly waiting: Task[] = [];
  private nextId = 1;
  private avgMs: number | null = null;
  private closing = false;

  private constructor(private readonly log: (m: string) => void) {}

  /** Starts `size` workers and waits until each has loaded its models. */
  static async start(size: number, log: (m: string) => void = console.log): Promise<JudgePool> {
    const pool = new JudgePool(log);
    await Promise.all(Array.from({ length: Math.max(1, size) }, () => pool.spawn()));
    return pool;
  }

  get size() { return this.slots.length; }
  get busy() { return this.slots.filter(s => s.task).length; }
  get frameMs() { return this.avgMs === null ? null : Math.round(this.avgMs * 10) / 10; }
  /** Worker process ids — for measuring their memory and CPU from outside (scripts/judge-bench.mts). */
  get pids(): number[] { return this.slots.map(s => s.proc.pid!).filter(Boolean); }

  private spawn(): Promise<void> {
    return new Promise((ready, failed) => {
      // env: {} — no relay setting, path or secret reaches the process that parses attacker bytes.
      const proc = fork(WORKER, [MODEL_DIR], {
        execArgv: workerExecArgv(), env: {}, serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      const slot: Slot = { proc, task: null, since: 0, timer: null };
      let up = false;
      proc.stderr?.on('data', (d: Buffer) => this.log(`[Judge] worker: ${d.toString().trim().slice(0, 200)}`));
      proc.on('message', (m: { ready?: true; id?: number; result?: Analysis }) => {
        if (m.ready) { up = true; this.slots.push(slot); ready(); this.pump(); return; }
        const t = slot.task;
        if (slot.timer) clearTimeout(slot.timer);
        slot.task = null;
        slot.timer = null;
        if (t && t.id === m.id) {
          const ms = performance.now() - slot.since;
          this.avgMs = this.avgMs === null ? ms : this.avgMs * 0.98 + ms * 0.02;
          t.resolve(m.result ?? null);
        }
        this.pump();
      });
      proc.on('exit', (code) => {
        const i = this.slots.indexOf(slot);
        if (i >= 0) this.slots.splice(i, 1);
        if (slot.timer) clearTimeout(slot.timer);
        slot.task?.resolve(null);
        slot.task = null;
        if (!up) { failed(new Error(`a judge worker stopped while loading (exit ${code})`)); return; }
        if (!this.closing) {
          this.log(`[Judge] worker exited (${code}) — replacing it`);
          this.spawn().catch(e => this.log(`[Judge] worker restart failed: ${(e as Error).message}`));
        }
      });
    });
  }

  private pump(): void {
    for (const slot of this.slots) {
      if (slot.task || !this.waiting.length) continue;
      const t = this.waiting.shift()!;
      slot.task = t;
      slot.since = performance.now();
      slot.timer = setTimeout(() => {
        this.log('[Judge] worker hung on a frame — killing it');
        slot.proc.kill('SIGKILL');
      }, FRAME_TIMEOUT_MS);
      slot.proc.send({ id: t.id, jpeg: t.jpeg, inputSize: t.inputSize, withDescriptor: t.withDescriptor, look: t.look });
    }
  }

  analyze(jpeg: Uint8Array, inputSize: number, withDescriptor: boolean, look: Look = 'plain'): Promise<Analysis> {
    if (this.closing) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiting.push({ id: this.nextId++, jpeg, inputSize, withDescriptor, look, resolve });
      this.pump();
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const t of this.waiting.splice(0)) t.resolve(null);
    for (const s of this.slots) s.proc.kill();
  }
}
