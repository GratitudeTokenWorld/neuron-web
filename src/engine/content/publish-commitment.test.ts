import { describe, it, expect } from 'vitest';
import { publishCommitment, priorityOrder, MerkleSumTree, verifySumProof } from './publish-commitment.js';
import { GB_BYTES as GB } from './storage-price.js';
import { hashHex, utf8ToBytes } from '../core/hash.js';

const syntheticCid = (i: number) => hashHex(utf8ToBytes(`cid-${i}`));

/** The publish record a `storage-commit` declares (D2). */
describe('publishCommitment', () => {
  const files = [
    { cid: 'bbb', sizeBytes: 200, timestamp: 2 },
    { cid: 'aaa', sizeBytes: 100, timestamp: 3 },
    { cid: 'ccc', sizeBytes: 300, timestamp: 1 },
  ];

  it('orders by publish time, oldest first, so a new upload never displaces an older file from the free prefix', () => {
    expect(priorityOrder(files).map(f => f.cid)).toEqual(['ccc', 'bbb', 'aaa']);
  });

  it('does not depend on the order the client happens to hold them in', () => {
    expect(publishCommitment(files)).toEqual(publishCommitment([files[2]!, files[0]!, files[1]!]));
  });

  it('declares the total and the count, and the root commits to both', () => {
    const c = publishCommitment(files);
    expect(c.storedBytes).toBe(600);
    expect(c.fileCount).toBe(3);
    expect(c.publishRoot).toMatch(/^[0-9a-f]{64}$/);
    expect(publishCommitment([...files, { cid: 'ddd', sizeBytes: 1, timestamp: 9 }]).publishRoot).not.toBe(c.publishRoot);
  });

  it('every file is provable against the declared root and total', () => {
    const ordered = priorityOrder(files);
    const tree = new MerkleSumTree(ordered);
    const c = publishCommitment(files);
    ordered.forEach((f, i) => {
      expect(verifySumProof({ root: c.publishRoot, total: c.storedBytes, leaf: f, proof: tree.proof(i) })).not.toBeNull();
    });
  });

  it('an empty record is a stable commitment to nothing', () => {
    expect(publishCommitment([])).toEqual({ ...publishCommitment([]), storedBytes: 0, fileCount: 0 });
  });
});

describe('the sum tree binds the declared total (H-A3)', () => {
  const files = Array.from({ length: 37 }, (_, i) => ({ cid: syntheticCid(i), sizeBytes: (i + 1) * 100 * 1024 * 1024 }));
  const tree = new MerkleSumTree(files);
  const total = files.reduce((s, f) => s + f.sizeBytes, 0);

  it('every honest proof verifies and yields the cumulative offset', () => {
    let offset = 0;
    files.forEach((f, i) => {
      const v = verifySumProof({ root: tree.root.hash, total, leaf: f, proof: tree.proof(i) });
      expect(v).not.toBeNull();
      expect(v!.offset).toBe(offset);
      offset += f.sizeBytes;
    });
  });

  it('under-declaring the total makes EVERY proof fail — no custody at all', () => {
    for (let i = 0; i < files.length; i++) {
      expect(verifySumProof({ root: tree.root.hash, total: total - 1, leaf: files[i]!, proof: tree.proof(i) })).toBeNull();
    }
  });

  it('a forged tree cannot hide a big leaf behind a small total', () => {
    // Attacker commits (root, 1 GB) and wants custody of a 40 GB file. The
    // only free parameters are sibling sums; lowering one changes the root.
    const big = { cid: syntheticCid(999), sizeBytes: 40 * GB };
    const small = { cid: syntheticCid(998), sizeBytes: 1 };
    const t = new MerkleSumTree([big, small]);
    const proof = t.proof(0);
    const forged = proof.map(s => ({ ...s, sum: 0 }));
    expect(verifySumProof({ root: t.root.hash, total: GB, leaf: big, proof })).toBeNull();
    expect(verifySumProof({ root: t.root.hash, total: GB, leaf: big, proof: forged })).toBeNull();
    expect(verifySumProof({ root: t.root.hash, total: 40 * GB + 1, leaf: big, proof })).not.toBeNull();
  });

  it('proofs for disjoint leaves never sum past the committed total', () => {
    const picked = [0, 5, 17, 36];
    const sum = picked.reduce((s, i) => {
      const v = verifySumProof({ root: tree.root.hash, total, leaf: files[i]!, proof: tree.proof(i) });
      expect(v).not.toBeNull();
      return s + files[i]!.sizeBytes;
    }, 0);
    expect(sum).toBeLessThanOrEqual(total);
  });
});
