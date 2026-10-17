import { describe, it, expect } from 'vitest';
import type { Block } from '../../engine/core/block.js';
import { NftState, deriveNftOwner, nftTokenId } from './nft-state.js';

// NftState verifies nothing (addBlock does), so shape-only blocks suffice.
const blk = (b: Partial<Block> & Pick<Block, 'accountId' | 'index' | 'type' | 'hash'>): Block =>
  ({ previousHash: '', shard: 0, timestamp: 0, balance: 0n, accumulatorRoot: '', signature: '', ...b }) as Block;

const T = 'tok';
const A = 'alice', B = 'bob';
// A mints, sends to B; B receives, sends back; A receives. Each chain is index-ordered.
const aMint = blk({ accountId: A, index: 1, type: 'nft-mint', hash: 'a1', tokenId: T, contentRef: 'cid' });
const aSend = blk({ accountId: A, index: 2, type: 'nft-send', hash: 'a2', tokenId: T, recipient: B });
const bRecv = blk({ accountId: B, index: 1, type: 'nft-receive', hash: 'b1', tokenId: T, sourceHash: 'a2' });
const bSend = blk({ accountId: B, index: 2, type: 'nft-send', hash: 'b2', tokenId: T, recipient: A });
const aRecv = blk({ accountId: A, index: 3, type: 'nft-receive', hash: 'a3', tokenId: T, sourceHash: 'b2' });

function apply(s: NftState, b: Block): void {
  if (b.type === 'nft-mint') s.applyMint(b);
  else if (b.type === 'nft-send') s.applySend(b);
  else if (b.type === 'nft-receive') s.applyReceive(b);
  else if (b.type === 'nft-burn') s.applyBurn(b);
}

/** Every interleaving of two sequences that keeps each one's own order. */
function interleavings<X>(a: X[], b: X[]): X[][] {
  if (!a.length) return [b];
  if (!b.length) return [a];
  return [
    ...interleavings(a.slice(1), b).map(r => [a[0]!, ...r]),
    ...interleavings(a, b.slice(1)).map(r => [b[0]!, ...r]),
  ];
}

describe('deriveNftOwner', () => {
  const m = (e: [string, boolean][]) => new Map(e.map(([id, holds], i) => [id, { index: i, holds }]));
  it('single holder wins, none clears', () => {
    expect(deriveNftOwner(m([[A, false], [B, true]]), A)).toBe(B);
    expect(deriveNftOwner(m([[A, false], [B, false]]), A)).toBeUndefined();
  });
  it('two holders mid-replay keep the incumbent, else take the last', () => {
    expect(deriveNftOwner(m([[A, true], [B, true]]), A)).toBe(A);
    expect(deriveNftOwner(m([[A, true], [B, true]]), undefined)).toBe(B);
    expect(deriveNftOwner(m([[A, true], [B, true]]), 'carol')).toBe(B);
  });
});

describe('NftState — per-token custody, never last-write-wins', () => {
  it('round trip A→B→A ends with A in every cross-account replay order', () => {
    const orders = interleavings([aMint, aSend, aRecv], [bRecv, bSend]);
    expect(orders.length).toBe(10);
    for (const order of orders) {
      const s = new NftState();
      for (const b of order) apply(s, b);
      expect(s.owner.get(T), order.map(b => b.hash).join(',')).toBe(A);
      expect(s.ownedBy(B)).toHaveLength(0);
      expect(s.unclaimed.size).toBe(0);
    }
  });

  it("B's older receive replayed LAST does not hand the token back", () => {
    const s = new NftState();
    for (const b of [aMint, aSend, bSend, aRecv, bRecv]) apply(s, b);
    expect(s.owner.get(T)).toBe(A);
  });

  it('without the return send, the ambiguity is visible (why the node persists it)', () => {
    const s = new NftState();
    for (const b of [bRecv, aMint, aSend, aRecv]) apply(s, b);
    expect(s.custody.get(T)!.get(B)).toEqual({ index: 1, holds: true });
    apply(s, bSend);
    expect(s.owner.get(T)).toBe(A);
  });

  it('a stale or re-delivered block never rewinds an account\'s custody', () => {
    const s = new NftState();
    for (const b of [aMint, aSend]) apply(s, b);
    s.recordCustody(T, A, 1, true);   // re-delivered mint position
    s.recordCustody(T, A, 2, true);   // same index, different claim
    expect(s.custody.get(T)!.get(A)).toEqual({ index: 2, holds: false });
    expect(s.owner.has(T)).toBe(false);
  });

  it('a send replayed after its receive is not re-offered as unclaimed', () => {
    const s = new NftState();
    apply(s, aMint);
    apply(s, bRecv);
    apply(s, aSend);
    expect(s.unclaimed.has('a2')).toBe(false);
    expect(s.unclaimedFor(B)).toHaveLength(0);
    expect(s.owner.get(T)).toBe(B);
  });

  it('burn clears ownership, and no later receive resurrects it', () => {
    const s = new NftState();
    apply(s, aMint);
    apply(s, blk({ accountId: A, index: 2, type: 'nft-burn', hash: 'a2b', tokenId: T }));
    expect(s.owner.has(T)).toBe(false);
    expect(s.burned.has(T)).toBe(true);
    apply(s, blk({ accountId: B, index: 5, type: 'nft-receive', hash: 'bx', tokenId: T, sourceHash: 'zz' }));
    expect(s.owner.has(T)).toBe(false);
  });

  it('a mint record installed by proof assigns no owner and is first-write', () => {
    const s = new NftState();
    s.setInfoIfAbsent(T, { minter: A, contentRef: 'cid', meta: {} });
    s.setInfoIfAbsent(T, { minter: B, contentRef: 'other', meta: {} });
    expect(s.info.get(T)!.minter).toBe(A);
    expect(s.owner.has(T)).toBe(false);
  });

  it('applies report false on a block missing its fields', () => {
    const s = new NftState();
    expect(s.applyMint(blk({ accountId: A, index: 1, type: 'nft-mint', hash: 'x', tokenId: T }))).toBe(false);
    expect(s.applySend(blk({ accountId: A, index: 1, type: 'nft-send', hash: 'y', tokenId: T }))).toBe(false);
    expect(s.info.size + s.custody.size + s.unclaimed.size).toBe(0);
  });

  it('voidFrom drops only the frozen account\'s transfers', () => {
    const s = new NftState();
    s.unclaimed.set('h1', { tokenId: 't1', fromPub: A, toPub: B });
    s.unclaimed.set('h2', { tokenId: 't2', fromPub: B, toPub: A });
    s.voidFrom(A);
    expect([...s.unclaimed.keys()]).toEqual(['h2']);
  });

  it('token id is deterministic per (minter, index, content)', () => {
    expect(nftTokenId(A, 1, 'c')).toBe(nftTokenId(A, 1, 'c'));
    expect(nftTokenId(A, 1, 'c')).not.toBe(nftTokenId(A, 2, 'c'));
    expect(nftTokenId(A, 1, 'c')).not.toBe(nftTokenId(B, 1, 'c'));
  });
});
