/**
 * What a holder says it keeps on a day, as one signed root, and the walk of a timed check over it with proofs
 * (docs/research/2026-12-29/check-to-payment.md §2, §4). A drawn checker has neither the files nor their names: every
 * piece it gets is proven to be the one the walk points at.
 *
 * Four trees, one in the other: people → their owner accounts → blocks → pieces of 1 KB. The first three are the sum tree
 * of `publish-commitment.ts`, whose proofs say at which byte a leaf begins. A block's name is the hash of the whole block,
 * which proves no piece of it, so a block's leaf also has the root over its pieces. A holder works that out itself
 * from the bytes before it accepts a line, or a false one would fail its honest checks.
 */

import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, concatBytes, hashHex, hexToBytes, utf8ToBytes, type Hex } from '../core/hash.js';
import { MerkleSumTree, sumRoot, verifySumProof, type FileLeaf, type SumProofStep } from './publish-commitment.js';

export const WALK_STEPS = 100, PIECE = 1024;
/** No block of a file is larger (smoke/manifest.ts: 8 MB); a petabyte of zeros in one block would have proofs that need no disk. */
const MAX_BLOCK = 16 * 1024 ** 2;
/** Three steps of four choose a person first, each equally often, so self-made files do not water the check down (burn-share.mjs). */
const byPerson = (step: number): boolean => step % 4 !== 3;

// ── The pieces of a block ────────────────────────────────────────────────────

const LEAF = new Uint8Array([0]), NODE = new Uint8Array([1]);   // or a node could be shown as a piece of 64 bytes
const piecesIn = (size: number): number => Math.ceil(size / PIECE);

function pieceLevels(block: Uint8Array): Uint8Array[][] {
  let level: Uint8Array[] = [];
  for (let at = 0; at < block.length; at += PIECE) level.push(sha256.create().update(LEAF).update(block.subarray(at, at + PIECE)).digest());
  const levels = [level];
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    // One without a neighbour goes up as it is.
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? sha256(concatBytes(NODE, level[i]!, level[i + 1]!)) : level[i]!);
    levels.push(level = next);
  }
  return levels;
}

export function piecesRoot(block: Uint8Array): Hex {
  if (block.length === 0) throw new RangeError('an empty block has no pieces');
  return bytesToHex(pieceLevels(block).at(-1)![0]!);
}

export function piecePath(block: Uint8Array, index: number): Hex[] {
  const out: Hex[] = [];
  for (const level of pieceLevels(block)) {
    const beside = level[index ^ 1];
    if (beside) out.push(bytesToHex(beside));
    index >>= 1;
  }
  return out;
}

/**
 * What is kept of a block to prove its pieces later: the hash over each 64 KB, 4 KB for a block of 8 MB. With it a path costs one
 * read of 64 KB; without it, of the whole block, and an answer has 100 paths.
 */
export const GROUP = 64 * PIECE;
export function pieceGroups(block: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [];
  for (let at = 0; at < block.length; at += GROUP) out.push(pieceLevels(block.subarray(at, at + GROUP)).at(-1)![0]!);
  return concatBytes(...out);
}
function upward(level: Uint8Array[], index: number, path: Hex[]): Uint8Array {
  while (level.length > 1) {
    const beside = level[index ^ 1], next: Uint8Array[] = [];
    if (beside) path.push(bytesToHex(beside));
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? sha256(concatBytes(NODE, level[i]!, level[i + 1]!)) : level[i]!);
    level = next; index >>= 1;
  }
  return level[0]!;
}
const split = (groups: Uint8Array): Uint8Array[] => Array.from({ length: groups.length / 32 }, (_, i) => groups.subarray(i * 32, i * 32 + 32));
export const rootOfGroups = (groups: Uint8Array): Hex => bytesToHex(upward(split(groups), 0, []));
/** The path of a piece; `around`: the 64 KB of the block it is in. */
export function pathInGroups(groups: Uint8Array, index: number, around: Uint8Array): Hex[] {
  const path = piecePath(around, index % (GROUP / PIECE));
  upward(split(groups), Math.floor(index / (GROUP / PIECE)), path);
  return path;
}

/** The sides follow from the place and the size, never from the proof. */
export function pieceError(root: Hex, size: number, index: number, piece: Uint8Array, path: readonly Hex[]): string | null {
  let n = piecesIn(size), i = index, k = 0;
  if (!Number.isSafeInteger(index) || index < 0 || index >= n) return 'no such piece';
  if (piece.length !== Math.min(PIECE, size - index * PIECE)) return 'a piece of the wrong length';
  let h = sha256(concatBytes(LEAF, piece));
  for (; n > 1; n = Math.ceil(n / 2), i >>= 1) {
    if ((i ^ 1) >= n) continue;
    const beside = path[k++];
    if (typeof beside !== 'string' || !HASH.test(beside)) return 'a path that is too short';
    h = sha256(i & 1 ? concatBytes(NODE, hexToBytes(beside), h) : concatBytes(NODE, h, hexToBytes(beside)));
  }
  return k === path.length && bytesToHex(h) === root ? null : 'a piece that is not in the block';
}

// ── The shelf ────────────────────────────────────────────────────────────────

const HASH = /^[0-9a-f]{64}$/;
/** What goes into a leaf has no separator in it, so a leaf is read in one way only. */
const NAME = /^[A-Za-z0-9]{1,128}$/;
const words = (id: unknown, n: number): string[] | undefined => {
  const w = typeof id === 'string' ? id.split('.') : [];
  return w.length === n && w.every(x => NAME.test(x)) ? w : undefined;
};

/** `name`: what the shelf calls it, when a checker is not to learn the block's own name: a relay tells anybody whose file that is. */
export interface ShelfBlock { cid: string; name?: string; size: number; pieces: Hex }
const called = (b: ShelfBlock): string => b.name ?? b.cid;
const inOrder = (blocks: readonly ShelfBlock[]): ShelfBlock[] => [...blocks].sort((a, b) => (called(a) < called(b) ? -1 : 1));
/** One owner's line: `filesRoot` over the blocks, `commit` the block of the owner's chain it is in. `person`: whatever the shelf calls the human. */
export interface ShelfLine { person: string; owner: Hex; commit: Hex; filesRoot: Hex; bytes: number }
export interface ShelfRoot { hash: Hex; people: number; bytes: number }

const ascending = (xs: readonly string[]): boolean => xs.every((x, i) => i === 0 || xs[i - 1]! < x);
const fileLeaf = (b: ShelfBlock): FileLeaf => ({ cid: `${called(b)}.${b.pieces}`, sizeBytes: b.size });

/** The tree over one holder's blocks of one owner; in name order, each once, so a set of blocks has one root. */
export function filesTree(blocks: readonly ShelfBlock[]): MerkleSumTree {
  const sorted = inOrder(blocks);
  if (sorted.length === 0 || !ascending(sorted.map(called))) throw new RangeError('no block, or one twice');
  if (!sorted.every(b => NAME.test(called(b)) && HASH.test(b.pieces) && Number.isSafeInteger(b.size) && b.size > 0 && b.size <= MAX_BLOCK)) throw new RangeError('a malformed block');
  return new MerkleSumTree(sorted.map(fileLeaf));
}

interface People { ids: string[]; owners: MerkleSumTree[]; byCount: MerkleSumTree; byBytes: MerkleSumTree; root: ShelfRoot }

function peopleTrees(lines: readonly ShelfLine[]): People {
  if (lines.length === 0 || !ascending(lines.map(l => `${l.person}.${l.owner}`))) throw new RangeError('no line, or lines out of order');
  const groups = new Map<string, FileLeaf[]>();
  for (const l of lines) {
    const id = `${l.owner}.${l.commit}.${l.filesRoot}`;
    if (!NAME.test(l.person) || !words(id, 3) || !Number.isSafeInteger(l.bytes) || l.bytes <= 0) throw new RangeError('a malformed line');
    const g = groups.get(l.person);
    if (g) g.push({ cid: id, sizeBytes: l.bytes }); else groups.set(l.person, [{ cid: id, sizeBytes: l.bytes }]);
  }
  const ids = [...groups.keys()], owners = [...groups.values()].map(g => new MerkleSumTree(g));
  const leaves = ids.map((id, i) => ({ cid: `${id}.${owners[i]!.root.hash}.${owners[i]!.root.sum}`, sizeBytes: owners[i]!.root.sum }));
  // The same people twice: once each counting one, to draw a person, once by bytes.
  const byCount = new MerkleSumTree(leaves.map(l => ({ ...l, sizeBytes: 1 }))), byBytes = new MerkleSumTree(leaves);
  return { ids, owners, byCount, byBytes, root: { hash: rootHash(byCount.root, byBytes.root), people: byCount.root.sum, bytes: byBytes.root.sum } };
}
const rootHash = (count: { hash: Hex; sum: number }, bytes: { hash: Hex; sum: number }): Hex =>
  hashHex(utf8ToBytes(`shelf-root-v1|${count.hash}|${count.sum}|${bytes.hash}|${bytes.sum}`));

/** From all the lines, as a referee has them in a report: both ways of drawing are over the same people. Throws on lines that are not in their one form. */
export const shelfRootOf = (lines: readonly ShelfLine[]): ShelfRoot => peopleTrees(lines).root;

// ── The walk ─────────────────────────────────────────────────────────────────

const draw = (h: Uint8Array, at: number, n: number): number => Number(new DataView(h.buffer, h.byteOffset).getBigUint64(at) % BigInt(n));
const firstHash = (nonce: string, root: ShelfRoot): Uint8Array => sha256(utf8ToBytes(`shelf-walk-v1|${nonce}|${root.hash}`));
const nextHash = (h: Uint8Array, piece: Uint8Array): Uint8Array => sha256(concatBytes(h, piece));

export interface Place { person: number; line: number; block: number; index: number; cid: string; start: number; end: number }

/** One step of a walk, provable to somebody who knows only the root. `other`: the root of the people's tree not used here, and its sum. */
export interface WalkStep {
  person: string; peopleProof: SumProofStep[]; other: { hash: Hex; sum: number };
  owner: string; owners: { hash: Hex; sum: number }; ownerProof: SumProofStep[];
  block: string; size: number; blockProof: SumProofStep[]; lineBytes: number;
  piece: Uint8Array; path: Hex[];
}

const endsOf = (sizes: readonly number[]): number[] => { let e = 0; return sizes.map(s => (e += s)); };
/** The entry that holds place `p`. */
function find(ends: readonly number[], p: number): number {
  let lo = 0, hi = ends.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ends[mid]! > p) hi = mid; else lo = mid + 1; }
  return lo;
}
const rest = (ends: readonly number[], i: number, p: number): number => p - (i > 0 ? ends[i - 1]! : 0);

/** The holder's side. The trees over blocks are built again for the proofs, untimed; only sums are kept, for a shelf may hold a million blocks. */
export class Shelf {
  readonly root: ShelfRoot;
  readonly lines: ShelfLine[];
  private readonly blocks: ShelfBlock[][];
  private readonly trees: People;
  private readonly blockEnds: number[][];
  private readonly peopleEnds: number[];
  /** By person: its first line, and where its lines end. */
  private readonly own: Array<{ first: number; ends: number[] }> = [];

  constructor(owners: ReadonlyArray<{ person: string; owner: Hex; commit: Hex; blocks: readonly ShelfBlock[] }>) {
    const sorted = owners.map(o => ({ ...o, key: `${o.person}.${o.owner}` })).sort((a, b) => (a.key < b.key ? -1 : 1));
    this.blocks = sorted.map(o => inOrder(o.blocks));
    this.lines = sorted.map((o, i) => { const { hash, sum } = filesTree(this.blocks[i]!).root; return { person: o.person, owner: o.owner, commit: o.commit, filesRoot: hash, bytes: sum }; });
    this.trees = peopleTrees(this.lines);
    this.root = this.trees.root;
    this.blockEnds = this.blocks.map(b => endsOf(b.map(x => x.size)));
    this.peopleEnds = endsOf(this.trees.owners.map(t => t.root.sum));
    let first = 0;
    for (const t of this.trees.owners) { this.own.push({ first, ends: endsOf(t.leaves.map(l => l.sizeBytes)) }); first += t.leaves.length; }
  }

  place(step: number, h: Uint8Array): Place {
    let person: number, p: number;
    if (byPerson(step)) { person = draw(h, 0, this.root.people); p = draw(h, 8, this.trees.owners[person]!.root.sum); }
    else { p = draw(h, 0, this.root.bytes); person = find(this.peopleEnds, p); p = rest(this.peopleEnds, person, p); }
    const { first, ends } = this.own[person]!, o = find(ends, p), line = first + o;
    p = rest(ends, o, p);
    const block = find(this.blockEnds[line]!, p), index = Math.floor(rest(this.blockEnds[line]!, block, p) / PIECE);
    const { cid, size } = this.blocks[line]![block]!;
    return { person, line, block, index, cid, start: index * PIECE, end: Math.min(size, (index + 1) * PIECE) };
  }

  /** The timed part. Undefined: a piece could not be read, or `late`. */
  async walk(nonce: string, read: (cid: string, start: number, end: number) => Promise<Uint8Array | null>, late: () => boolean = () => false,
  ): Promise<{ hash: Hex; read: Array<{ place: Place; piece: Uint8Array }> } | undefined> {
    const out = [];
    let h = firstHash(nonce, this.root);
    for (let i = 0; i < WALK_STEPS; i++) {
      const place = this.place(i, h), piece = await read(place.cid, place.start, place.end);
      if (!piece || piece.length !== place.end - place.start || late()) return undefined;
      out.push({ place, piece });
      h = nextHash(h, piece);
    }
    return { hash: bytesToHex(h), read: out };
  }

  /** The proofs of a walk; `pathOf`: the path of a piece in its block, which needs the block. */
  async prove(read: ReadonlyArray<{ place: Place; piece: Uint8Array }>, pathOf: (cid: string, index: number) => Promise<Hex[]>): Promise<WalkStep[]> {
    const trees = new Map<number, MerkleSumTree>(), { ids, owners, byCount, byBytes } = this.trees, out: WalkStep[] = [];
    for (const [i, { place: p, piece }] of read.entries()) {
      let files = trees.get(p.line);
      if (!files) trees.set(p.line, files = filesTree(this.blocks[p.line]!));
      const [used, other] = byPerson(i) ? [byCount, byBytes] : [byBytes, byCount], mine = owners[p.person]!, o = p.line - this.own[p.person]!.first;
      out.push({
        person: ids[p.person]!, peopleProof: used.proof(p.person), other: other.root,
        owner: mine.leaves[o]!.cid, owners: mine.root, ownerProof: mine.proof(o), lineBytes: this.lines[p.line]!.bytes,
        block: files.leaves[p.block]!.cid, size: files.leaves[p.block]!.sizeBytes, blockProof: files.proof(p.block),
        piece, path: await pathOf(p.cid, p.index),
      });
    }
    return out;
  }
}

/** What else a step must be, and at which byte of its line its block begins. */
export type StepRule = (s: WalkStep, blockAt: number) => string | null;
/** The checker's side: do these steps lead from its number to `hash`, each piece the one drawn, all under the signed root? Null, or what is wrong. */
export function walkError(root: ShelfRoot, nonce: string, hash: Hex, steps: readonly WalkStep[], rule?: StepRule): string | null {
  if (!Number.isSafeInteger(root.people) || root.people <= 0 || !Number.isSafeInteger(root.bytes) || root.bytes <= 0) return 'an empty shelf';
  if (!Array.isArray(steps) || steps.length !== WALK_STEPS) return 'not the number of steps';
  let h = firstHash(nonce, root);
  for (const [i, s] of steps.entries()) {
    const wrong = stepError(root, i, h, s, rule);
    if (wrong) return `step ${i + 1}: ${wrong}`;
    h = nextHash(h, s.piece);
  }
  return bytesToHex(h) === hash ? null : 'the steps do not lead to the answer';
}

/** A step without what was read: that its block is on the shelf. */
export type BlockProof = Omit<WalkStep, 'piece' | 'path'>;
type Range = { offset: number };
/** Where on the shelf a proof's person, line and block are; `one`: the people were drawn each equally often. */
function placed(root: ShelfRoot, one: boolean, s: BlockProof): string | { total: number; used: Range; weight: number; line: Range; block: Range; pieces: Hex } {
  if (!s?.owners || !s.other) return 'malformed';
  const lines = words(s.owner, 3), file = words(s.block, 2);
  if (!NAME.test(s.person) || !lines || !file || !HASH.test(s.owners.hash) || !HASH.test(s.other.hash)) return 'malformed';
  if (!Number.isSafeInteger(s.owners.sum) || s.owners.sum <= 0) return 'malformed';
  if (s.size > MAX_BLOCK) return 'a block larger than there are';

  const leaf = { cid: `${s.person}.${s.owners.hash}.${s.owners.sum}`, sizeBytes: one ? 1 : s.owners.sum };
  const total = one ? root.people : root.bytes, used = sumRoot(leaf, s.peopleProof);
  if (!used || used.sum !== total || s.other.sum !== (one ? root.bytes : root.people)) return 'a person that is not on the shelf';
  if (rootHash(one ? used : s.other, one ? s.other : used) !== root.hash) return 'a person that is not on the shelf';
  const line = verifySumProof({ root: s.owners.hash, total: s.owners.sum, leaf: { cid: s.owner, sizeBytes: s.lineBytes }, proof: s.ownerProof });
  if (!line) return 'a line that is not on the shelf';
  const block = verifySumProof({ root: lines[2]!, total: s.lineBytes, leaf: { cid: s.block, sizeBytes: s.size }, proof: s.blockProof });
  return block ? { total, used, weight: leaf.sizeBytes, line, block, pieces: file[1]! } : 'a block that is not on the shelf';
}

/** Where in its line the block of this proof begins, and the root over its pieces; null: it is not on this shelf. */
export function blockOnShelf(root: ShelfRoot, s: BlockProof): { at: number; pieces: Hex } | null {
  for (const one of [true, false]) { const p = placed(root, one, s); if (typeof p !== 'string') return { at: p.block.offset, pieces: p.pieces }; }
  return null;
}

function stepError(root: ShelfRoot, i: number, h: Uint8Array, s: WalkStep, rule?: StepRule): string | null {
  const one = byPerson(i), at = placed(root, one, s);
  if (typeof at === 'string') return at;
  if (!Array.isArray(s.path) || !(s.piece instanceof Uint8Array)) return 'malformed';
  const { total, used, weight, line, block, pieces } = at;
  let p = draw(h, 0, total);
  if (p < used.offset || p >= used.offset + weight) return 'not the person drawn';
  p = one ? draw(h, 8, s.owners.sum) : p - used.offset;
  if (p < line.offset || p >= line.offset + s.lineBytes) return 'not the line drawn';
  p -= line.offset;
  if (p < block.offset || p >= block.offset + s.size) return 'not the block drawn';
  return pieceError(pieces, s.size, Math.floor((p - block.offset) / PIECE), s.piece, s.path) ?? rule?.(s, block.offset) ?? null;
}
