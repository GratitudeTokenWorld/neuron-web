import { describe, it, expect } from 'vitest';
import { publishCommitment, priorityOrder, MerkleSumTree, verifySumProof } from './publish-commitment.js';

/** The publish record a `storage-commit` declares (D2). Its soundness (H-A3) is tested in sim/storage-burn.test.ts. */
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
