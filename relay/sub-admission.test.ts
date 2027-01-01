import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { encodeBlock, createBlock, GENESIS_PREV } from '../src/engine/core/block.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import { getShard } from '../src/engine/core/partition.js';
import { createSubOpenBlock, delegationPayload, MAX_SUBS_PER_PARENT } from '../src/engine/core/sub-accounts.js';
import { archiveEngineBlock, clearEngineBlocks, devicesOf, engineBlockStore } from './engine-blocks.js';
import { TestChain } from './test-chains.js';

/** Sub-account genesis at the archive: delegated by an ARCHIVED attested main, depth one, ≤ 16 per main. */
describe('sub-account admission', () => {
  beforeEach(() => { clearEngineBlocks(); });
  const subOf = (parent: { pub: string; priv: string }, label = 'home') => {
    const child = generateKeyPair();
    return { child, block: createSubOpenBlock({ network: 'testnet', child, parent, label, timestamp: 2_000 }, new AccountAccumulator()) };
  };

  it('admits a delegated sub of an archived main; refuses an unknown main, a sub\'s sub, a forged delegation, the 17th', () => {
    const main = new TestChain();
    const early = subOf(main.kp);
    archiveEngineBlock(encodeBlock(early.block), 'testnet');
    expect(engineBlockStore.has(`testnet:${early.block.hash}`)).toBe(false);          // the main's open is not archived yet
    archiveEngineBlock(encodeBlock(main.blocks[0]!), 'testnet');
    archiveEngineBlock(encodeBlock(early.block), 'testnet');
    expect(engineBlockStore.has(`testnet:${early.block.hash}`)).toBe(true);
    expect(engineBlockStore.hasOpen('testnet', early.child.pub)).toBe(true);   // presence/discovery see a device
    const deep = subOf(early.child);
    archiveEngineBlock(encodeBlock(deep.block), 'testnet');
    expect(engineBlockStore.has(`testnet:${deep.block.hash}`)).toBe(false);           // depth one
    const mal = generateKeyPair(), child = generateKeyPair();
    const forged = createBlock({
      accountId: child.pub, index: 0, type: 'sub-open', previousHash: GENESIS_PREV, shard: getShard(child.pub), timestamp: 2_000, balance: 0n,
      parent: main.pub, label: 'evil', delegation: sign(delegationPayload('testnet', main.pub, child.pub, 'evil'), mal.priv),
    }, child.priv, new AccountAccumulator());
    archiveEngineBlock(encodeBlock(forged), 'testnet');
    expect(engineBlockStore.has(`testnet:${forged.hash}`)).toBe(false);
    for (let i = 1; i < MAX_SUBS_PER_PARENT; i++) archiveEngineBlock(encodeBlock(subOf(main.kp, `d${i}`).block), 'testnet');
    const over = subOf(main.kp, 'one-too-many');
    archiveEngineBlock(encodeBlock(over.block), 'testnet');
    expect(engineBlockStore.has(`testnet:${over.block.hash}`)).toBe(false);
    // Its owner may have added one elsewhere: told which there are, and nobody else's.
    expect(devicesOf('testnet', main.pub)).toHaveLength(MAX_SUBS_PER_PARENT);
    expect(devicesOf('testnet', main.pub)).toContain(early.child.pub);
    expect(devicesOf('testnet', early.child.pub)).toEqual([]);
    expect(devicesOf('mainnet', main.pub)).toEqual([]);
  });
});
