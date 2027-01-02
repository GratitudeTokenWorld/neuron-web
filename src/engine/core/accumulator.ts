import { hash, bytesToHex, hexToBytes, type Hex } from './hash.js';
import { checkpointPeriodMs, isPermanentCheckpoint } from './period.js';

/**
 * Per-account Merkle accumulator: each block header carries the root of its
 * chain's SEGMENT — the blocks since the chain's latest permanent checkpoint,
 * that checkpoint being leaf 0 (or since the open, before the first one). A
 * node holding only the head verifies any block of the segment with an O(log n)
 * inclusion proof; a block of a CLOSED segment is proven under the `throughRoot`
 * its closing checkpoint's k cosigners signed. So nobody needs the leaves of
 * blocks before the segment, and a node may start a chain at a permanent
 * checkpoint (ARCHITECTURE §4.6, prerequisite 1). RFC 6962 construction (0x00
 * leaf / 0x01 node prefixes stop second-preimage attacks).
 * `merkleRoot` and `merkleProof` are the reference, over all leaves; what runs
 * is `LogTree`, which the tests hold to the same bytes.
 */

const LEAF_PREFIX = Uint8Array.of(0x00);
const NODE_PREFIX = Uint8Array.of(0x01);

function leafHash(data: Uint8Array): Uint8Array {
  return hash(LEAF_PREFIX, data);
}

function nodeHash(left: Uint8Array, right: Uint8Array): Uint8Array {
  return hash(NODE_PREFIX, left, right);
}

/** Largest power of two strictly less than n (n > 1). */
function splitPoint(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

/** RFC 6962 Merkle Tree Hash over a list of leaf byte-strings. */
export function merkleRoot(leaves: Uint8Array[]): Uint8Array {
  const n = leaves.length;
  if (n === 0) return hash(new Uint8Array(0));
  if (n === 1) return leafHash(leaves[0]!);
  const k = splitPoint(n);
  return nodeHash(merkleRoot(leaves.slice(0, k)), merkleRoot(leaves.slice(k)));
}

/** RFC 6962 audit path proving membership of leaf `index` in `leaves`. */
export function merkleProof(leaves: Uint8Array[], index: number): Uint8Array[] {
  const n = leaves.length;
  if (index < 0 || index >= n) throw new RangeError(`index ${index} out of range [0, ${n})`);
  if (n === 1) return [];
  const k = splitPoint(n);
  if (index < k) {
    return [...merkleProof(leaves.slice(0, k), index), merkleRoot(leaves.slice(k))];
  }
  return [...merkleProof(leaves.slice(k), index - k), merkleRoot(leaves.slice(0, k))];
}

/** RFC 6962 §2.1.1 inclusion-proof verification. */
export function verifyMerkleProof(
  root: Uint8Array,
  leaf: Uint8Array,
  index: number,
  treeSize: number,
  proof: Uint8Array[],
): boolean {
  if (index < 0 || index >= treeSize) return false;
  if (treeSize === 1) return proof.length === 0 && bytesEqual(leafHash(leaf), root);

  let fn = index;
  let sn = treeSize - 1;
  let r = leafHash(leaf);
  for (const p of proof) {
    if (sn === 0) return false; // path longer than the tree is deep
    if ((fn & 1) === 1 || fn === sn) {
      r = nodeHash(p, r);
      if ((fn & 1) === 0) {
        do {
          fn >>= 1;
          sn >>= 1;
        } while ((fn & 1) === 0 && fn !== 0);
      }
    } else {
      r = nodeHash(r, p);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 && bytesEqual(r, root);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function toBytes(leaf: Uint8Array | Hex): Uint8Array {
  return typeof leaf === 'string' ? hexToBytes(leaf) : leaf;
}

/** The same tree with its whole subtrees kept: appending and the root take log n steps, and the root of any earlier size can be made again. */
export class LogTree {
  /** `levels[h][i]`: the root over the leaves from i·2^h on, whole subtrees only. Twice the leaves in all. */
  readonly #levels: Uint8Array[][] = [[]];

  get size(): number { return this.#levels[0]!.length; }

  append(leaf: Uint8Array): number {
    const at = this.size;
    this.#levels[0]!.push(leafHash(leaf));
    for (let h = 0; this.#levels[h]!.length % 2 === 0; h++) {
      const l = this.#levels[h]!;
      (this.#levels[h + 1] ??= []).push(nodeHash(l[l.length - 2]!, l[l.length - 1]!));
    }
    return at;
  }

  root(size = this.size): Uint8Array {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.size) throw new RangeError(`size ${size} of ${this.size}`);
    return size === 0 ? merkleRoot([]) : this.#over(0, size);
  }

  /** The root there would be with `leaf` appended: the whole subtrees joined to it from the smallest up. */
  rootAfter(leaf: Uint8Array): Uint8Array {
    let r = leafHash(leaf);
    for (let h = 0, n = this.size; n > 0; h++, n = Math.floor(n / 2)) if (n % 2 === 1) r = nodeHash(this.#levels[h]![n - 1]!, r);
    return r;
  }

  /** The audit path of leaf `index` in the log as it was at `size`. */
  prove(index: number, size = this.size): Uint8Array[] {
    if (!Number.isSafeInteger(index) || index < 0 || index >= size || size > this.size) throw new RangeError(`leaf ${index} of ${size}`);
    const path: Uint8Array[] = [];
    for (let from = 0, n = size; n > 1;) {
      const k = splitPoint(n);
      if (index < from + k) { path.push(this.#over(from + k, n - k)); n = k; } else { path.push(this.#over(from, k)); from += k; n -= k; }
    }
    return path.reverse();
  }

  /** Over `n` leaves from `from` on, which is a multiple of the largest power of two in n. */
  #over(from: number, n: number): Uint8Array {
    const h = Math.log2(n);
    if (Number.isInteger(h)) return this.#levels[h]![from / n]!;
    const k = splitPoint(n);
    return nodeHash(this.#over(from, k), this.#over(from + k, n - k));
  }
}

/** A plain append-only RFC-6962 tree (a checkpoint's token list; the segment tree below). */
export class MerkleTree {
  protected tree = new LogTree();

  get size(): number {
    return this.tree.size;
  }

  add(leaf: Uint8Array | Hex): void {
    this.tree.append(toBytes(leaf));
  }

  rootHex(): Hex {
    return bytesToHex(this.tree.root());
  }

  /** Audit path of the leaf at `position` in this tree. */
  proofHex(position: number): Hex[] {
    return this.tree.prove(position).map(bytesToHex);
  }
}

/** What the accumulator reads of a block. */
export interface ChainLeaf { hash: Hex; type: string; timestamp: number }

/**
 * One account's accumulator: fed blocks in chain order, it holds the current
 * segment's leaves only. Whether a checkpoint is permanent follows from the
 * chain's own timestamps and the static period, so every holder restarts at
 * the same blocks.
 */
export class AccountAccumulator extends MerkleTree {
  #start = 0;
  #openTs: number | undefined;
  #last: { timestamp: number } | undefined;

  constructor(private readonly periodMs = checkpointPeriodMs()) { super(); }

  /** The accumulator of a chain held from permanent checkpoint `at` on (its leaf 0), opened at `openTs`. */
  static from(at: ChainLeaf & { index: number }, openTs: number, periodMs = checkpointPeriodMs()): AccountAccumulator {
    const acc = new AccountAccumulator(periodMs);
    acc.#start = at.index;
    acc.#openTs = openTs;
    acc.#last = { timestamp: at.timestamp };
    acc.add(at.hash);
    return acc;
  }

  /** Chain index of leaf 0: the open's, or the latest permanent checkpoint's. */
  get start(): number {
    return this.#start;
  }

  #restarts(b: ChainLeaf): boolean {
    return b.type === 'checkpoint' && this.#openTs !== undefined && isPermanentCheckpoint(b.timestamp, this.#openTs, this.#last, this.periodMs);
  }

  /** The root `b` must carry as the chain's next block, without mutating — checked before committing it. */
  rootWith(b: ChainLeaf): Hex {
    return bytesToHex(this.#restarts(b) ? leafHash(toBytes(b.hash)) : this.tree.rootAfter(toBytes(b.hash)));
  }

  append(b: ChainLeaf): void {
    if (this.#restarts(b)) {
      this.#start += this.tree.size;
      this.tree = new LogTree();
      this.#last = { timestamp: b.timestamp };
    }
    this.#openTs ??= b.timestamp;
    this.add(b.hash);
  }
}

/** The positions at which a complete chain's segments start: the open, then each permanent checkpoint. */
export function segmentStarts(chain: readonly ChainLeaf[], periodMs = checkpointPeriodMs()): number[] {
  const starts = [0];
  let last: ChainLeaf | undefined;
  chain.forEach((b, i) => {
    if (i === 0 || b.type !== 'checkpoint' || !isPermanentCheckpoint(b.timestamp, chain[0]!.timestamp, last, periodMs)) return;
    starts.push(i);
    last = b;
  });
  return starts;
}

/** Where a block is committed: the audit path in its segment, and the checkpoint that closed it (absent: the head's own segment). */
export interface SegmentPath { start: number; proof: Hex[]; closedAt?: number }

/** The tree over `chain[from..to)`. */
export type TreeOver = (chain: readonly { hash: Hex }[], from: number, to: number) => MerkleTree;
const freshTree: TreeOver = (chain, from, to) => {
  const tree = new MerkleTree();
  for (let i = from; i < to; i++) tree.add(chain[i]!.hash);
  return tree;
};

/** The path of `chain[position]` in its segment; `starts` from {@link segmentStarts} over the same complete chain. */
export function segmentPath(chain: readonly { hash: Hex }[], starts: readonly number[], position: number, treeOver: TreeOver = freshTree): SegmentPath {
  let s = starts.length - 1;
  while (s > 0 && starts[s]! > position) s--;
  const start = starts[s]!, closedAt = starts[s + 1];
  const tree = treeOver(chain, start, closedAt ?? chain.length);
  return { start, proof: tree.proofHex(position - start), ...(closedAt !== undefined ? { closedAt } : {}) };
}

export function verifyInclusion(
  rootHex: Hex,
  leaf: Uint8Array | Hex,
  index: number,
  treeSize: number,
  proofHex: Hex[],
): boolean {
  return verifyMerkleProof(
    hexToBytes(rootHex),
    toBytes(leaf),
    index,
    treeSize,
    proofHex.map(hexToBytes),
  );
}
