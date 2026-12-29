// What the shelf root costs (src/engine/content/shelf-root.ts): `npx tsx docs/research/2026-12-29/shelf-cost.mts`. MEASURED on the machine it runs on.
import { piecePath, piecesRoot, Shelf, walkError, type ShelfBlock } from '../../../src/engine/content/shelf-root.js';
import { hashHex, utf8ToBytes } from '../../../src/engine/core/hash.js';
const hex = (s: string) => hashHex(utf8ToBytes(s)), time = async (what: string, f: () => unknown) => { const t = performance.now(), r = await f(); console.log(what.padEnd(58), `${(performance.now() - t).toFixed(0)} ms`); return r; };
const MB8 = 8 * 1024 * 1024, block = new Uint8Array(MB8).map((_, i) => i * 7 + (i >> 9)), pieces = piecesRoot(block);
await time('root over the pieces of one 8 MB block', () => piecesRoot(block));
await time('path of one piece in it', () => piecePath(block, 5000));
for (const [people, blocks] of [[100, 12], [1000, 125]] as const) {
  const owners = Array.from({ length: people }, (_, p) => ({ person: `p${p}`, owner: hex(`o${p}`), commit: hex(`c${p}`), blocks: Array.from({ length: blocks }, (_, b): ShelfBlock => ({ cid: `Qm${hex(`${p} ${b}`)}`, size: MB8, pieces })) }));
  const shelf = await time(`shelf of ${people} people, ${blocks} blocks of 8 MB each`, () => new Shelf(owners)) as Shelf;
  const w = (await time('  the walk without a disk', () => shelf.walk('n', async (_, a, b) => block.subarray(a, b))))! as NonNullable<Awaited<ReturnType<Shelf['walk']>>>;
  const paths = new Map<number, string[]>();
  for (const { place } of w.read) if (!paths.has(place.index)) paths.set(place.index, []);
  const steps = await time('  its proofs, blocks at hand (all 100 paths)', () => shelf.prove(w.read, async (_, i) => piecePath(block, i))) as Awaited<ReturnType<Shelf['prove']>>;
  await time('  the checker follows it', () => { const e = walkError(shelf.root, 'n', w.hash, steps); if (e) throw new Error(e); });
  const sums = (n: number) => n * 40, size = steps.reduce((s, x) => s + x.piece.length + x.path.length * 32 + sums(x.peopleProof.length + x.ownerProof.length + x.blockProof.length + 2) + 32 * 4 + 66, 0);
  console.log('  the proofs, 40 bytes a hash with its sum'.padEnd(58), `${(size / 1024).toFixed(0)} KB (DERIVED)`);
}
