/**
 * The block handler's own cost per read, no transport: BEFORE = the browser's handler over plain files (as
 * serve-local.mts's BEFORE server), AFTER = ServedBlocks (BlockStore + SpaceKeeper) on FileSystemBackend.
 * Interleaved, alternating which goes first.
 *
 *   npx tsx scripts/storage-node-proof/handler-cost.mts <scratchDir> [reads=200]
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBlockHandler } from '../../src/network/smoke/block-server.ts';
import { OPFS_WRITE_THRESHOLD } from '../../src/network/smoke/manifest.ts';
import { computeCID } from '../../src/network/smoke/cid.ts';
import { FileSystemBackend } from '../../src/storage/fs-backend.ts';
import { ServedBlocks } from '../../src/storage-node/block-store-served.ts';

const [dir = '', n = '200'] = process.argv.slice(2);
if (!dir) throw new Error('usage: handler-cost.mts <scratchDir> [reads]');
const READS = Number(n);
const noise = (size: number) => {
  const out = Buffer.alloc(size);
  for (let at = 0, i = 0; at < size; at += 32, i++) createHash('sha256').update(`${size}:${i}`).digest().copy(out, at);
  return new Uint8Array(out);
};
mkdirSync(join(dir, 'files'), { recursive: true });
const fileOf = (cid: string) => join(dir, 'files', cid);
const cidOf = (p: string) => p.slice('/blocks/'.length);
const large = (cid: string) => existsSync(fileOf(cid)) && readFileSync(fileOf(cid)).length >= OPFS_WRITE_THRESHOLD;
const before = createBlockHandler({
  fs: {
    exists: async (p: string) => existsSync(fileOf(cidOf(p))) && !large(cidOf(p)),
    read: async (p: string) => new Uint8Array(readFileSync(fileOf(cidOf(p)))),
    write: async (p: string, d: Uint8Array) => writeFileSync(fileOf(cidOf(p)), d),
    readdir: async () => readdirSync(join(dir, 'files')),
  },
  opfs: { read: async () => null, write: async () => {} } as never,
  onReadReceipt: () => undefined,
  onBlockPush: () => undefined,
});
const served = await ServedBlocks.open(new FileSystemBackend(join(dir, 'blocks')), { dir: join(dir, 'index'), limitBytes: 64 << 20 });
const after = createBlockHandler({ fs: {} as never, opfs: {} as never, blocks: served, onReadReceipt: () => undefined, onBlockPush: () => undefined });

const at = (v: number[], q: number) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * q))]!;
for (const size of [16 * 1024, 1024 * 1024]) {
  const data = noise(size), cid = await computeCID(data);
  if (!existsSync(fileOf(cid))) writeFileSync(fileOf(cid), data);
  await served.write(cid, data);
  const ms: Record<string, number[]> = { before: [], after: [] };
  const diff: number[] = [];
  for (let i = 0; i < READS + 10; i++) {
    const pair: Record<string, number> = {};
    for (const [name, h] of (i % 2 ? [['before', before], ['after', after]] : [['after', after], ['before', before]]) as [string, typeof before][]) {
      const t = performance.now();
      const res = await h(new Request(`http://me:5891/block/${cid}`, { headers: { Range: `bytes=0-${size - 1}` } }));
      const got = (await res.arrayBuffer()).byteLength;
      pair[name] = performance.now() - t;
      if (got !== size) throw new Error(`${name}: ${got} of ${size}`);
    }
    if (i < 10) continue;   // warm-up
    ms.before!.push(pair.before!); ms.after!.push(pair.after!); diff.push(pair.after! - pair.before!);
  }
  const f = (v: number[]) => `median ${at(v, 0.5).toFixed(3)} ms, p95 ${at(v, 0.95).toFixed(3)} ms`;
  console.log(`${size / 1024} KB (n=${READS}): before ${f(ms.before!)}; after ${f(ms.after!)}; paired after-before median ${at(diff, 0.5).toFixed(3)} ms, middle half ${at(diff, 0.25).toFixed(3)} to ${at(diff, 0.75).toFixed(3)} ms`);
}
await served.close();
