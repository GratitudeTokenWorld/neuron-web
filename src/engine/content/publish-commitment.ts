/**
 * The publish record as a Merkle-SUM tree: what an account asks the network to
 * keep, committed on its own chain by a `storage-commit` block (root + total).
 * DECISIONS.md 2026-12-19 D2; research stream A option (c′)
 * (docs/research/2026-09-26/A-storage-burn.md).
 *
 * Leaves are in the OWNER's priority order. A leaf's cumulative offset (the sum
 * of everything left of it, provable from its inclusion path) decides whether
 * it sits inside the free tier, so the owner chooses what "my free space"
 * holds and a holder can check it from one proof.
 *
 * ⚠ Holders do not yet admit custody by these proofs (ARCHITECTURE.md §13 S36):
 * the root is on-chain so that gate can be built without another wipe.
 */

import { hashHex, utf8ToBytes } from '../core/hash.js';

export interface SumNode { hash: string; sum: number }
export interface SumProofStep { hash: string; sum: number; side: 'L' | 'R' }
export interface FileLeaf { cid: string; sizeBytes: number }

function leafHash(l: FileLeaf): string {
  return hashHex(utf8ToBytes(`leaf|${l.cid}|${l.sizeBytes}`));
}
/** A parent commits to BOTH child sums, so a sibling's sum cannot be restated. */
function parentOf(l: SumNode, r: SumNode): SumNode {
  return { hash: hashHex(utf8ToBytes(`node|${l.hash}|${l.sum}|${r.hash}|${r.sum}`)), sum: l.sum + r.sum };
}
const EMPTY: SumNode = { hash: hashHex(utf8ToBytes('empty')), sum: 0 };

export class MerkleSumTree {
  readonly levels: SumNode[][];
  constructor(readonly leaves: readonly FileLeaf[]) {
    let level: SumNode[] = leaves.map(l => ({ hash: leafHash(l), sum: l.sizeBytes }));
    if (level.length === 0) level = [EMPTY];
    this.levels = [level];
    while (level.length > 1) {
      const next: SumNode[] = [];
      for (let i = 0; i < level.length; i += 2) next.push(parentOf(level[i]!, level[i + 1] ?? EMPTY));
      this.levels.push(next);
      level = next;
    }
  }
  get root(): SumNode { return this.levels[this.levels.length - 1]![0]!; }
  proof(index: number): SumProofStep[] {
    const out: SumProofStep[] = [];
    let i = index;
    for (let d = 0; d < this.levels.length - 1; d++) {
      const lvl = this.levels[d]!;
      const isRight = i % 2 === 1;
      const sib = lvl[isRight ? i - 1 : i + 1] ?? EMPTY;
      out.push({ hash: sib.hash, sum: sib.sum, side: isRight ? 'L' : 'R' });
      i = Math.floor(i / 2);
    }
    return out;
  }
}

/**
 * The root a leaf and its path lead to, and the leaf's cumulative offset. Sums are RECOMPUTED on the way up, never taken
 * from the prover, and sibling sums must be non-negative safe integers — so the committed total bounds every set of
 * leaves that verifies. A sibling's hash must be one: text with a separator in it would let one root be read in two ways.
 */
export function sumRoot(leaf: FileLeaf, proof: readonly SumProofStep[]): (SumNode & { offset: number }) | null {
  // 64: no tree is higher, and each step costs a hash.
  if (!Number.isSafeInteger(leaf.sizeBytes) || leaf.sizeBytes < 0 || !Array.isArray(proof) || proof.length > 64) return null;
  let cur: SumNode = { hash: leafHash(leaf), sum: leaf.sizeBytes };
  let offset = 0;
  for (const s of proof as readonly (SumProofStep | null)[]) {
    if (!s || !Number.isSafeInteger(s.sum) || s.sum < 0 || !/^[0-9a-f]{64}$/.test(s.hash)) return null;
    if (s.side === 'L') { offset += s.sum; cur = parentOf({ hash: s.hash, sum: s.sum }, cur); }
    else cur = parentOf(cur, { hash: s.hash, sum: s.sum });
  }
  return { ...cur, offset };
}

/** What a holder checks before admitting a file for its owner: the leaf's cumulative offset, or null. */
export function verifySumProof(args: {
  root: string; total: number; leaf: FileLeaf; proof: readonly SumProofStep[];
}): { offset: number } | null {
  const got = sumRoot(args.leaf, args.proof);
  return got && got.hash === args.root && got.sum === args.total ? { offset: got.offset } : null;
}

/** An owned file as the owner's client knows it: its publish time sets its priority. `sizeBytes`: what others keep of it, all copies or slices together. */
export interface OwnedFile { cid: string; sizeBytes: number; timestamp: number }

/**
 * The owner's priority order: oldest publish first (then CID), so the free
 * space holds what was stored first and a new upload never pushes an older
 * file out of it.
 */
export function priorityOrder<T extends OwnedFile>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => a.timestamp - b.timestamp || (a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0));
}

/** What a `storage-commit` block carries for a set of files. */
export interface PublishCommitment { publishRoot: string; storedBytes: number; fileCount: number }

export function publishCommitment(files: readonly OwnedFile[]): PublishCommitment {
  const ordered = priorityOrder(files).map(f => ({ cid: f.cid, sizeBytes: Math.max(0, Math.floor(f.sizeBytes)) }));
  const tree = new MerkleSumTree(ordered);
  return { publishRoot: tree.root.hash, storedBytes: tree.root.sum, fileCount: ordered.length };
}
