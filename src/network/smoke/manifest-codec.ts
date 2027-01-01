/**
 * The stored and wire form of a file manifest (DECISIONS 2026-12-20, "manifest
 * binary encoding — wire it"): one encoding, strict decoder. A manifest is
 * content-addressed by its stored bytes, so a second encoding of one file
 * would be a second address for it.
 *
 * What it drops against the JSON it replaces (`sim/manifest-encoding.ts`
 * measured binary below gzipped JSON on size and decode cost):
 *  - CIDs travel as their 32-byte SHA-256 digest; every content CID here is
 *    CIDv1 / raw / sha2-256 (`smoke/cid.ts`), rebuilt on decode;
 *  - chunk sizes are derived from one plain `chunkSize` (the writer's is
 *    STREAM_CHUNK_SIZE) for all but the last, plus the AES-GCM overhead
 *    (12-byte IV + 16-byte tag) when encrypted.
 *
 *   "NMF" | u8 version (2) | u8 flags (bit0 encrypted, bit1 chunked, bit2 named)
 *   | uv size | uv timestamp | str mimeType | [str name]
 *   | chunked ? uv chunkSize | ⌈size / chunkSize⌉ × (digest 32 | pieces 32) : contentCid digest 32 | pieces 32
 *
 * One encoding per manifest: a one-chunk file states chunkSize = size, a
 * longer one chunkSize < size. Refused: another magic or version, unknown flag
 * bits, a chunkSize outside that rule, non-minimal varints, bad UTF-8,
 * truncation and trailing bytes.
 */
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';
import { BlockCodecError, Reader, Writer } from '../../engine/core/block-codec';
import { bytesToHex, hexToBytes } from '../../engine/core/hash';
import type { FullMeta, StreamChunk } from './manifest';

const MAGIC = [0x4e, 0x4d, 0x46]; // "NMF"
export const FILE_MANIFEST_VERSION = 2;
/** AES-GCM as `encryptBytes` writes it: a 12-byte IV prefix and a 16-byte tag. */
export const ENCRYPTION_OVERHEAD = 28;
const F_ENCRYPTED = 1, F_CHUNKED = 2, F_NAMED = 4;
const KNOWN_FLAGS = F_ENCRYPTED | F_CHUNKED | F_NAMED;
/** Short labels: a name or MIME type longer than this is not a manifest this app writes. */
const MAX_LABEL_BYTES = 1024;

export function digestOf(cid: string, what: string): Uint8Array {
  let parsed: CID;
  try { parsed = CID.parse(cid); } catch { throw new BlockCodecError(`${what}: not a CID`); }
  if (parsed.version !== 1 || parsed.code !== raw.code || parsed.multihash.code !== sha256.code || parsed.multihash.digest.length !== 32) {
    throw new BlockCodecError(`${what}: only CIDv1 raw sha2-256 is encoded`);
  }
  // The string must be the canonical form, or two strings would decode to one manifest.
  if (parsed.toString() !== cid) throw new BlockCodecError(`${what}: not the canonical CID string`);
  return parsed.multihash.digest;
}

export function cidOfDigest(d: Uint8Array): string {
  return CID.createV1(raw.code, Digest.create(sha256.code, d)).toString();
}

/** The root over a block's pieces, as its 32 bytes. */
export function piecesOf(root: string | undefined, what: string): Uint8Array {
  if (typeof root !== 'string' || !/^[0-9a-f]{64}$/.test(root)) throw new BlockCodecError(`${what}: no root over its pieces`);
  return hexToBytes(root);
}

/** Stored byte length of chunk `i` of `n`, for a file of `size` plain bytes in `chunkSize` pieces. */
function storedChunkSize(size: number, chunkSize: number, n: number, i: number, encrypted: boolean): number {
  const plain = i < n - 1 ? chunkSize : size - chunkSize * (n - 1);
  return plain + (encrypted ? ENCRYPTION_OVERHEAD : 0);
}

/** The canonical chunk size rule: one chunk states the whole size; more state a size that needs exactly that many. */
function chunkSizeError(size: number, chunkSize: number): string | undefined {
  if (!(size >= 1 && chunkSize >= 1 && chunkSize <= size)) return 'chunkSize must be in [1, size]';
  return undefined;
}

export function encodeFileManifest(m: FullMeta): Uint8Array {
  const chunked = !!m.streamChunks?.length;
  if (chunked === !!m.contentCid) throw new BlockCodecError('manifest: names its content OR lists chunks');
  if (typeof m.mimeType !== 'string' || new TextEncoder().encode(m.mimeType).length > MAX_LABEL_BYTES) throw new BlockCodecError('manifest: mimeType');
  if (m.name !== undefined && (typeof m.name !== 'string' || new TextEncoder().encode(m.name).length > MAX_LABEL_BYTES)) throw new BlockCodecError('manifest: name');
  const w = new Writer();
  for (const b of MAGIC) w.u8(b);
  w.u8(FILE_MANIFEST_VERSION);
  w.u8((m.encrypted ? F_ENCRYPTED : 0) | (chunked ? F_CHUNKED : 0) | (m.name !== undefined ? F_NAMED : 0));
  w.uv(m.size, 'manifest.size');
  w.uv(m.timestamp, 'manifest.timestamp');
  w.str(m.mimeType, 'manifest.mimeType');
  if (m.name !== undefined) w.str(m.name, 'manifest.name');
  if (chunked) {
    const chunks = m.streamChunks!;
    const chunkSize = chunks[0]!.size - (m.encrypted ? ENCRYPTION_OVERHEAD : 0);
    const bad = chunkSizeError(m.size, chunkSize);
    if (bad) throw new BlockCodecError(`manifest: ${bad}`);
    const n = Math.ceil(m.size / chunkSize);
    if (chunks.length !== n) throw new BlockCodecError(`manifest: ${chunks.length} chunks for a ${n}-chunk size`);
    w.uv(chunkSize, 'manifest.chunkSize');
    chunks.forEach((c, i) => {
      // The size is not carried: one that the derivation would not give back must not encode.
      if (c.size !== storedChunkSize(m.size, chunkSize, n, i, m.encrypted)) throw new BlockCodecError(`manifest: chunk ${i} size is not derivable`);
      w.bytes(digestOf(c.cid, `manifest.chunk ${i}`));
      w.bytes(piecesOf(c.pieces, `manifest.chunk ${i}`));
    });
  } else {
    w.bytes(digestOf(m.contentCid!, 'manifest.contentCid'));
    w.bytes(piecesOf(m.contentPieces, 'manifest.contentCid'));
  }
  return w.done();
}

/** Decode stored manifest bytes — a TRUST BOUNDARY: anything but exactly what the encoder writes throws. */
export function decodeFileManifest(bytes: Uint8Array): FullMeta {
  const r = new Reader(bytes);
  for (const b of MAGIC) if (r.u8('manifest.magic') !== b) throw new BlockCodecError('not a file manifest');
  const version = r.u8('manifest.version');
  if (version !== FILE_MANIFEST_VERSION) throw new BlockCodecError(`unknown manifest version ${version}`);
  const flags = r.u8('manifest.flags');
  if (flags & ~KNOWN_FLAGS) throw new BlockCodecError('manifest: unknown flags');
  const encrypted = !!(flags & F_ENCRYPTED);
  const size = r.uv('manifest.size');
  const timestamp = r.uv('manifest.timestamp');
  const mimeType = r.str('manifest.mimeType');
  const name = flags & F_NAMED ? r.str('manifest.name') : undefined;
  if (new TextEncoder().encode(mimeType).length > MAX_LABEL_BYTES || (name !== undefined && new TextEncoder().encode(name).length > MAX_LABEL_BYTES)) {
    throw new BlockCodecError('manifest: label too long');
  }
  const chunked = !!(flags & F_CHUNKED);
  const meta: FullMeta = { mimeType, size, encrypted, timestamp, ...(name !== undefined ? { name } : {}) };
  if (chunked) {
    const chunkSize = r.uv('manifest.chunkSize');
    const bad = chunkSizeError(size, chunkSize);
    if (bad) throw new BlockCodecError(`manifest: ${bad}`);
    const n = Math.ceil(size / chunkSize);
    // Checked before reading: a forged size cannot make the decoder allocate past the bytes it was given.
    r.need(n * 64, 'manifest.chunks');
    const chunks: StreamChunk[] = [];
    for (let i = 0; i < n; i++) {
      chunks.push({
        cid: cidOfDigest(bytes.slice(r.pos, r.pos + 32)), size: storedChunkSize(size, chunkSize, n, i, encrypted),
        pieces: bytesToHex(bytes.subarray(r.pos + 32, r.pos + 64)),
      });
      r.pos += 64;
    }
    meta.streamChunks = chunks;
  } else {
    r.need(64, 'manifest.contentCid');
    meta.contentCid = cidOfDigest(bytes.slice(r.pos, r.pos + 32));
    meta.contentPieces = bytesToHex(bytes.subarray(r.pos + 32, r.pos + 64));
    r.pos += 64;
  }
  if (r.pos !== bytes.length) throw new BlockCodecError(`manifest: ${bytes.length - r.pos} trailing byte(s)`);
  return meta;
}

/** A manifest, or undefined for bytes that are not one (raw content held under a CID). */
export function tryDecodeFileManifest(bytes: Uint8Array): FullMeta | undefined {
  try { return decodeFileManifest(bytes); } catch { return undefined; }
}
