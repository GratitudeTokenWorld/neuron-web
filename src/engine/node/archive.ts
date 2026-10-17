import { type Block, encodeBlock, decodeBlock, verifyBlock } from '../core/block.js';
import type { ContentStore } from '../content/content-store.js';
import { cidOf, type Cid } from '../content/cid.js';
import type { Hex } from '../core/hash.js';

/**
 * Cold block history goes to content-addressed storage instead of being pruned
 * (pruning once silently deleted blocks past a cap). The accumulator still commits
 * every hash, so an archived block stays provable, and is re-verified on retrieval.
 */

export interface ArchiveRef {
  accountId: Hex;
  index: number;
  hash: Hex;
  cid: Cid;
}

export class BlockArchive {
  constructor(private readonly store: ContentStore) {}

  async archive(block: Block): Promise<ArchiveRef> {
    const bytes = encodeBlock(block);
    const cid = cidOf(bytes);
    const r = await this.store.putBlock(cid, bytes);
    if (!r.ok) throw new Error(`archive failed: ${r.reason}`);
    return { accountId: block.accountId, index: block.index, hash: block.hash, cid };
  }

  /** Null on any mismatch (CID, committed hash, signature). */
  async retrieve(ref: ArchiveRef): Promise<Block | null> {
    const bytes = await this.store.getBlock(ref.cid);
    if (!bytes) return null;
    if (cidOf(bytes) !== ref.cid) return null;
    const block = decodeBlock(bytes);
    if (block.hash !== ref.hash) return null; // matches the committed leaf
    if (!verifyBlock(block)) return null;
    return block;
  }
}
