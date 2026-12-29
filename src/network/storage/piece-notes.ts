/**
 * Beside each block held for somebody, the hashes over its 64 KB parts (engine/content/shelf-root.ts): with them a walk of a hundred pieces is proven by
 * a hundred short reads, without them by a hundred whole blocks.
 */

import { concatBytes } from '../../engine/core/hash';
import type { PieceBlock } from '../../engine/content/line-names';
import { GROUP, pathInGroups, PIECE, pieceGroups, rootOfGroups } from '../../engine/content/shelf-root';
import type { SmokeStore } from '../smoke-store';
import { AT_ONCE, pause } from '../smoke/pieces';

/** Read in one round to hash what is new: at most this, a few minutes of a disk; the rest an hour later. ASSUMED. */
export const HASHED_A_ROUND = 8 * 1024 ** 3;

export type PieceStore = Pick<SmokeStore, 'localRange' | 'blockSize' | 'notes' | 'besideChecks'>;

export class PieceNotes {
  constructor(private readonly store: PieceStore) {}

  /** Hashes what is new; forgets what is neither held nor `wanted` for a shelf. */
  async round(held: readonly string[], wanted: (cid: string) => boolean): Promise<void> {
    const here = new Set(held), known = new Set(await this.store.notes.list('pieces'));
    for (const cid of known) if (!here.has(cid) && !wanted(cid)) await this.store.notes.drop('pieces', cid);
    await this.make(held.filter(c => !known.has(c)), HASHED_A_ROUND);
  }

  /** Hashes these, up to `budget` bytes. */
  async make(cids: readonly string[], budget: number): Promise<void> {
    const { store } = this;
    let left = budget;
    for (const cid of cids) {
      if (left <= 0) return;
      const size = await store.blockSize(cid).catch(() => undefined);
      if (!size) continue;
      const groups: Uint8Array[] = [];
      let at = 0;
      for (; at < size; at += AT_ONCE) {
        await store.besideChecks.quiet();
        const part = await store.localRange(cid, at, Math.min(size, at + AT_ONCE)).catch(() => null);
        if (!part || part.byteLength !== Math.min(AT_ONCE, size - at)) break;
        groups.push(pieceGroups(part));
        await pause();
      }
      left -= size;
      if (at < size) continue;                      // gone, or the disk did not answer
      const head = new Uint8Array(8);
      new DataView(head.buffer).setFloat64(0, size);
      await store.notes.write('pieces', cid, concatBytes(head, ...groups));
    }
  }

  private async read(cid: string): Promise<{ size: number; groups: Uint8Array } | undefined> {
    const n = await this.store.notes.read('pieces', cid);
    if (!n || n.byteLength < 40) return undefined;
    const size = new DataView(n.buffer, n.byteOffset).getFloat64(0), groups = n.subarray(8);
    return Number.isSafeInteger(size) && size > 0 && groups.byteLength === 32 * Math.ceil(size / GROUP) ? { size, groups } : undefined;
  }

  /** Undefined: not hashed yet. */
  async of(cid: string): Promise<PieceBlock | undefined> {
    const n = await this.read(cid);
    return n && { cid, size: n.size, pieces: rootOfGroups(n.groups) };
  }

  async path(cid: string, index: number): Promise<string[]> {
    const n = await this.read(cid), at = Math.floor((index * PIECE) / GROUP) * GROUP;
    const around = n && await this.store.localRange(cid, at, Math.min(n.size, at + GROUP));
    if (!around) throw new Error('a block on the shelf is gone');
    return pathInGroups(n.groups, index, around);
  }
}
