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
 * Reference implementation: recomputes from all leaves (O(n) append and proof);
 * an MMR / CT history tree can replace it behind the same interface.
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
  while (k << 1 < n) k <<= 1;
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

/** A plain append-only RFC-6962 tree (a checkpoint's token list; the segment tree below). */
export class MerkleTree {
  protected leaves: Uint8Array[] = [];

  get size(): number {
    return this.leaves.length;
  }

  add(leaf: Uint8Array | Hex): void {
    this.leaves.push(toBytes(leaf));
  }

  rootHex(): Hex {
    return bytesToHex(merkleRoot(this.leaves));
  }

  /** Audit path of the leaf at `position` in this tree. */
  proofHex(position: number): Hex[] {
    return merkleProof(this.leaves, position).map(bytesToHex);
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
    return bytesToHex(merkleRoot(this.#restarts(b) ? [toBytes(b.hash)] : [...this.leaves, toBytes(b.hash)]));
  }

  append(b: ChainLeaf): void {
    if (this.#restarts(b)) {
      this.#start += this.leaves.length;
      this.leaves = [];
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

/** The path of `chain[position]` in its segment; `starts` from {@link segmentStarts} over the same complete chain. */
export function segmentPath(chain: readonly { hash: Hex }[], starts: readonly number[], position: number): SegmentPath {
  let s = starts.length - 1;
  while (s > 0 && starts[s]! > position) s--;
  const start = starts[s]!, closedAt = starts[s + 1];
  const tree = new MerkleTree();
  for (let i = start; i < (closedAt ?? chain.length); i++) tree.add(chain[i]!.hash);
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
