/**
 * Empty space, shown like files are (docs/research/2027-01-01/space-check.md). A device fills the room it offers with blocks it works out from its own key, lays them on a
 * shelf of their own each day, and is walked over it (shelf-root.ts). A file takes the place of filler when it comes.
 *
 * A block is a chain: which cell is read next is known only once the one before is done, so many cores do not make one faster, and who keeps saved points instead of the block
 * still has most of the chain to do. Layers of AES, which every browser does fast, fell to exactly that.
 *
 * Every piece is on the shelf under a root, which the holder signed before it got its number. Without that, a holder could send bytes of its choice for what it lacks, and choose them
 * so that the walk goes on over what it has: 2 GB of 12.5 were enough (found by attack, 2027-01-01).
 */
import { sha512 } from '@noble/hashes/sha2';
import { utf8ToBytes, type Hex } from '../core/hash.js';
import { STORAGE_EPOCH_MS } from './provider-ledger.js';
import { blockOnShelf, piecesRoot, Shelf, walkError, type BlockProof, type ShelfBlock, type ShelfRoot, type WalkStep } from './shelf-root.js';

export const FILLER_BYTES = 8 * 1024 ** 2;
/** What one person gives for the free gigabyte, in blocks; nobody needs to show more (gives.ts). */
export const FILLER_MOST = 1_600;
/**
 * Times the whole block is gone over. MEASURED on a laptop: 12 ms each, so a block takes 0.57 s and 12.5 GB a quarter of an hour. The best a program of one's own could do is ASSUMED
 * 0.15 to 0.25 s, for a check of 100 places and 2.5 s. More passes do more against saved points than more rounds (DERIVED).
 */
export const FILLER_PASSES = 48;
/**
 * When it is checked must not be the holder's choice, or one disk would show the space of several people one after the other. So a shelf that comes, or is asked about, with less than three hours of
 * its day left is not checked, and who does not come for the number within 72 minutes of the moment drawn has missed the day. What is left: on alternate days, some three accounts a disk (space-check.md).
 */
export const fillerLatestMs = (): number => STORAGE_EPOCH_MS / 8, fillerWithinMs = (): number => STORAGE_EPOCH_MS / 20;
const WORDS = FILLER_BYTES / 4, CELLS = WORDS / 16, DOUBLE_ROUNDS = 4;

/** One pass over `b`, on from the state `s`, 16 words: ChaCha's turning over, 8 rounds. */
function pass(b: Uint32Array, s: Uint32Array): void {
  let x0 = s[0]!, x1 = s[1]!, x2 = s[2]!, x3 = s[3]!, x4 = s[4]!, x5 = s[5]!, x6 = s[6]!, x7 = s[7]!;
  let x8 = s[8]!, x9 = s[9]!, x10 = s[10]!, x11 = s[11]!, x12 = s[12]!, x13 = s[13]!, x14 = s[14]!, x15 = s[15]!;
  for (let i = 0; i < b.length; i += 16) {
    const j = (x0 & (CELLS - 1)) << 4;
    x0 ^= b[j]!; x1 ^= b[j + 1]!; x2 ^= b[j + 2]!; x3 ^= b[j + 3]!; x4 ^= b[j + 4]!; x5 ^= b[j + 5]!; x6 ^= b[j + 6]!; x7 ^= b[j + 7]!;
    x8 ^= b[j + 8]!; x9 ^= b[j + 9]!; x10 ^= b[j + 10]!; x11 ^= b[j + 11]!; x12 ^= b[j + 12]!; x13 ^= b[j + 13]!; x14 ^= b[j + 14]!; x15 ^= b[j + 15]!;
    const a0 = x0, a5 = x5, a10 = x10, a15 = x15;
    for (let r = 0; r < DOUBLE_ROUNDS; r++) {
      x0 = x0 + x4 | 0; x12 ^= x0; x12 = x12 << 16 | x12 >>> 16; x8 = x8 + x12 | 0; x4 ^= x8; x4 = x4 << 12 | x4 >>> 20; x0 = x0 + x4 | 0; x12 ^= x0; x12 = x12 << 8 | x12 >>> 24; x8 = x8 + x12 | 0; x4 ^= x8; x4 = x4 << 7 | x4 >>> 25;
      x1 = x1 + x5 | 0; x13 ^= x1; x13 = x13 << 16 | x13 >>> 16; x9 = x9 + x13 | 0; x5 ^= x9; x5 = x5 << 12 | x5 >>> 20; x1 = x1 + x5 | 0; x13 ^= x1; x13 = x13 << 8 | x13 >>> 24; x9 = x9 + x13 | 0; x5 ^= x9; x5 = x5 << 7 | x5 >>> 25;
      x2 = x2 + x6 | 0; x14 ^= x2; x14 = x14 << 16 | x14 >>> 16; x10 = x10 + x14 | 0; x6 ^= x10; x6 = x6 << 12 | x6 >>> 20; x2 = x2 + x6 | 0; x14 ^= x2; x14 = x14 << 8 | x14 >>> 24; x10 = x10 + x14 | 0; x6 ^= x10; x6 = x6 << 7 | x6 >>> 25;
      x3 = x3 + x7 | 0; x15 ^= x3; x15 = x15 << 16 | x15 >>> 16; x11 = x11 + x15 | 0; x7 ^= x11; x7 = x7 << 12 | x7 >>> 20; x3 = x3 + x7 | 0; x15 ^= x3; x15 = x15 << 8 | x15 >>> 24; x11 = x11 + x15 | 0; x7 ^= x11; x7 = x7 << 7 | x7 >>> 25;
      x0 = x0 + x5 | 0; x15 ^= x0; x15 = x15 << 16 | x15 >>> 16; x10 = x10 + x15 | 0; x5 ^= x10; x5 = x5 << 12 | x5 >>> 20; x0 = x0 + x5 | 0; x15 ^= x0; x15 = x15 << 8 | x15 >>> 24; x10 = x10 + x15 | 0; x5 ^= x10; x5 = x5 << 7 | x5 >>> 25;
      x1 = x1 + x6 | 0; x12 ^= x1; x12 = x12 << 16 | x12 >>> 16; x11 = x11 + x12 | 0; x6 ^= x11; x6 = x6 << 12 | x6 >>> 20; x1 = x1 + x6 | 0; x12 ^= x1; x12 = x12 << 8 | x12 >>> 24; x11 = x11 + x12 | 0; x6 ^= x11; x6 = x6 << 7 | x6 >>> 25;
      x2 = x2 + x7 | 0; x13 ^= x2; x13 = x13 << 16 | x13 >>> 16; x8 = x8 + x13 | 0; x7 ^= x8; x7 = x7 << 12 | x7 >>> 20; x2 = x2 + x7 | 0; x13 ^= x2; x13 = x13 << 8 | x13 >>> 24; x8 = x8 + x13 | 0; x7 ^= x8; x7 = x7 << 7 | x7 >>> 25;
      x3 = x3 + x4 | 0; x14 ^= x3; x14 = x14 << 16 | x14 >>> 16; x9 = x9 + x14 | 0; x4 ^= x9; x4 = x4 << 12 | x4 >>> 20; x3 = x3 + x4 | 0; x14 ^= x3; x14 = x14 << 8 | x14 >>> 24; x9 = x9 + x14 | 0; x4 ^= x9; x4 = x4 << 7 | x4 >>> 25;
    }
    // Or the turning could be undone, and the chain gone through backwards.
    x0 = x0 + a0 | 0; x5 = x5 + a5 | 0; x10 = x10 + a10 | 0; x15 = x15 + a15 | 0;
    b[i]! ^= x0; b[i + 1]! ^= x1; b[i + 2]! ^= x2; b[i + 3]! ^= x3; b[i + 4]! ^= x4; b[i + 5]! ^= x5; b[i + 6]! ^= x6; b[i + 7]! ^= x7;
    b[i + 8]! ^= x8; b[i + 9]! ^= x9; b[i + 10]! ^= x10; b[i + 11]! ^= x11; b[i + 12]! ^= x12; b[i + 13]! ^= x13; b[i + 14]! ^= x14; b[i + 15]! ^= x15;
  }
  s.set([x0, x1, x2, x3, x4, x5, x6, x7, x8, x9, x10, x11, x12, x13, x14, x15]);
}

/** Words in the order of bytes of every machine this runs on; a big-endian one would fail its checks, and there is none left that runs a browser or Node. */
function start(network: string, holder: Hex, index: number): Uint32Array {
  const h = sha512(utf8ToBytes(`filler-v1|${network}|${holder}|${index}`));
  return new Uint32Array(h.buffer.slice(h.byteOffset, h.byteOffset + 64));
}

/** Block `index` of a holder's filler. `rest` is waited for between passes, 12 ms each on a laptop: a page or a relay has other things to do. */
export async function fillerBlock(network: string, holder: Hex, index: number, rest: () => Promise<void>, passes = FILLER_PASSES): Promise<Uint8Array> {
  const b = new Uint32Array(WORDS), s = start(network, holder, index);
  for (let p = 0; p < passes; p++) { pass(b, s); await rest(); }
  return new Uint8Array(b.buffer);
}

// ── On a shelf ───────────────────────────────────────────────────────────────

/** In the order of their numbers, which a shelf sorts by name. */
export const fillerName = (index: number): string => `filler${String(index).padStart(6, '0')}`;
const PERSON = 'filler', COMMIT = '0'.repeat(64);

/** Blocks 0 to n − 1, each with the root over its pieces. */
export const fillerShelf = (holder: Hex, roots: readonly Hex[]): Shelf =>
  new Shelf([{ person: PERSON, owner: holder, commit: COMMIT, blocks: roots.map((pieces, i): ShelfBlock => ({ cid: fillerName(i), size: FILLER_BYTES, pieces })) }]);

/** How many blocks such a shelf says it has; null: it cannot be one of filler. */
export function fillerBlocks(root: ShelfRoot): number | null {
  const n = root.bytes / FILLER_BYTES;
  return root.people === 1 && Number.isSafeInteger(n) && n >= 1 && n <= FILLER_MOST ? n : null;
}

/**
 * {@link walkError} over a shelf of filler. Besides, block i must be the one that starts at i times 8 MB: the tree is the holder's own, and one that has the same block in it
 * sixteen hundred times would need to keep only one.
 */
export function fillerWalkError(holder: Hex, root: ShelfRoot, nonce: string, hash: Hex, steps: readonly WalkStep[]): string | null {
  if (fillerBlocks(root) === null) return 'not a shelf of filler';
  return walkError(root, nonce, hash, steps, (s, at) => notFiller(holder, s, at));
}
function notFiller(holder: Hex, s: BlockProof, at: number): string | null {
  if (s.person !== PERSON || s.owner.split('.')[0] !== holder || s.size !== FILLER_BYTES) return 'not filler';
  return s.block.split('.')[0] === fillerName(at / FILLER_BYTES) ? null : 'filler in the wrong place';
}

/**
 * Is the filler what it must be? One of the blocks walked over, drawn now that the holder can take nothing back, is made again and compared whole. One is enough: a holder's roots are the same
 * every day, so a wrong one among ten is found within days. Only after {@link fillerWalkError}, or anybody could have the checker make blocks for nothing.
 *
 * What comes back proves the lie to whoever has the shelf the holder signed: nobody need believe the checker ({@link isFillerLie}).
 */
export async function fillerLie(network: string, holder: Hex, root: ShelfRoot, steps: readonly WalkStep[], random: () => number, rest: () => Promise<void>, passes = FILLER_PASSES): Promise<BlockProof | null> {
  const { piece: _, path: __, ...proof } = steps[Math.floor(random() * steps.length)]!;
  return await isFillerLie(network, holder, root, proof, rest, passes) ? proof : null;
}

/** Costs the making of a block when the proof is one of a block on this shelf, and next to nothing when it is not. */
export async function isFillerLie(network: string, holder: Hex, root: ShelfRoot, proof: BlockProof, rest: () => Promise<void>, passes = FILLER_PASSES): Promise<boolean> {
  const on = fillerBlocks(root) === null ? null : blockOnShelf(root, proof);
  if (!on) return false;
  // A leaf that is no filler, or stands where another should, is as much of a lie as wrong bytes.
  return notFiller(holder, proof, on.at) !== null || piecesRoot(await fillerBlock(network, holder, on.at / FILLER_BYTES, rest, passes)) !== on.pieces;
}
