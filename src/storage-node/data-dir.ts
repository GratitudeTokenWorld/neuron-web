import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { FileRecords } from './file-records.js';
import type { KeyValueStore } from '../network/kv.js';
import { FileKv, syncDir } from './journal.js';

/**
 * A server node's data directory, held by one process at a time: two writers of one chain fork it for good
 * (storage-node.md §3, "Dangers specific to a server"). Wired to nothing yet.
 */

export interface DataDirLock { release(): Promise<void> }

/**
 * Listens on a socket named after the directory's device and inode, so another path to it (a link, a bind mount) names
 * the same lock. The kernel frees the name when the process dies, so a crash leaves nothing stuck, and binding is
 * atomic, so two starts cannot both pass. Linux (abstract socket) and Windows (named pipe) only. It does not reach
 * across network namespaces or machines: never share or clone the directory.
 */
export async function lockDataDir(dir: string): Promise<DataDirLock> {
  const st = statSync(dir, { bigint: true });
  const id = createHash('sha256').update(`${st.dev}:${st.ino}`).digest('hex').slice(0, 32);
  const path = process.platform === 'linux' ? `\0neuron-data-${id}` : process.platform === 'win32' ? `\\\\.\\pipe\\neuron-data-${id}` : null;
  if (!path) throw new Error(`no data-directory lock on ${process.platform} yet: not started`);
  const server = createServer(s => s.destroy());
  await new Promise<void>((ok, fail) => {
    server.once('error', (e: NodeJS.ErrnoException) => fail(e.code === 'EADDRINUSE' || e.code === 'EACCES'
      ? new Error(`${dir} is in use by another process: not started`) : e));
    server.listen(path, () => ok());
  });
  // Held until exit; it alone does not keep the process running.
  server.unref();
  return { release: () => new Promise<void>(ok => server.close(() => ok())) };
}

export interface DataDir {
  /** The key-value store; each network's generation is routed into that network's records file. */
  kv: KeyValueStore;
  /** The records of one network, the same object each time; read back by its `open()`. */
  records(network: string): FileRecords;
  close(): Promise<void>;
}

export interface DataDirOptions {
  /** Create the directory and mark it as a data directory; without it, only a marked directory opens. */
  init?: boolean;
  log?: (m: string) => void;
  /** A write failed: memory is ahead of the disk. Default: say so and exit. */
  onBroken?: (e: Error) => void;
}

const MARKER = 'neuron-data';
const GENERATION = /^neuronchain_generation_(.+)$/;

/**
 * Locks the directory, then reads the key-value store; throws, changing nothing, if any step fails. A missing or
 * unmarked directory is refused unless `init`: an unmounted volume must not start as a fresh node.
 */
export async function openDataDir(dir: string, opts: DataDirOptions = {}): Promise<DataDir> {
  const { init = false, log } = opts;
  const onBroken = opts.onBroken ?? ((e: Error) => { console.error(`${e.message}: stopping`); process.exit(1); });
  if (init) mkdirSync(dir, { recursive: true, mode: 0o700 });
  else if (!existsSync(dir)) throw new Error(`${dir} does not exist (a volume not mounted?): not started`);
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  const lock = await lockDataDir(dir);
  let file: FileKv;
  try {
    const marked = existsSync(join(dir, MARKER));
    if (!marked && !init) throw new Error(`${dir} is not a data directory (no ${MARKER} file): not started`);
    file = FileKv.open(dir, { log, onBroken, create: !marked });
    if (!marked) writeMarker(dir);
  } catch (e) { await lock.release(); throw e; }
  // One per network: two over the same files would be two writers.
  const opened = new Map<string, FileRecords>();
  const records = (network: string) => {
    let r = opened.get(network);
    if (!r) {
      // Remembered in the other file, so records lost whole stop the start instead of beginning a second own chain.
      const made = `records_created_${network}`;
      const create = file.get(made) === null;
      r = new FileRecords(dir, network, { log, onBroken, create, onOpen: () => { if (create) file.set(made, '1'); } });
      opened.set(network, r);
    }
    return r;
  };
  const kv: KeyValueStore = {
    get: (key) => { const m = GENERATION.exec(key); return m ? records(m[1]!).getMeta(key) : file.get(key); },
    set: (key, value) => { const m = GENERATION.exec(key); if (m) records(m[1]!).setMeta(key, value); else file.set(key, value); },
  };
  return {
    kv,
    records,
    close: async () => { for (const r of opened.values()) r.close(); file.close(); await lock.release(); },
  };
}

function writeMarker(dir: string): void {
  const fd = openSync(join(dir, MARKER), 'w', 0o600);
  try { writeSync(fd, 'neuron data directory\n'); fsyncSync(fd); } finally { closeSync(fd); }
  syncDir(dir);
}
