import { describe, expect, it } from 'vitest';
import { hashHex, hexToBytes, utf8ToBytes } from '../core/hash.js';
import { MerkleSumTree, sumRoot } from './publish-commitment.js';
import { filesTree, GROUP, pathInGroups, PIECE, pieceGroups, rootOfGroups, pieceError, piecePath, piecesRoot, Shelf, shelfRootOf, WALK_STEPS, walkError, type ShelfBlock, type WalkStep } from './shelf-root.js';

const hex = (s: string) => hashHex(utf8ToBytes(s));
/** Bytes that are different at every place, from a name. */
function bytes(name: string, n: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = parseInt(hex(name).slice(0, 8), 16) | 1;
  for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; out[i] = x; }
  return out;
}
interface Held { disk: Map<string, Uint8Array>; shelf: Shelf }
function held(people: Record<string, Record<string, number[]>>): Held {
  const disk = new Map<string, Uint8Array>();
  const owners = Object.entries(people).flatMap(([person, accounts]) => Object.entries(accounts).map(([owner, sizes]) => ({
    person, owner, commit: hex(`${owner} commit`),
    blocks: sizes.map((n, i): ShelfBlock => { const cid = `${owner}b${i}`, b = bytes(cid, n); disk.set(cid, b); return { cid, size: n, pieces: piecesRoot(b) }; }),
  })));
  return { disk, shelf: new Shelf(owners) };
}
const reader = (disk: Map<string, Uint8Array>) => async (cid: string, a: number, b: number) => disk.get(cid)?.subarray(a, b) ?? null;
async function answer({ disk, shelf }: Held, nonce = 'n1'): Promise<{ hash: string; steps: WalkStep[] }> {
  const w = (await shelf.walk(nonce, reader(disk)))!;
  return { hash: w.hash, steps: await shelf.prove(w.read, async (cid, i) => piecePath(disk.get(cid)!, i)) };
}
const some = () => held({ ann: { a1: [5000, 1024, 1], a2: [300_000] }, bob: { b1: [70_000, 2048] }, cyd: { c1: [100] } });

describe('the pieces of a block', () => {
  it('each piece is proven at its own place and nowhere else, for every size of block', () => {
    for (const n of [1, 1023, 1024, 1025, 3 * PIECE, 5 * PIECE + 7, 8 * PIECE]) {
      const b = bytes(`x${n}`, n), root = piecesRoot(b), count = Math.ceil(n / PIECE);
      for (let i = 0; i < count; i++) {
        const piece = b.subarray(i * PIECE, (i + 1) * PIECE), path = piecePath(b, i);
        expect(pieceError(root, n, i, piece, path)).toBeNull();
        for (let j = 0; j < count; j++) if (j !== i) expect(pieceError(root, n, j, piece, path)).not.toBeNull();
        const other = piece.slice(); other[0]! ^= 1;
        expect(pieceError(root, n, i, other, path)).not.toBeNull();
        expect(pieceError(root, n, i, piece, [...path, hex('more')])).not.toBeNull();
        if (path.length) expect(pieceError(root, n, i, piece, path.slice(1))).not.toBeNull();
      }
      expect(pieceError(root, n, count, new Uint8Array(0), [])).not.toBeNull();
      expect(pieceError(root, n, -1, b.subarray(0, PIECE), [])).not.toBeNull();
      expect(pieceError(root, n, 0.5, b.subarray(0, PIECE), [])).not.toBeNull();
    }
    expect(() => piecesRoot(new Uint8Array(0))).toThrow();
  });

  it('the hashes over each 64 KB are enough for the root and every path', () => {
    for (const n of [1, GROUP - 1, GROUP, GROUP + 1, 3 * GROUP + 5 * PIECE + 3, 5 * GROUP]) {
      const b = bytes(`g${n}`, n), groups = pieceGroups(b);
      expect(groups).toHaveLength(32 * Math.ceil(n / GROUP));
      expect(rootOfGroups(groups)).toBe(piecesRoot(b));
      for (let i = 0; i < Math.ceil(n / PIECE); i += 7) {
        const g = Math.floor(i * PIECE / GROUP) * GROUP;
        expect(pathInGroups(groups, i, b.subarray(g, g + GROUP))).toEqual(piecePath(b, i));
      }
    }
  });

  it('two hashes laid side by side are no piece', () => {
    const b = bytes('y', 2 * PIECE), root = piecesRoot(b), [right] = piecePath(b, 0), [left] = piecePath(b, 1);
    expect(pieceError(root, 64, 0, hexToBytes(left! + right!), [])).not.toBeNull();
  });
});

describe('the root of a shelf', () => {
  it('is one for one set of lines, whatever the order they were found in', () => {
    const { shelf } = some();
    expect(shelfRootOf(shelf.lines)).toEqual(shelf.root);
    expect(shelf.root).toMatchObject({ people: 3, bytes: 5000 + 1024 + 1 + 300_000 + 70_000 + 2048 + 100 });
    expect(() => shelfRootOf([...shelf.lines].reverse())).toThrow();
    expect(() => shelfRootOf([shelf.lines[0]!, shelf.lines[0]!])).toThrow();
    expect(() => shelfRootOf([])).toThrow();
    for (const bad of [{ bytes: 0 }, { bytes: -1 }, { bytes: 1.5 }, { owner: 'a.b' }, { person: 'a|b' }, { person: '' }]) expect(() => shelfRootOf([{ ...shelf.lines[0]!, ...bad }])).toThrow();
    for (const other of [{ bytes: 7 }, { commit: hex('z') }, { filesRoot: hex('z') }, { person: 'aaa' }]) expect(shelfRootOf([{ ...shelf.lines[0]!, ...other }, ...shelf.lines.slice(1)]).hash).not.toBe(shelf.root.hash);
    const b: ShelfBlock = { cid: 'q', size: 5, pieces: hex('q') };
    for (const bad of [[], [b, b], [{ ...b, size: 0 }], [{ ...b, cid: 'a.b' }], [{ ...b, pieces: 'x' }]]) expect(() => filesTree(bad)).toThrow();
  });
});

describe('the walk', () => {
  it('is proven to a checker that knows only the root and its own number', async () => {
    const h = some(), { hash, steps } = await answer(h);
    expect(walkError(h.shelf.root, 'n1', hash, steps)).toBeNull();
    expect(walkError(h.shelf.root, 'n2', hash, steps)).toMatch(/drawn|not in the block/);
    expect(walkError(h.shelf.root, 'n1', hex('x'), steps)).toBe('the steps do not lead to the answer');
    expect(walkError(h.shelf.root, 'n1', hash, steps.slice(1))).toBe('not the number of steps');
    expect(walkError({ ...h.shelf.root, bytes: h.shelf.root.bytes + 1 }, 'n1', hash, steps)).not.toBeNull();
    expect(walkError({ ...h.shelf.root, people: 2 }, 'n1', hash, steps)).not.toBeNull();
  });

  it('works for one block of one owner, and stops where a piece is missing or it is late', async () => {
    const one = held({ p: { o: [1] } }), { hash, steps } = await answer(one);
    expect(walkError(one.shelf.root, 'n1', hash, steps)).toBeNull();
    expect(await one.shelf.walk('n1', async () => null)).toBeUndefined();
    expect(await one.shelf.walk('n1', async () => new Uint8Array(2))).toBeUndefined();
    expect(await one.shelf.walk('n1', reader(one.disk), () => true)).toBeUndefined();
  });

  it('no block is larger than a file\'s blocks are: a petabyte of zeros has proofs that need no disk', async () => {
    const pieces = hex('zeros'), of = (size: number) => () => filesTree([{ cid: 'z', size, pieces }]);
    expect(of(16 * 1024 ** 2)).not.toThrow();
    expect(of(16 * 1024 ** 2 + 1)).toThrow(/malformed/);
    const h = some(), { hash, steps } = await answer(h);
    expect(walkError(h.shelf.root, 'n1', hash, steps.map((s, i) => (i === 0 ? { ...s, size: 2 ** 50 } : s)))).toBe('step 1: a block larger than there are');
  });

  it('no part of a step can be another\'s: each field changed is found', async () => {
    const h = some(), { hash, steps } = await answer(h);
    const changes: Array<(s: WalkStep) => Partial<WalkStep>> = [
      () => ({ person: 'zed' }), () => ({ peopleProof: [] }), s => ({ other: { ...s.other, sum: s.other.sum + 1 } }), s => ({ other: { ...s.other, hash: hex('o') } }),
      s => ({ owner: s.owner.replace(/^../, 'zz') }), s => ({ owners: { ...s.owners, sum: s.owners.sum + 1 } }), () => ({ ownerProof: [{ hash: hex('p'), sum: 0, side: 'R' as const }] }),
      s => ({ block: `${s.block.split('.')[0]}x.${s.block.split('.')[1]}` }), s => ({ size: s.size + 1 }), s => ({ lineBytes: s.lineBytes - 1 }), s => ({ blockProof: [...s.blockProof, { hash: hex('p'), sum: 0, side: 'L' as const }] }),
      s => { const piece = s.piece.slice(); piece[0]! ^= 1; return { piece }; }, s => ({ path: [...s.path, hex('p')] }),
      () => ({ piece: 'text' as never }), () => ({ blockProof: [null] as never }), () => ({ peopleProof: 5 as never }), () => ({ path: [7] as never }), () => ({ owners: undefined as never }), () => ({ other: null as never }),
    ];
    for (const at of [0, 3, 50]) for (const c of changes) {
      const bad = steps.map((s, i) => (i === at ? { ...s, ...c(s) } : s));
      expect(walkError(h.shelf.root, 'n1', hash, bad), `${at}: ${c}`).toMatch(new RegExp(`^step ${at + 1}:`));
    }
  });

  it('a holder that lacks something cannot show another piece in its place', async () => {
    const h = some();
    // It walks as if the piece it lacks were zeros, or answers with a neighbour's: its own hash fits, the proofs do not.
    const lost = new Map(h.disk).set('a2b0', new Uint8Array(300_000)), w = (await h.shelf.walk('n1', reader(lost)))!;
    const steps = await h.shelf.prove(w.read, async (cid, i) => piecePath(h.disk.get(cid)!, i));
    expect(walkError(h.shelf.root, 'n1', w.hash, steps)).toMatch(/not in the block/);
  });

  it('three steps of four take each person equally often, the rest go by size', async () => {
    const h = held({ big: { x: [900_000] }, small: { y: [2_000] } });
    let small = 0, smallBySize = 0;
    for (let n = 0; n < 40; n++) for (const [i, r] of (await h.shelf.walk(`n${n}`, reader(h.disk)))!.read.entries()) if (r.place.cid === 'yb0') { if (i % 4 === 3) smallBySize++; else small++; }
    expect(small / (40 * 75)).toBeGreaterThan(0.45);
    expect(small / (40 * 75)).toBeLessThan(0.55);
    expect(smallBySize).toBeLessThan(15);      // 0.2 % of 1,000
  });

  it('holds with many people, each with several blocks', async () => {
    const h = held(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`p${i}`, { [`o${i}`]: [3000, 90_000, 500, 40_000] }]))), { hash, steps } = await answer(h);
    expect(steps).toHaveLength(WALK_STEPS);
    expect(walkError(h.shelf.root, 'n1', hash, steps)).toBeNull();
  });
});

describe('the sum tree under it', () => {
  it('reads no root in two ways: a sibling with a separator in it is refused', () => {
    const a = { cid: 'a', sizeBytes: 1 }, t = new MerkleSumTree([a, { cid: 'b', sizeBytes: 2 }]), [s] = t.proof(0);
    expect(sumRoot(a, [s!])).toMatchObject({ ...t.root, offset: 0 });
    expect(sumRoot(a, [{ ...s!, hash: `${s!.hash}|2|${s!.hash}` }])).toBeNull();
    expect(sumRoot(a, [{ ...s!, sum: -1 }])).toBeNull();
    expect(sumRoot(a, Array(64).fill(s!))).not.toBeNull();
    expect(sumRoot(a, Array(65).fill(s!))).toBeNull();
  });
});
