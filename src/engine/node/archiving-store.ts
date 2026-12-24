import { type Block, computeContentHash, verifyBlockSignature, GENESIS_PREV } from '../core/block.js';
import { AccountAccumulator, MerkleTree, segmentPath } from '../core/accumulator.js';
import { BlockArchive, type ArchiveRef } from './archive.js';
import type { Hex } from '../core/hash.js';

/**
 * Account store with a bounded hot window: older block bodies move to a
 * {@link BlockArchive}, while the accumulator keeps every leaf hash so any block,
 * hot or archived, comes back with an inclusion proof against the head root.
 */

interface Held {
  acc: AccountAccumulator;
  /** Every block's hash, and the positions its accumulator restarted at: old segments stay provable. */
  hashes: { hash: Hex }[];
  starts: number[];
  hot: Block[];
  archived: Map<number, ArchiveRef>;
  length: number;
  /** Kept apart from `hot`, whose first entry stops being the genesis once archiving starts. */
  genesisHash: Hex;
}

export interface ArchiveApplyResult {
  ok: boolean;
  reason?: string;
}

export interface ProvenBlock {
  block: Block;
  /** The block's place in its segment; `root` is that segment's (the head's, or the one a permanent checkpoint closed). */
  position: number;
  proof: Hex[];
  root: Hex;
  treeSize: number;
}

export class ArchivingStore {
  private readonly accounts = new Map<Hex, Held>();

  constructor(
    private readonly archive: BlockArchive,
    private readonly hotWindow = 128,
    private readonly verifySignatures = true,
  ) {}

  async apply(block: Block): Promise<ArchiveApplyResult> {
    if (computeContentHash(block) !== block.hash) return { ok: false, reason: 'content hash mismatch' };
    if (this.verifySignatures && !verifyBlockSignature(block)) return { ok: false, reason: 'invalid signature' };

    let held = this.accounts.get(block.accountId);
    if (block.index === 0) {
      if (block.type !== 'open' || block.previousHash !== GENESIS_PREV) {
        return { ok: false, reason: 'index 0 must be a genesis open block' };
      }
      if (held) {
        return held.genesisHash === block.hash ? { ok: true } : { ok: false, reason: 'conflicting open block' };
      }
      held = { acc: new AccountAccumulator(), hashes: [], starts: [], hot: [], archived: new Map(), length: 0, genesisHash: block.hash };
    } else {
      if (!held) return { ok: false, reason: 'missing prior chain (genesis not seen)' };
      const head = held.hot[held.hot.length - 1]!;
      if (block.index !== held.length) return { ok: false, reason: `non-sequential index ${block.index}` };
      if (block.previousHash !== head.hash) return { ok: false, reason: 'previousHash does not match head' };
    }

    if (held.acc.rootWith(block) !== block.accumulatorRoot) {
      return { ok: false, reason: 'accumulator root mismatch' };
    }
    // Registered only once the genesis is fully valid, or a rejected one would pin the slot.
    if (block.index === 0) this.accounts.set(block.accountId, held);
    held.acc.append(block);
    held.hashes.push({ hash: block.hash });
    if (held.starts[held.starts.length - 1] !== held.acc.start) held.starts.push(held.acc.start);
    held.hot.push(block);
    held.length++;

    while (held.hot.length > this.hotWindow) {
      const old = held.hot.shift()!;
      held.archived.set(old.index, await this.archive.archive(old));
    }
    return { ok: true };
  }

  head(accountId: Hex): Block | undefined {
    const h = this.accounts.get(accountId);
    return h ? h.hot[h.hot.length - 1] : undefined;
  }

  length(accountId: Hex): number {
    return this.accounts.get(accountId)?.length ?? 0;
  }

  /** The bounded in-memory footprint. */
  hotCount(): number {
    let n = 0;
    for (const h of this.accounts.values()) n += h.hot.length;
    return n;
  }

  archivedCount(): number {
    let n = 0;
    for (const h of this.accounts.values()) n += h.archived.size;
    return n;
  }

  /** Any block, hot or archived, with its inclusion proof. */
  async getProven(accountId: Hex, index: number): Promise<ProvenBlock | null> {
    const h = this.accounts.get(accountId);
    if (!h || index < 0 || index >= h.length) return null;

    let block: Block | undefined;
    const oldestHot = h.hot[0]!.index;
    if (index >= oldestHot) {
      block = h.hot.find((b) => b.index === index);
    } else {
      const ref = h.archived.get(index);
      block = ref ? await this.archive.retrieve(ref) ?? undefined : undefined;
    }
    if (!block) return null;

    const { start, proof, closedAt } = segmentPath(h.hashes, h.starts, index);
    const tree = new MerkleTree();
    for (const { hash } of h.hashes.slice(start, closedAt)) tree.add(hash);
    return { block, position: index - start, proof, root: tree.rootHex(), treeSize: tree.size };
  }
}
