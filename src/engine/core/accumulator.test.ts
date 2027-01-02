import { describe, it, expect } from 'vitest';
import { AccountAccumulator, LogTree, MerkleTree, merkleProof, merkleRoot, segmentPath, segmentStarts, verifyInclusion, type ChainLeaf } from './accumulator.js';
import { hash, bytesToHex } from './hash.js';

function leaf(i: number): Uint8Array {
  return hash(new Uint8Array([i & 0xff, (i >> 8) & 0xff, (i >> 16) & 0xff]));
}

describe('MerkleTree', () => {
  it('inclusion proofs verify for every index across many tree sizes', () => {
    for (let size = 1; size <= 33; size++) {
      const acc = new MerkleTree();
      const leaves: Uint8Array[] = [];
      for (let i = 0; i < size; i++) {
        const l = leaf(i);
        leaves.push(l);
        acc.add(l);
      }
      const root = acc.rootHex();
      for (let idx = 0; idx < size; idx++) {
        const proof = acc.proofHex(idx);
        expect(verifyInclusion(root, leaves[idx]!, idx, size, proof)).toBe(true);
        // wrong leaf must fail
        expect(verifyInclusion(root, leaf(9999), idx, size, proof)).toBe(false);
        // wrong index must fail
        if (size > 1) {
          expect(verifyInclusion(root, leaves[idx]!, (idx + 1) % size, size, proof)).toBe(false);
        }
      }
    }
  });

  it('produces a deterministic, order-sensitive root', () => {
    const a = new MerkleTree();
    a.add(leaf(1));
    a.add(leaf(2));
    const b = new MerkleTree();
    b.add(leaf(1));
    b.add(leaf(2));
    const c = new MerkleTree();
    c.add(leaf(2));
    c.add(leaf(1));
    expect(a.rootHex()).toBe(b.rootHex());
    expect(a.rootHex()).not.toBe(c.rootHex());
  });

  it('changes the root on every append', () => {
    const acc = new MerkleTree();
    acc.add(leaf(1));
    const r1 = acc.rootHex();
    acc.add(leaf(2));
    expect(acc.rootHex()).not.toBe(r1);
    expect(acc.size).toBe(2);
  });

  it('rejects a proof against the wrong root', () => {
    const acc = new MerkleTree();
    for (let i = 0; i < 8; i++) acc.add(leaf(i));
    const proof = acc.proofHex(3);
    const wrongRoot = '00'.repeat(32);
    expect(verifyInclusion(wrongRoot, leaf(3), 3, 8, proof)).toBe(false);
  });
});

describe('LogTree — the tree that runs, held to the reference', () => {
  it('has the same root, next root and paths at every size', () => {
    const t = new LogTree(), all: Uint8Array[] = [];
    for (let n = 0; n <= 300; n++) {
      expect(bytesToHex(t.root())).toBe(bytesToHex(merkleRoot(all)));
      if (n > 0 && (n < 40 || n % 37 === 0)) for (let i = 0; i < n; i++) expect(t.prove(i).map(bytesToHex)).toEqual(merkleProof(all, i).map(bytesToHex));
      const next = leaf(n), before = bytesToHex(t.rootAfter(next));
      expect(t.size).toBe(n);   // asking changes nothing
      t.append(next); all.push(next);
      expect(before).toBe(bytesToHex(merkleRoot(all)));
    }
  });

  it('checks a block on a long segment without walking it', () => {
    const acc = new AccountAccumulator();
    for (let i = 0; i < 16_384; i++) acc.append({ hash: bytesToHex(leaf(i)), type: 'send', timestamp: 0 });
    const t0 = performance.now();
    for (let i = 0; i < 300; i++) acc.rootWith({ hash: bytesToHex(leaf(20_000 + i)), type: 'send', timestamp: 0 });
    // All hashes again each time: 300 × tens of ms (chain-retention.test.ts, H-R4).
    expect(performance.now() - t0).toBeLessThan(2_000);
  });
});

describe('AccountAccumulator — segments', () => {
  const PERIOD = 100;
  // open@0; cp@50 permanent (the first ever); cp@150 permanent (period 1); cp@160 same period; cp@250 permanent (period 2); a send dated like a period is no boundary.
  const chain: ChainLeaf[] = ([['open', 0], ['send', 10], ['checkpoint', 50], ['checkpoint', 150], ['send', 155], ['checkpoint', 160], ['send', 240], ['checkpoint', 250], ['send', 251]] as const)
    .map(([type, timestamp], i) => ({ hash: bytesToHex(leaf(i)), type, timestamp }));

  it('restarts at each permanent checkpoint and nowhere else, and starting from one gives the same roots', () => {
    const acc = new AccountAccumulator(PERIOD);
    const roots = chain.map(b => { const want = acc.rootWith(b); acc.append(b); expect(acc.rootHex()).toBe(want); return want; });
    expect(segmentStarts(chain, PERIOD)).toEqual([0, 2, 3, 7]);
    expect(acc.start).toBe(7);
    for (const at of [2, 3, 7]) {
      const late = AccountAccumulator.from({ ...chain[at]!, index: at }, 0, PERIOD);
      expect(late.rootHex()).toBe(roots[at]);
      for (const b of chain.slice(at + 1)) late.append(b);
      expect([late.start, late.rootHex()]).toEqual([acc.start, acc.rootHex()]);
    }
  });

  it('every block is provable in its segment, and nothing else is', () => {
    const starts = segmentStarts(chain, PERIOD);
    const roots = new AccountAccumulator(PERIOD);
    const at = chain.map(b => { roots.append(b); return roots.rootHex(); });
    chain.forEach((b, i) => {
      const { start, proof, closedAt } = segmentPath(chain, starts, i);
      const end = (closedAt ?? chain.length) - 1;
      expect(verifyInclusion(at[end]!, b.hash, i - start, end - start + 1, proof)).toBe(true);
      // Whatever a prover says the segment start is, only a member's hash fits.
      const outsider = bytesToHex(leaf(99));
      for (let from = 0; from <= i; from++) expect(verifyInclusion(at[end]!, outsider, i - from, end - from + 1, proof)).toBe(false);
    });
  });
});
