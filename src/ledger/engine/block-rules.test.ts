import { describe, it, expect, vi } from 'vitest';
import { GENESIS_PREV, type Block } from '../../engine/core/block.js';
import { checkGenesis, checkLinkedBlock, type RuleContext } from './block-rules.js';
import { MINT } from './types.js';
import { nftTokenId } from './nft-state.js';
import { attestAt, testIdentityPolicy } from '../../engine/core/test-identity.js';
import { checkpointPolicyFrom } from '../../engine/core/checkpoint.js';

const POLICY = testIdentityPolicy();
/** An index-0 open for 'bob' carrying a valid identity quorum at t = 0. */
const openBlk = (b: Partial<Block>): Block =>
  blk({ index: 0, type: 'open', previousHash: GENESIS_PREV, balance: MINT, identityCommitment: 'c0', attestations: attestAt('bob', 'c0', 0), ...b });

const blk = (b: Partial<Block>): Block =>
  ({ accountId: 'bob', index: 1, type: 'update', hash: 'h', previousHash: 'p', shard: 0, timestamp: 0,
    balance: 100n, accumulatorRoot: '', signature: '', ...b }) as Block;
const head = blk({ index: 0, type: 'open', hash: 'head', balance: 100n });

function ctx(over: Partial<RuleContext> = {}): RuleContext {
  return {
    getBlock: () => undefined,
    nftExists: () => false,
    nftMinted: () => false,
    nftOwner: () => undefined,
    nftTransferClaimed: () => false,
    sendClaimed: () => false,
    validateStorage: () => null,
    checkpointAnchor: () => undefined,
    checkpointPolicy: () => checkpointPolicyFrom(POLICY),
    ownChain: () => ({ ownBlock: () => undefined, resolvedOnChain: () => false, isSubAccount: false, genesisType: 'open', subRevoked: () => false }),
    ...over,
  };
}

describe('checkGenesis', () => {
  it('accepts an open at the exact mint only', () => {
    expect(checkGenesis(openBlk({}), POLICY)).toBeUndefined();
    expect(checkGenesis(openBlk({ balance: MINT + 1n }), POLICY)).toBe('open must mint exactly the genesis amount');
    expect(checkGenesis(openBlk({ type: 'send' }), POLICY)).toBe('bad genesis');
    expect(checkGenesis(openBlk({ previousHash: 'x' }), POLICY)).toBe('bad genesis');
  });

  it('is the shared open rule: identity is checked too (D0)', () => {
    expect(checkGenesis(openBlk({ attestations: [] }), POLICY)).toBe('open carries no attestations');
    expect(checkGenesis(openBlk({ accountId: 'eve' }), POLICY)).toMatch(/^identity quorum failed/);
  });
});

describe('T1: time never runs backwards within a chain (D1)', () => {
  const at = (ts: number) => ({ ...head, timestamp: ts }) as Block;
  it('refuses a block dated before its parent; equal or later passes', () => {
    expect(checkLinkedBlock(blk({ timestamp: 999 }), at(1_000), ctx())).toBe('timestamp before parent');
    expect(checkLinkedBlock(blk({ timestamp: 1_000 }), at(1_000), ctx())).toBeUndefined();
    expect(checkLinkedBlock(blk({ timestamp: 1_001 }), at(1_000), ctx())).toBeUndefined();
  });

  it('refuses a timestamp no rule can compare — NaN compares false and would pass "<"', () => {
    for (const timestamp of ['abc', NaN, null, 1.5, -1, 2 ** 53, Infinity]) {
      expect(checkLinkedBlock(blk({ timestamp: timestamp as number }), at(0), ctx()))
        .toBe('timestamp must be a safe non-negative integer');
      expect(checkGenesis(openBlk({ timestamp: timestamp as number }), POLICY))
        .toBe('timestamp must be a safe non-negative integer');
    }
  });
});

describe('checkLinkedBlock — balance conservation', () => {
  it('send / receive / update arithmetic', () => {
    expect(checkLinkedBlock(blk({ type: 'send', amount: 10n, balance: 90n }), head, ctx())).toBeUndefined();
    expect(checkLinkedBlock(blk({ type: 'send', amount: 10n, balance: 95n }), head, ctx())).toBe('send balance inconsistent');
    expect(checkLinkedBlock(blk({ type: 'send', amount: 0n, balance: 100n }), head, ctx())).toBe('send amount must be positive');
    expect(checkLinkedBlock(blk({ type: 'send', amount: 200n, balance: -100n }), head, ctx())).toBe('send balance inconsistent');
    expect(checkLinkedBlock(blk({ type: 'receive', amount: 5n, balance: 110n, sourceHash: 'aa'.repeat(32) }), head, ctx())).toBe('receive balance inconsistent');
    // A receive naming no source credited on nothing at all: known-invalid, refused.
    expect(checkLinkedBlock(blk({ type: 'receive', amount: 5n, balance: 105n }), head, ctx())).toBe('receive missing source');
    expect(checkLinkedBlock(blk({ type: 'update', balance: 101n }), head, ctx())).toBe('update must preserve balance');
  });

  it('storage-settle must move balance by exactly its amount; register/deregister by none', () => {
    expect(checkLinkedBlock(blk({ type: 'storage-settle', amount: 5n, balance: 105n }), head, ctx())).toBeUndefined();
    expect(checkLinkedBlock(blk({ type: 'storage-settle', amount: 5n, balance: 999n }), head, ctx())).toBe('storage-settle balance inconsistent');
    expect(checkLinkedBlock(blk({ type: 'storage-settle', balance: 100n }), head, ctx())).toBe('storage-settle amount must be positive');
    expect(checkLinkedBlock(blk({ type: 'storage-register', balance: 1n }), head, ctx())).toBe('storage-register must preserve balance');
  });

  it('balance is checked BEFORE provider rules, which run only for storage blocks', () => {
    const validateStorage = vi.fn(() => 'provider says no');
    expect(checkLinkedBlock(blk({ type: 'storage-settle', amount: 5n, balance: 1n }), head, ctx({ validateStorage })))
      .toBe('storage-settle balance inconsistent');
    expect(validateStorage).not.toHaveBeenCalled();
    expect(checkLinkedBlock(blk({ type: 'storage-register', balance: 100n }), head, ctx({ validateStorage })))
      .toBe('provider says no');
    checkLinkedBlock(blk({ type: 'update', balance: 100n }), head, ctx({ validateStorage }));
    expect(validateStorage).toHaveBeenCalledTimes(1);
  });
});

describe('checkLinkedBlock — cross-account rules tolerate arriving first', () => {
  it('a receive whose source send is not held is accepted on its own delta', () => {
    expect(checkLinkedBlock(blk({ type: 'receive', amount: 5n, balance: 105n, sourceHash: 's' }), head, ctx())).toBeUndefined();
  });

  it('a held source send must match recipient and amount', () => {
    const src = blk({ accountId: 'alice', type: 'send', hash: 's', recipient: 'bob', amount: 5n });
    const c = ctx({ getBlock: h => (h === 's' ? src : undefined) });
    expect(checkLinkedBlock(blk({ type: 'receive', amount: 5n, balance: 105n, sourceHash: 's' }), head, c)).toBeUndefined();
    expect(checkLinkedBlock(blk({ type: 'receive', amount: 6n, balance: 106n, sourceHash: 's' }), head, c))
      .toBe('receive does not match source send');
    expect(checkLinkedBlock(blk({ accountId: 'carol', type: 'receive', amount: 5n, balance: 105n, sourceHash: 's' }), head, c))
      .toBe('receive does not match source send');
  });

  it('nft-mint uniqueness reads mint/burn records, not an owner set by an earlier receive', () => {
    const mint = blk({ accountId: 'alice', type: 'nft-mint', tokenId: 't', contentRef: 'c' });
    expect(checkLinkedBlock(mint, head, ctx({ nftOwner: () => 'bob' }))).toBeUndefined();
    expect(checkLinkedBlock(mint, head, ctx({ nftExists: () => true }))).toBe('nft tokenId already exists');
  });

  it('nft-mint over a burned, never-minted token passes only at the position its id derives from', () => {
    // A burn replayed before its mint (accountId order) left T burned with no
    // mint record; the genuine mint is the one whose (minter, index, content) hash to T.
    const t = nftTokenId('alice', 1, 'c');
    const burnedOnly = ctx({ nftExists: () => true, nftMinted: () => false });
    const genuine = blk({ accountId: 'alice', index: 1, type: 'nft-mint', tokenId: t, contentRef: 'c' });
    expect(checkLinkedBlock(genuine, head, burnedOnly)).toBeUndefined();
    // Another account, another index or other content cannot claim T.
    expect(checkLinkedBlock({ ...genuine, accountId: 'mallory' }, head, burnedOnly)).toBe('nft tokenId already exists');
    expect(checkLinkedBlock({ ...genuine, index: 2 }, head, burnedOnly)).toBe('nft tokenId already exists');
    expect(checkLinkedBlock({ ...genuine, contentRef: 'other' }, head, burnedOnly)).toBe('nft tokenId already exists');
    // Once a mint record exists, even the derived position is a duplicate.
    expect(checkLinkedBlock(genuine, head, ctx({ nftExists: () => true, nftMinted: () => true })))
      .toBe('nft tokenId already exists');
  });

  it('nft-send by a non-owner passes only if a receive already claimed it', () => {
    const send = blk({ accountId: 'alice', type: 'nft-send', hash: 'ns', tokenId: 't', recipient: 'bob' });
    const ownedByBob = ctx({ nftOwner: () => 'bob' });
    expect(checkLinkedBlock(send, head, ownedByBob)).toBe('nft-send: not the owner');
    expect(checkLinkedBlock(send, head, { ...ownedByBob, nftTransferClaimed: h => h === 'ns' })).toBeUndefined();
  });

  it('nft-receive checks the source only when held', () => {
    const recv = blk({ type: 'nft-receive', tokenId: 't', sourceHash: 'ns' });
    expect(checkLinkedBlock(recv, head, ctx())).toBeUndefined();
    const wrong = blk({ accountId: 'alice', type: 'nft-send', hash: 'ns', tokenId: 'other', recipient: 'bob' });
    expect(checkLinkedBlock(recv, head, ctx({ getBlock: () => wrong }))).toBe('nft-receive does not match source');
  });

  it('nft-burn requires current ownership (no replay tolerance)', () => {
    const burn = blk({ type: 'nft-burn', tokenId: 't' });
    expect(checkLinkedBlock(burn, head, ctx({ nftOwner: () => 'bob' }))).toBeUndefined();
    expect(checkLinkedBlock(burn, head, ctx())).toBe('nft-burn: not the owner');
  });
});
