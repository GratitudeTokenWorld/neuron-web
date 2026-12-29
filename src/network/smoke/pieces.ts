/** The hashes over a block's pieces (engine/content/shelf-root.ts), made in steps: a page must stay usable. */
import { pieceGroups, rootOfGroups } from '../../engine/content/shelf-root';
import { concatBytes } from '../../engine/core/hash';
import type { PieceBlock } from '../../engine/content/line-names';
import { decryptBytes, deriveContentKey, type KeyPair } from '../../core/crypto';
import { ENCRYPTION_OVERHEAD, tryDecodeFileManifest } from './manifest-codec';

/** Hashed without a pause: about 10 ms. A multiple of the 64 KB a group is over. */
export const AT_ONCE = 1024 * 1024;
export const pause = (): Promise<void> => new Promise(r => setTimeout(r, 0));

/** The root over the pieces of a whole block. */
export async function piecesRootOf(block: Uint8Array): Promise<string> {
  const groups: Uint8Array[] = [];
  for (let at = 0; at < block.byteLength; at += AT_ONCE) {
    if (at > 0) await pause();
    groups.push(pieceGroups(block.subarray(at, at + AT_ONCE)));
  }
  if (groups.length === 0) throw new RangeError('an empty block has no pieces');
  return rootOfGroups(concatBytes(...groups));
}

/** The blocks of an own file, from its root's bytes: itself, and what it lists. `parts`: how many it has, when known. Undefined: it lists some and cannot be read. */
export async function fileBlocks(root: string, bytes: Uint8Array, parts: readonly string[] | undefined, keys: KeyPair): Promise<PieceBlock[] | undefined> {
  const self = { cid: root, size: bytes.byteLength, pieces: await piecesRootOf(bytes) };
  if (parts?.length === 0) return [self];
  let meta = tryDecodeFileManifest(bytes);
  if (!meta) { const plain = await decryptBytes(bytes, await deriveContentKey(keys)); meta = plain && tryDecodeFileManifest(plain); }
  if (!meta) return undefined;
  if (meta.streamChunks) return [self, ...meta.streamChunks.map(({ cid, size, pieces }) => ({ cid, size, pieces }))];
  return [self, { cid: meta.contentCid!, size: meta.size + (meta.encrypted ? ENCRYPTION_OVERHEAD : 0), pieces: meta.contentPieces! }];
}
