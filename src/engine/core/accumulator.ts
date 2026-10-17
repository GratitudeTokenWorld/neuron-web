import { hash, bytesToHex, hexToBytes, type Hex } from './hash.js';

/**
 * Per-account Merkle accumulator: each block header carries the root of its
 * chain's history, so a node holding only the head verifies any block with an
 * O(log n) inclusion proof instead of replaying the chain. RFC 6962 construction
 * (0x00 leaf / 0x01 node prefixes stop second-preimage attacks).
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

/** Stateful append-only accumulator over a single account's leaves. */
export class AccountAccumulator {
  private readonly leaves: Uint8Array[] = [];

  get size(): number {
    return this.leaves.length;
  }

  /** Append one leaf (a block's content hash). Returns the new size. */
  append(leaf: Uint8Array | Hex): number {
    this.leaves.push(toBytes(leaf));
    return this.leaves.length;
  }

  root(): Uint8Array {
    return merkleRoot(this.leaves);
  }

  rootHex(): Hex {
    return bytesToHex(this.root());
  }

  /** Root after appending `leaf`, without mutating — verify a block's claimed root before committing it. */
  rootWithHex(leaf: Uint8Array | Hex): Hex {
    return bytesToHex(merkleRoot([...this.leaves, toBytes(leaf)]));
  }

  proofHex(index: number): Hex[] {
    return merkleProof(this.leaves, index).map(bytesToHex);
  }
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
