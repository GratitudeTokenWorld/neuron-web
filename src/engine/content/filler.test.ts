import { beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPair } from '../core/keys.js';
import { FILLER_BYTES, FILLER_MOST, fillerBlock, fillerBlocks, fillerLie, isFillerLie, fillerName, fillerShelf, fillerWalkError } from './filler.js';
import { piecePath, piecesRoot, Shelf, type WalkStep } from './shelf-root.js';

const rest = async (): Promise<void> => {}, NET = 'testnet', me = generateKeyPair().pub, other = generateKeyPair().pub;
/** Two passes, for the tests' time; what a block is does not change with it. */
const P = 2, N = 4;
let blocks: Uint8Array[], roots: string[];
beforeAll(async () => { blocks = []; for (let i = 0; i < N; i++) blocks.push(await fillerBlock(NET, me, i, rest, P)); roots = blocks.map(piecesRoot); });

const indexOf = (cid: string): number => Number(cid.slice(6));
async function walked(shelf: Shelf, block: (cid: string) => Uint8Array, nonce = 'n'): Promise<{ hash: string; steps: WalkStep[] }> {
  const w = (await shelf.walk(nonce, async (cid, a, b) => block(cid).subarray(a, b)))!;
  return { hash: w.hash, steps: await shelf.prove(w.read, async (cid, i) => piecePath(block(cid), i)) };
}

describe('a block of filler', () => {
  it('is the same each time, and another for each holder, number and network', async () => {
    expect(roots[1]).toBe(piecesRoot(await fillerBlock(NET, me, 1, rest, P)));
    const others = await Promise.all([fillerBlock(NET, other, 1, rest, P), fillerBlock('mainnet', me, 1, rest, P)]);
    expect(new Set([...roots, ...others.map(piecesRoot)]).size).toBe(N + 2);
  });
  it('has no cell twice, and none that is empty', async () => {
    // Three passes: where the chain reads the cell it has just written, its state falls out, and after two passes alone one block in ten still shows it. MEASURED: none in 120 after three, nor in 20 after all 48.
    const seen = new Set<string>(), b = await fillerBlock(NET, me, 0, rest, 3);
    for (let at = 0; at < b.length; at += 64) seen.add(String.fromCharCode(...b.subarray(at, at + 64)));
    expect(seen.size).toBe(FILLER_BYTES / 64);
  });
  it('stays what it was: another program must make the same', async () => {
    expect(piecesRoot(await fillerBlock('testnet', '02' + 'ab'.repeat(32), 7, rest, P))).toBe('9d808dc14e6c28f28087754295b6d85cc10292a3584193c2fadb74e1cf3b21d4');
  });
});

describe('a shelf of filler', () => {
  it('is walked and shown', async () => {
    const shelf = fillerShelf(me, roots), { hash, steps } = await walked(shelf, cid => blocks[indexOf(cid)]!);
    expect(fillerBlocks(shelf.root)).toBe(N);
    expect(fillerWalkError(me, shelf.root, 'n', hash, steps)).toBeNull();
    expect(await fillerLie(NET, me, shelf.root, steps, () => 0.5, rest, P)).toBeNull();
  }, 60_000);

  it('bytes of the holder\'s own choice fail at once: each piece is under the signed root', async () => {
    const shelf = fillerShelf(me, roots), made = new Uint8Array(FILLER_BYTES).fill(7);
    const { hash, steps } = await walked(shelf, cid => (indexOf(cid) === 2 ? made : blocks[indexOf(cid)]!));
    expect(fillerWalkError(me, shelf.root, 'n', hash, steps)).toMatch(/not in the block/);
  }, 60_000);

  it('a block signed for that is not the one it must be is found when it is drawn', async () => {
    const made = new Uint8Array(FILLER_BYTES).fill(7), has = blocks.map((b, i) => (i === 2 ? made : b)), shelf = fillerShelf(me, has.map(piecesRoot));
    const { hash, steps } = await walked(shelf, cid => has[indexOf(cid)]!);
    expect(fillerWalkError(me, shelf.root, 'n', hash, steps)).toBeNull();
    const at = (i: number): number => steps.findIndex(s => s.block.startsWith(fillerName(i))) / steps.length + 0.001;
    const proof = (await fillerLie(NET, me, shelf.root, steps, () => at(2), rest, P))!, sent = JSON.parse(JSON.stringify(proof)) as typeof proof;
    expect(sent.block).toMatch(/^filler000002/);
    expect(await fillerLie(NET, me, shelf.root, steps, () => at(1), rest, P)).toBeNull();
    // Whoever has the signed root sees it too; of an honest shelf, or with a proof bent to look like one, nothing is shown.
    expect(await isFillerLie(NET, me, shelf.root, sent, rest, P)).toBe(true);
    expect(await isFillerLie(NET, me, fillerShelf(me, roots).root, sent, rest, P)).toBe(false);
    expect(await isFillerLie(NET, me, shelf.root, { ...sent, block: `${fillerName(1)}.${piecesRoot(made)}` }, rest, P)).toBe(false);
    for (const bad of [null, {}, { ...sent, owners: null }, { ...sent, blockProof: 5 }]) expect(await isFillerLie(NET, me, shelf.root, bad as never, rest, P)).toBe(false);
  }, 60_000);

  it('the same block on the shelf many times, and another holder\'s filler, are no filler', async () => {
    // Names that sort, each a copy of block 0.
    const copies = new Shelf([{ person: 'filler', owner: me, commit: '0'.repeat(64), blocks: Array.from({ length: N }, (_, i) => ({ cid: fillerName(i * 3), size: FILLER_BYTES, pieces: roots[0]! })) }]);
    const a = await walked(copies, () => blocks[0]!);
    expect(fillerWalkError(me, copies.root, 'n', a.hash, a.steps)).toMatch(/wrong place/);
    expect(await isFillerLie(NET, me, copies.root, a.steps.find(s => s.block.startsWith(fillerName(3)))!, rest, P)).toBe(true);
    const shelf = fillerShelf(other, roots), b = await walked(shelf, cid => blocks[indexOf(cid)]!);
    expect(fillerWalkError(me, shelf.root, 'n', b.hash, b.steps)).toMatch(/not filler/);
  }, 60_000);

  it('says how large it is, and no more than is asked of one person', () => {
    const r = { hash: 'a'.repeat(64), people: 1 };
    expect(fillerBlocks({ ...r, bytes: FILLER_MOST * FILLER_BYTES })).toBe(FILLER_MOST);
    for (const bad of [{ ...r, bytes: (FILLER_MOST + 1) * FILLER_BYTES }, { ...r, bytes: FILLER_BYTES + 1 }, { ...r, people: 2, bytes: 2 * FILLER_BYTES }]) expect(fillerBlocks(bad)).toBeNull();
  });
});
