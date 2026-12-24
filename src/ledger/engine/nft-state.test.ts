import { describe, it, expect } from 'vitest';
import type { Block } from '../../engine/core/block.js';
import { NftState, nftTokenId } from './nft-state.js';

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

/** The state plus the held set the ledger would answer from. */
function state(frozen: string[] = []) {
  const held = new Map<string, Block>();
  const baked = new Set<string>();
  const known = new Map<string, Block>();
  const s = new NftState({
    getBlock: h => held.get(h) ?? known.get(h), isHeld: b => held.has(b.hash), isFrozen: id => frozen.includes(id),
    isBaked: (id, i) => baked.has(`${id}:${i}`),
  });
  const apply = (...blocks: Block[]) => {
    for (const b of blocks) {
      held.set(b.hash, b);
      if (b.type === 'nft-mint') s.applyMint(b);
      else if (b.type === 'nft-receive') s.applyReceive(b);
      else s.applyDeparture(b);
    }
  };
  const prove = (b: Block) => { known.set(b.hash, b); s.noteProven(b); };
  const bake = (id: string, i: number) => { baked.add(`${id}:${i}`); s.recheckAccount(id); };
  return { s, apply, prove, bake };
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

describe('NftState — custody is shown, never last-write-wins', () => {
  it('round trip A→B→A ends with A in every cross-account replay order', () => {
    const orders = interleavings([aMint, aSend, aRecv], [bRecv, bSend]);
    expect(orders.length).toBe(10);
    for (const order of orders) {
      const { s, apply } = state();
      apply(...order);
      expect(s.owner.get(T), order.map(b => b.hash).join(',')).toBe(A);
      expect(s.ownedBy(A)).toHaveLength(1);
      expect(s.ownedBy(B)).toHaveLength(0);
      expect(s.unclaimed.size).toBe(0);
      expect(s.pendingIndices(A, 9)).toEqual([]);
    }
  });

  it('a receive whose send is not held is pending, not owned — and its own send and burn have no effect', () => {
    const { s, apply } = state();
    apply(bRecv, bSend);
    expect(s.owner.has(T)).toBe(false);
    expect(s.unclaimed.size).toBe(0);
    const burnt = state();
    burnt.apply(bRecv, blk({ accountId: B, index: 2, type: 'nft-burn', hash: 'bb', tokenId: T }));
    expect(burnt.s.burned.has(T)).toBe(false);
    burnt.apply(aMint);
    expect(burnt.s.owner.get(T)).toBe(A);
    burnt.apply(aSend);                               // the transfer was real after all: the burn takes effect
    expect(burnt.s.burned.has(T)).toBe(true);
    expect(burnt.s.owner.has(T)).toBe(false);
  });

  it('a send proven without its chain gives custody, and tells a stale held chain that it gave the token up', () => {
    const { s, apply, prove } = state();
    apply(bRecv, bSend, aMint, aSend, aRecv);
    const alone = state();                            // bob's chain held only up to his receive
    alone.apply(aMint, aSend, bRecv);
    alone.apply(aRecv);
    expect(alone.s.owner.get(T)).toBe(B);
    alone.prove(bSend);
    expect(alone.s.owner.get(T)).toBe(A);
    prove(bSend);                                     // proving what is held changes nothing
    expect(s.owner.get(T)).toBe(A);
  });

  it('two chains that both look like holders: the minter yields, any other tie names nobody', () => {
    const { s, apply, bake } = state();
    apply(aMint, bRecv);
    expect(s.owner.get(T)).toBe(A);
    bake(B, 1);                                       // bob's checkpoint vouches; alice's send is not held here
    expect(s.owner.get(T)).toBe(B);
    apply(blk({ accountId: 'carol', index: 1, type: 'nft-receive', hash: 'c1', tokenId: T, sourceHash: 'x' }));
    bake('carol', 1);
    expect(s.owner.has(T)).toBe(false);
  });

  it('a frozen sender\'s transfer shows nothing and is not offered', () => {
    const { s, apply } = state([A]);
    apply(aMint, aSend, bRecv);
    expect(s.isPending('b1')).toBe(true);
    expect(s.unclaimed.size).toBe(0);
  });

  it('a send replayed after its receive is not re-offered as unclaimed', () => {
    const { s, apply } = state();
    apply(aMint, bRecv, aSend);
    expect(s.unclaimedFor(B)).toHaveLength(0);
    expect(s.owner.get(T)).toBe(B);
  });

  it('burn clears ownership, and no later receive resurrects it', () => {
    const { s, apply } = state();
    apply(aMint, blk({ accountId: A, index: 2, type: 'nft-burn', hash: 'a2b', tokenId: T }));
    expect(s.burned.has(T)).toBe(true);
    apply(blk({ accountId: B, index: 5, type: 'nft-receive', hash: 'bx', tokenId: T, sourceHash: 'zz' }));
    expect(s.owner.has(T)).toBe(false);
    expect(s.pendingFor(B)).toEqual([]);
  });

  it('a mint record installed by proof assigns no owner and is first-write', () => {
    const { s } = state();
    s.setInfoIfAbsent(T, { minter: A, contentRef: 'cid', meta: {} });
    s.setInfoIfAbsent(T, { minter: B, contentRef: 'other', meta: {} });
    expect(s.info.get(T)!.minter).toBe(A);
    expect(s.owner.has(T)).toBe(false);
  });

  it('a purged chain leaves nothing behind, and re-applying it rebuilds the same state', () => {
    const { s, apply } = state();
    apply(aMint, aSend);
    s.forgetAccount(A);
    expect(s.unclaimed.size).toBe(0);
    apply(aMint, aSend);
    expect(s.unclaimedFor(B)).toHaveLength(1);
    apply(bRecv);
    s.forgetAccount(B);
    expect(s.owner.has(T)).toBe(false);
    expect(s.claimants('a2')).toEqual([]);
    apply(bRecv);
    expect(s.owner.get(T)).toBe(B);
  });

  it('voidFrom drops only the frozen account\'s transfers', () => {
    const { s } = state();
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
