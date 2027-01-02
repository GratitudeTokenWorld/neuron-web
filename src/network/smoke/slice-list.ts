/**
 * The slice list of a file that is kept in slices (engine/content/slices.ts; docs/research/2027-01-01/pieces.md §10): a block of its own that every holder has beside the manifest.
 * It names the slices of every part, so whoever has ten of a part can make any other and see that it is right. The manifest does not name it: an old file could change over only under a new address. The owner does, in what it signs.
 *
 * Not encrypted, also for a private file: a stand-in makes lost slices while the owner is away and cannot read the manifest. The names are of encrypted bytes, and tell only how large the file is.
 *
 *   "NSL" | u8 version (1) | uv parts | parts × (uv size | 70 × (digest 32 | pieces 32))
 *
 * `size` is that of the stored part. One encoding per list, as for the manifest: refused are another magic or version, no parts, a size no part has, truncation and trailing bytes.
 */
import { BlockCodecError, Reader, Writer } from '../../engine/core/block-codec';
import { bytesToHex } from '../../engine/core/hash';
import { sliceLength, SLICES_MAX } from '../../engine/content/slices';
import type { PieceBlock } from '../../engine/content/line-names';
import { cidOfDigest, digestOf, ENCRYPTION_OVERHEAD, piecesOf } from './manifest-codec';
import { STREAM_CHUNK_SIZE } from './manifest';

const MAGIC = [0x4e, 0x53, 0x4c]; // "NSL"
export const SLICE_LIST_VERSION = 1;
/** Parts in one list: 2 GB of a file, 1.1 MB of names. A longer file has several, or a holder would have to keep all the names of a large one in memory. */
export const SLICE_LIST_PARTS = 256;
const MAX_PART_BYTES = STREAM_CHUNK_SIZE + ENCRYPTION_OVERHEAD, ROW = 64, PART_BYTES = SLICES_MAX * ROW;

/** By number, 0 to 69: its name and the root over its pieces. */
export interface SlicedPart { size: number; slices: ReadonlyArray<{ cid: string; pieces: string }> }
export type SliceList = readonly SlicedPart[];

const sizeError = (size: number): string | undefined => (size >= 1 && size <= MAX_PART_BYTES ? undefined : 'a part of no such size');

export function encodeSliceList(list: SliceList): Uint8Array {
  if (list.length === 0 || list.length > SLICE_LIST_PARTS) throw new BlockCodecError(`slice list: ${list.length} parts`);
  const w = new Writer();
  for (const b of MAGIC) w.u8(b);
  w.u8(SLICE_LIST_VERSION);
  w.uv(list.length, 'slice list.parts');
  for (const { size, slices } of list) {
    const bad = sizeError(size);
    if (bad || slices.length !== SLICES_MAX) throw new BlockCodecError(`slice list: ${bad ?? `${slices.length} slices of a part`}`);
    w.uv(size, 'slice list.size');
    for (const s of slices) { w.bytes(digestOf(s.cid, 'slice list.slice')); w.bytes(piecesOf(s.pieces, 'slice list.slice')); }
  }
  return w.done(SLICE_LIST_PARTS * (PART_BYTES + 8) + 16);
}

/** Of all lists of a file with so many parts, to a few bytes a part: what the fee counts must be the same whoever works it out. */
export const sliceListBytes = (parts: number): number => parts * (PART_BYTES + 4) + Math.ceil(parts / SLICE_LIST_PARTS) * 6;

/** A TRUST BOUNDARY: anything but exactly what the encoder writes throws. */
export function decodeSliceList(bytes: Uint8Array): SliceList {
  const r = new Reader(bytes);
  for (const b of MAGIC) if (r.u8('slice list.magic') !== b) throw new BlockCodecError('not a slice list');
  if (r.u8('slice list.version') !== SLICE_LIST_VERSION) throw new BlockCodecError('unknown slice list version');
  const parts = r.uv('slice list.parts');
  if (parts === 0 || parts > SLICE_LIST_PARTS) throw new BlockCodecError(`slice list: ${parts} parts`);
  r.need(parts * PART_BYTES, 'slice list.parts');   // before anything is made room for
  const out: SlicedPart[] = [];
  for (let p = 0; p < parts; p++) {
    const size = r.uv('slice list.size'), bad = sizeError(size);
    if (bad) throw new BlockCodecError(`slice list: ${bad}`);
    r.need(PART_BYTES, 'slice list.slices');
    out.push({ size, slices: Array.from({ length: SLICES_MAX }, (_, i) => {
      const at = r.pos + i * ROW;
      return { cid: cidOfDigest(bytes.slice(at, at + 32)), pieces: bytesToHex(bytes.subarray(at + 32, at + ROW)) };
    }) });
    r.pos += PART_BYTES;
  }
  if (r.pos !== bytes.length) throw new BlockCodecError(`slice list: ${bytes.length - r.pos} trailing byte(s)`);
  return out;
}
export function tryDecodeSliceList(bytes: Uint8Array): SliceList | undefined { try { return decodeSliceList(bytes); } catch { return undefined; } }

/** What the holder with this number keeps of the file beside the manifest and the list. */
export const slicesOfNumber = (list: SliceList, number: number): PieceBlock[] =>
  list.map(({ size, slices }) => ({ ...slices[number]!, size: sliceLength(size) }));
