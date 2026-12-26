/**
 * Packed store against one file per block (D33's falsifier: under 1.5× on 16 KB–1 MB blocks, keep one file per block).
 * Linux, on the disk being judged. Node cannot run the `.js` imports itself, so bundle first:
 *   npx esbuild src/storage/pack-bench.mts --bundle --platform=node --format=esm --outfile=pack-bench.mjs
 *   node --expose-gc pack-bench.mjs run <dir> <block KB> <blocks> [repeats]
 *   (or `replace`, or `open`, in place of `run`; keep a run to about a minute)
 *
 * Compare like with like: `pack` with `files` (neither waits for the disk), `pack+flush` with `files+flush` (both do).
 * Cold reads: file data is pushed out of the page cache with posix_fadvise (python3, no root needed). Inodes and
 * directories stay cached, which favours one file per block, and so does the checksum only the packed store verifies.
 * A cold read is reported only if the disk really delivered the bytes. Under WSL that is the virtual disk: Windows may
 * still have cached it, so the figure that decides D33 has to come from a real Linux machine.
 */
import { promises as fs, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { FileSystemBackend } from './fs-backend.js';
import { PackBackend } from './pack-backend.js';
import type { BlockBackend } from '../engine/content/backend.js';

/** What one file per block costs when `put` waits for the disk as the durable packed store does. Bench only. */
class FlushedFiles extends FileSystemBackend {
  constructor(private readonly dir: string) { super(dir); }
  override async put(cid: string, bytes: Uint8Array): Promise<number> {
    if (await this.has(cid)) return 0;
    const path = join(this.dir, cid.slice(0, 2), cid);
    if (await fs.mkdir(dirname(path), { recursive: true })) await flush(this.dir);
    const h = await fs.open(`${path}.tmp`, 'w');
    try { await h.writeFile(bytes); await h.datasync(); } finally { await h.close(); }
    await fs.rename(`${path}.tmp`, path);
    await flush(dirname(path));
    return bytes.length;
  }
  override async delete(cid: string): Promise<number> {
    const n = await super.delete(cid);
    if (n) await flush(join(this.dir, cid.slice(0, 2)));
    return n;
  }
}
async function flush(dir: string): Promise<void> { const h = await fs.open(dir, 'r'); try { await h.sync(); } finally { await h.close(); } }

const STORES: Record<string, (dir: string, packBytes?: number) => Promise<BlockBackend & { close?(): Promise<void> }>> = {
  'files': async d => new FileSystemBackend(d),
  'files+flush': async d => new FlushedFiles(d),
  'pack': (d, packBytes) => PackBackend.open(d, { durable: false, ...(packBytes ? { packBytes } : {}) }),
  'pack+flush': (d, packBytes) => PackBackend.open(d, { durable: true, ...(packBytes ? { packBytes } : {}) }),
};

const [mode, base, kb, count, reps = '3'] = process.argv.slice(2);
if (!['run', 'replace', 'open'].includes(mode ?? '') || !base || !kb || !count) throw new Error('usage: run|replace|open <dir> <block KB> <blocks> [repeats]');
const SIZE = Number(kb) * 1024, N = Number(count), REPS = Number(reps);
const results = new Map<string, Map<string, number[]>>();   // step → store → one number per repeat
const note = (step: string, store: string, v: number) => {
  const s = results.get(step) ?? results.set(step, new Map()).get(step)!;
  (s.get(store) ?? s.set(store, []).get(store)!).push(v);
};

/** Runs f over the items, `width` at a time. Returns milliseconds. */
async function timed<T>(items: T[], width: number, f: (x: T) => Promise<unknown>): Promise<number> {
  let i = 0;
  const t = performance.now();
  await Promise.all(Array.from({ length: width }, async () => { while (i < items.length) await f(items[i++]!); }));
  return performance.now() - t;
}
function shuffled<T>(a: T[]): T[] {
  const b = [...a];
  for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j]!, b[i]!]; }
  return b;
}
function evict(dir: string): void {
  const py = 'import os,sys\nfor d,_,fs in os.walk(sys.argv[1]):\n for f in fs:\n  h=os.open(os.path.join(d,f),os.O_RDONLY); os.posix_fadvise(h,0,0,os.POSIX_FADV_DONTNEED); os.close(h)';
  for (const [c, a] of [['sync', ['-f', dir]], ['python3', ['-c', py, dir]]] as const) if (spawnSync(c, a).status !== 0) throw new Error(`${c} failed`);
}
const diskRead = () => Number(/^read_bytes: (\d+)/m.exec(readFileSync('/proc/self/io', 'utf8'))![1]);
const mbs = (blocks: number, ms: number) => blocks * SIZE / 1e6 / (ms / 1000);
const settled = async (b: unknown) => { while ((b as { compacting?: unknown }).compacting) await new Promise(r => setTimeout(r, 1)); };
const got = (x: Uint8Array | undefined) => { if (x?.length !== SIZE) throw new Error('a read missed'); };

/** Leftover writes of the previous store must not be charged to the next one. */
const quiet = () => { if (spawnSync('sync', ['-f', base]).status !== 0) throw new Error('sync failed'); };

const pool = randomBytes(SIZE + (1 << 20));
const data = () => { const at = Math.floor(Math.random() * (1 << 20)); return pool.subarray(at, at + SIZE); };

async function run(name: string, dir: string): Promise<void> {
  quiet();
  const b = await STORES[name]!(dir), cids = Array.from({ length: N }, () => randomBytes(32).toString('hex')), few = Math.min(N >> 2, 256);
  note('put, 1 at a time', name, mbs(few, await timed(cids.slice(0, few), 1, c => b.put(c, data()))));
  note('put, 16 at a time', name, mbs(N - few, await timed(cids.slice(few), 16, c => b.put(c, data()))));
  const reads: [string, string[], number][] = [['sequential', cids, 1], ['random', shuffled(cids), 1], ['random', shuffled(cids), 16]];
  for (const [order, list, width] of reads) {
    const label = `get ${order}, ${width} at a time`;
    evict(dir);
    const before = diskRead();
    const ms = await timed(list, width, async c => got(await b.get(c))), read = diskRead() - before;
    if (read < 0.95 * N * SIZE) throw new Error(`${label}: ${name} read ${read} bytes from the disk, not ${N * SIZE}: not a cold read`);
    note(`${label}, cold`, name, mbs(N, ms));
    note(`${label}, cold: disk MB`, name, read / 1e6);
    note(`${label}, warm`, name, mbs(N, await timed(list, width, async c => got(await b.get(c)))));
  }
  note('delete, 1 at a time (blocks/s)', name, few / (await timed(cids.slice(0, few), 1, c => b.delete(c)) / 1000));
  note('delete, 16 at a time (blocks/s)', name, (N - few) / (await timed(cids.slice(few), 16, c => b.delete(c)) / 1000));
  await b.close?.();
}

/** Replace as much as is held, at random: the packed store pays for its deletes here, by rewriting packs. */
async function churn(name: string, dir: string): Promise<void> {
  quiet();
  const b = await STORES[name]!(dir, N * SIZE / 8), cids = Array.from({ length: N }, () => randomBytes(32).toString('hex'));
  await timed(cids, 16, c => b.put(c, data()));
  const t = performance.now();
  await timed(shuffled(cids), 16, async c => { await b.delete(c); await b.put(randomBytes(32).toString('hex'), data()); });
  await settled(b);
  note('replace every block, 16 at a time', name, mbs(N, performance.now() - t));
  if (b instanceof PackBackend) note('replace: disk use ÷ live', name, b.diskBytes() / (N * SIZE));
  await b.close?.();
}

async function openTimes(name: string, dir: string): Promise<void> {
  let b = await STORES[name]!(dir);
  await timed(Array.from({ length: N }, () => randomBytes(32).toString('hex')), 32, c => b.put(c, data()));
  await b.close?.();
  for (let r = 0; r < REPS; r++) for (const cache of ['cold', 'warm']) {
    if (cache === 'cold') evict(dir);
    globalThis.gc?.();
    const heap = process.memoryUsage().heapUsed, t = performance.now();
    b = await STORES[name]!(dir);
    const used = await b.bytesUsed();                      // one file per block learns this by looking at every file
    note(`open, ${cache} (ms)`, name, performance.now() - t);
    if (used !== N * SIZE) throw new Error('blocks are missing');
    globalThis.gc?.();
    note('memory per block (bytes)', name, (process.memoryUsage().heapUsed - heap) / N);
    await b.close?.();
  }
}

const EXT = 0xef53;   // also ext2 and ext3; /mnt/c, tmpfs and overlay are something else
if ((await fs.statfs(base)).type !== EXT) throw new Error(`${base} is not on ext4`);
const top = await fs.mkdtemp(join(base, 'pack-bench-')), names = Object.keys(STORES);
try {
  if (mode === 'open') for (const name of ['files', 'pack']) { const d = join(top, name); await openTimes(name, d); await fs.rm(d, { recursive: true }); }
  // The order changes with each repeat, so no store always runs on the emptier or the busier disk.
  else for (let r = 0; r < REPS; r++) for (let k = 0; k < names.length; k++) {
    const name = names[(k + r) % names.length]!, d = join(top, `${name}-${r}`);
    await (mode === 'run' ? run : churn)(name, d);
    await fs.rm(d, { recursive: true });
  }
} finally { await fs.rm(top, { recursive: true, force: true }); }

const mid = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1]!;
const show = (v: number) => (v >= 100 ? v.toFixed(0) : v.toFixed(1));
console.log(`${kb} KB × ${N}, ${REPS} repeats, node ${process.version}. MB/s unless the row says otherwise: median [lowest–highest]`);
for (const [step, by] of results) {
  console.log(step);
  for (const [name, a] of by) console.log(`   ${name.padEnd(12)} ${show(mid(a)).padStart(7)} [${show(Math.min(...a))}–${show(Math.max(...a))}]`);
  if (step.includes('disk') || step.includes('memory')) continue;
  const ratio = (x: string, y: string) => { const a = by.get(x), c = by.get(y); return a && c ? (step.startsWith('open') ? mid(c) / mid(a) : mid(a) / mid(c)).toFixed(2) + '×' : ''; };
  console.log(`   pack ÷ files ${ratio('pack', 'files')}   pack+flush ÷ files+flush ${ratio('pack+flush', 'files+flush')}   [not like for like: pack+flush ÷ files ${ratio('pack+flush', 'files')}]`);
}
