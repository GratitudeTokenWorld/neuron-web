/**
 * Manifest shapes and the chunk arithmetic of large files — pure.
 *
 * Small files (≤ STREAM_CHUNK_SIZE) are one block plus a manifest naming it
 * (`contentCid`). Larger files are split into STREAM_CHUNK_SIZE chunks, each
 * stored (and encrypted, if private) independently, listed in `streamChunks`.
 */

export interface ContentMeta {
  mimeType: string;
  size: number;
  encrypted: boolean;
  timestamp: number;
  name?: string;
}

/**
 * One chunk of a large (> 8 MB) file stored in OPFS.
 * The CID is the SHA-256 of the stored bytes (encrypted or raw).
 * The IV for AES-GCM is embedded in the first 12 bytes of the stored ciphertext
 * (same layout as encryptBytes / decryptBytes in crypto.ts).
 */
export interface StreamChunk {
  cid: string;
  size: number; // stored byte length (after encryption)
  /** The root over its 1 KB pieces (engine/content/shelf-root.ts): the owner signs for a copy by it, and need not have the bytes any more. */
  pieces: string;
}

/** `contentPieces`: what `StreamChunk.pieces` is, of the one block `contentCid`. */
export type FullMeta = ContentMeta & { contentCid?: string; contentPieces?: string; streamChunks?: StreamChunk[] };

/** Files above this threshold use the OPFS streaming path (8 MB) */
export const STREAM_CHUNK_SIZE = 8 * 1024 * 1024;

/**
 * Fetched blocks above this size are stored in OPFS rather than the smoke FS.
 * Set to half a chunk so the last (possibly smaller) chunk still lands in OPFS.
 */
export const OPFS_WRITE_THRESHOLD = 4 * 1024 * 1024;

/** Does a file of this size take the chunked path? Exactly one chunk's worth does not. */
export function isChunked(byteLength: number): boolean {
  return byteLength > STREAM_CHUNK_SIZE;
}

/** Plaintext views of each chunk, in order (no copies). */
export function splitChunks(data: Uint8Array, chunkSize = STREAM_CHUNK_SIZE): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
    out.push(data.subarray(offset, offset + chunkSize));
  }
  return out;
}

/**
 * Which chunks overlap plaintext bytes [start, end] (inclusive), with each
 * chunk's plaintext offset. All chunks are `chunkSize` except the last, which
 * fills the remainder of `totalSize`.
 */
export function chunksForRange(
  totalSize: number, chunkCount: number, start: number, end: number, chunkSize = STREAM_CHUNK_SIZE,
): Array<{ index: number; plainOffset: number }> {
  const out: Array<{ index: number; plainOffset: number }> = [];
  let plainOffset = 0;
  for (let index = 0; index < chunkCount; index++) {
    const plainChunkSize = Math.min(chunkSize, totalSize - plainOffset);
    const chunkEnd = plainOffset + plainChunkSize - 1; // inclusive
    if (chunkEnd >= start && plainOffset <= end) out.push({ index, plainOffset });
    plainOffset += plainChunkSize;
    if (plainOffset > end) break;
  }
  return out;
}

/** The part of one decrypted chunk that falls inside [start, end] (inclusive). */
export function sliceChunk(plain: Uint8Array, plainOffset: number, start: number, end: number): Uint8Array {
  const sliceStart = Math.max(0, start - plainOffset);
  const sliceEnd = Math.min(plain.byteLength, end - plainOffset + 1);
  return plain.subarray(sliceStart, sliceEnd);
}

/** Sub-CIDs a parsed public manifest names (`contentCid` and every `streamChunks[].cid`). */
export function manifestSubCids(parsed: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof parsed.contentCid === 'string') out.push(parsed.contentCid);
  if (Array.isArray(parsed.streamChunks)) {
    for (const chunk of parsed.streamChunks as Array<Record<string, unknown>>) {
      if (typeof chunk.cid === 'string') out.push(chunk.cid);
    }
  }
  return out;
}

/**
 * A `Range: bytes=a-b` header against a body of `size` bytes. A header in any
 * other form is ignored (the whole body is served), as before.
 */
export type ByteRange =
  | { kind: 'none' }
  | { kind: 'unsatisfiable' }
  | { kind: 'range'; start: number; end: number };

export function parseByteRange(header: string | null, size: number): ByteRange {
  if (!header) return { kind: 'none' };
  const m = header.match(/^bytes=(\d+)-(\d+)$/);
  if (!m) return { kind: 'none' };
  const start = parseInt(m[1], 10);
  const end   = Math.min(parseInt(m[2], 10), size - 1);
  if (start < 0 || start >= size || start > end) return { kind: 'unsatisfiable' };
  return { kind: 'range', start, end };
}
