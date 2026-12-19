import './test-data-dir.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { generateKeyPair } from '../src/engine/core/keys.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { createBlock, createOpenBlock, encodeBlock } from '../src/engine/core/block.js';
import type { Block } from '../src/engine/core/block.js';
import { deriveCommitment } from '../src/engine/core/identity.js';
import { bytesToHex } from '../src/engine/core/hash.js';
import { promises as fsp } from 'fs';
import {
  archiveEngineBlock, clearEngineBlocks, engineBlockStore, loadEngineBlocks, setConflictPublisher,
  releaseDeferredEngineBlocks, deferredEngineBlockCount, saveEngineBlocks,
} from './engine-blocks.js';
import { MAX_FUTURE_SKEW_MS } from '../src/engine/core/timestamps.js';
import { ENGINE_BLOCKS_FILE } from './config.js';
import { TestChain } from './test-chains.js';
import type { EngineRow } from './engine-blocks.js';
import { EngineRowStore } from './engine-row-store.js';
import {
  buildHeadProof, buildTokenProof, deltaRows, findPendingSends, highestIndex, isContiguous,
} from './block-queries.js';
import { pendingFaceUses } from './face-slots.js';
import { attestAt } from '../src/engine/core/test-identity.js';

const hex = (b: Block) => bytesToHex(encodeBlock(b));

/** A real, signed chain: open → send(s), with the accumulator each block commits to. */
function chain(sendsTo: string[] = []) {
  const kp = generateKeyPair();
  const attester = generateKeyPair();
  const commitment = deriveCommitment(kp.pub.slice(0, 16), kp.pub);
  const acc = new AccountAccumulator();
  const open = createOpenBlock(
    { accountId: kp.pub, identityCommitment: commitment, attestations: attestAt(kp.pub, commitment, 1_000), timestamp: 1_000 },
    kp.priv, acc,
  );
  const blocks: Block[] = [open];
  for (const recipient of sendsTo) {
    const prev = blocks[blocks.length - 1];
    blocks.push(createBlock({
      accountId: kp.pub, index: blocks.length, type: 'send', previousHash: prev.hash, shard: open.shard,
      timestamp: 1_000 + blocks.length, balance: prev.balance - 1n, recipient, amount: 1n,
    }, kp.priv, acc));
  }
  return { kp, blocks, acc };
}

/** A second, different block at `index`, forking the chain there. */
function forkAt(c: ReturnType<typeof chain>, index: number, timestamp = 9_999) {
  const prev = c.blocks[index - 1];
  const acc = new AccountAccumulator();
  for (let i = 0; i < index; i++) acc.append(c.blocks[i].hash);
  return createBlock({
    accountId: c.kp.pub, index, type: 'send', previousHash: prev.hash, shard: prev.shard,
    timestamp, balance: prev.balance - 2n, recipient: '02' + '11'.repeat(32), amount: 2n,
  }, c.kp.priv, acc);
}

const conflicts: Array<{ network: string; shard: number; a: string; b: string }> = [];
beforeEach(() => {
  clearEngineBlocks();
  pendingFaceUses.clear();
  conflicts.length = 0;
  setConflictPublisher((network, shard, a, b) => { conflicts.push({ network, shard, a, b }); });
});

describe('archiveEngineBlock', () => {
  it('stores a verified block with its denormalized fields', () => {
    const c = chain(['02' + 'aa'.repeat(32)]);
    for (const b of c.blocks) archiveEngineBlock(hex(b), 'testnet');
    expect(engineBlockStore.size).toBe(2);
    expect(engineBlockStore.get(c.blocks[1].hash)).toMatchObject({
      accountId: c.kp.pub, index: 1, type: 'send', recipient: '02' + 'aa'.repeat(32), network: 'testnet',
    });
  });

  it('drops garbage, a tampered block and a duplicate', () => {
    const c = chain();
    archiveEngineBlock('', 'testnet');
    archiveEngineBlock('zz', 'testnet');
    archiveEngineBlock(hex({ ...c.blocks[0], balance: c.blocks[0].balance + 1n }), 'testnet');
    expect(engineBlockStore.size).toBe(0);
    archiveEngineBlock(hex(c.blocks[0]), 'testnet');
    archiveEngineBlock(hex(c.blocks[0]), 'testnet');
    expect(engineBlockStore.size).toBe(1);
  });

  it('admits an open only if it passes the shared open rule for the network it is filed under (D0)', () => {
    const kp = generateKeyPair();
    const c = deriveCommitment('n#0', kp.pub);
    const bare = createOpenBlock({ accountId: kp.pub, identityCommitment: c, attestations: [], timestamp: 1_000 }, kp.priv, new AccountAccumulator());
    archiveEngineBlock(hex(bare), 'testnet');
    const untrusted = createOpenBlock({ accountId: kp.pub, identityCommitment: c, attestations: attestAt(kp.pub, c, 1_000, { attesters: [generateKeyPair(), generateKeyPair()] }), timestamp: 1_000 }, kp.priv, new AccountAccumulator());
    archiveEngineBlock(hex(untrusted), 'testnet');
    const honest = chain().blocks[0]!;
    archiveEngineBlock(hex(honest), 'mainnet');           // attested for testnet
    expect(engineBlockStore.size).toBe(0);
    archiveEngineBlock(hex(honest), 'testnet');
    expect(engineBlockStore.has(honest.hash)).toBe(true);
  });

  it('drops an unattested open from the archive file on load', async () => {
    const kp = generateKeyPair();
    const bare = createOpenBlock({ accountId: kp.pub, identityCommitment: 'c', attestations: [], timestamp: 1_000 }, kp.priv, new AccountAccumulator());
    const good = chain().blocks[0]!;
    const row = (b: Block) => ({ hash: b.hash, accountId: b.accountId, index: 0, shard: b.shard, network: 'testnet', blockHex: hex(b), type: 'open' });
    await fsp.writeFile(ENGINE_BLOCKS_FILE, JSON.stringify([row(bare), row(good)]));
    await loadEngineBlocks();
    expect(engineBlockStore.has(good.hash)).toBe(true);
    expect(engineBlockStore.has(bare.hash)).toBe(false);
  });

  it('makes a provisional face slot permanent when the account\'s OPEN block lands', () => {
    const c = chain(['02' + 'aa'.repeat(32)]);
    pendingFaceUses.set(c.kp.pub, { nid: 'n', username: 'u', at: 0, network: 'testnet' });
    archiveEngineBlock(hex(c.blocks[1]), 'testnet');   // a send does not
    expect(pendingFaceUses.has(c.kp.pub)).toBe(true);
    archiveEngineBlock(hex(c.blocks[0]), 'testnet');
    expect(pendingFaceUses.has(c.kp.pub)).toBe(false);
  });

  it('publishes fork evidence ONCE per forked height, with both siblings', () => {
    const c = chain(['02' + 'aa'.repeat(32)]);
    for (const b of c.blocks) archiveEngineBlock(hex(b), 'testnet');
    const fork1 = forkAt(c, 1);
    archiveEngineBlock(hex(fork1), 'testnet');
    expect(conflicts).toEqual([{ network: 'testnet', shard: c.blocks[1].shard, a: hex(c.blocks[1]), b: hex(fork1) }]);
    // A third sibling at the same height: archived, but no second publish.
    const fork2 = forkAt(c, 1, 12_345);
    archiveEngineBlock(hex(fork2), 'testnet');
    expect(conflicts.length).toBe(1);
    expect(engineBlockStore.size).toBe(4);
  });

  it('refuses a validly signed block whose index or timestamp is not a number it can file', () => {
    // The signature covers whatever JSON its signer chose — `{"toString":1}`
    // verifies, then throws on every comparison the indexes make.
    const evil = new TestChain();
    const badIndex = evil.append('send', { recipient: '02' + '11'.repeat(32), amount: 1n, index: JSON.parse('{"toString":1}') });
    const badTime = new TestChain().append('send', { recipient: '02' + '11'.repeat(32), amount: 1n, timestamp: 'x' as unknown as number });
    const honest = chain(['02' + 'aa'.repeat(32)]);
    expect(() => archiveEngineBlock(hex(badIndex), 'testnet')).not.toThrow();
    archiveEngineBlock(hex(badTime), 'testnet');
    expect(engineBlockStore.has(badIndex.hash)).toBe(false);
    expect(engineBlockStore.has(badTime.hash)).toBe(false);
    for (const b of honest.blocks) archiveEngineBlock(hex(b), 'testnet');
    expect(engineBlockStore.chain('testnet', honest.kp.pub)).toHaveLength(2);
  });

  it('one ill-formed row in the saved archive is dropped on load — every row after it still loads', async () => {
    const evil = new TestChain();
    const poison = evil.append('send', { recipient: '02' + '11'.repeat(32), amount: 1n, index: JSON.parse('{"toString":1}') });
    const honest = chain(['02' + 'aa'.repeat(32)]);
    const rowOf = (b: Block): EngineRow => ({
      hash: b.hash, accountId: b.accountId, index: b.index, shard: b.shard, network: 'testnet',
      blockHex: hex(b), type: b.type, recipient: b.recipient, tokenId: b.tokenId,
    });
    // As a pre-fix relay persisted it: the poison row archived BEFORE the honest chain.
    await fsp.writeFile(ENGINE_BLOCKS_FILE, JSON.stringify([...evil.blocks, ...honest.blocks].map(rowOf)));
    await loadEngineBlocks();
    expect(engineBlockStore.has(poison.hash)).toBe(false);
    expect(engineBlockStore.chain('testnet', honest.kp.pub)).toHaveLength(2);
    expect(engineBlockStore.size).toBe(3);   // evil's open, and the honest chain
  });

  it('the row store files a row it cannot index by position without throwing, and leaves nothing behind it', () => {
    const store = new EngineRowStore();
    const poison = new TestChain().append('storage-deregister', { storage: {}, index: JSON.parse('{"toString":1}') });
    const row: EngineRow = {
      hash: poison.hash, accountId: poison.accountId, index: poison.index, shard: poison.shard, network: 'testnet',
      blockHex: hex(poison), type: poison.type,
    };
    expect(() => store.set(row.hash, row)).not.toThrow();
    expect(store.chain('testnet', poison.accountId)).toEqual([]);
    store.delete(row.hash);
    expect(store.indexEntries).toBe(0);
  });

  it('does not treat the same height on another network as a fork', () => {
    const c = chain(['02' + 'aa'.repeat(32)]);
    archiveEngineBlock(hex(c.blocks[1]), 'testnet');
    archiveEngineBlock(hex(forkAt(c, 1)), 'mainnet');
    expect(conflicts).toEqual([]);
  });
});

describe('block queries', () => {
  const rows = () => engineBlockStore;

  it('head-proof: serves a contiguous chain that contains the send', () => {
    const recipient = '02' + 'aa'.repeat(32);
    const c = chain([recipient, recipient]);
    for (const b of c.blocks) archiveEngineBlock(hex(b), 'testnet');
    const p = buildHeadProof(rows(), 'testnet', c.kp.pub, c.blocks[1].hash);
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.body.openHex).toBe(hex(c.blocks[0]));
      expect(p.body.headHex).toBe(hex(c.blocks[2]));
      expect(p.body.sendHex).toBe(hex(c.blocks[1]));
      expect(p.body.prevHex).toBe(hex(c.blocks[0]));   // D15: the parent the arithmetic is checked against
    }
  });

  it('head-proof: refuses a gappy chain (haveIndex −1) or an unknown send (haveIndex = our head)', () => {
    const r = '02' + 'aa'.repeat(32);
    const c = chain([r, r]);
    archiveEngineBlock(hex(c.blocks[0]), 'testnet');
    archiveEngineBlock(hex(c.blocks[2]), 'testnet');   // index 1 missing
    expect(buildHeadProof(rows(), 'testnet', c.kp.pub, c.blocks[2].hash)).toEqual({ ok: false, haveIndex: -1 });
    archiveEngineBlock(hex(c.blocks[1]), 'testnet');
    expect(buildHeadProof(rows(), 'testnet', c.kp.pub, 'f'.repeat(64))).toEqual({ ok: false, haveIndex: 2 });
    expect(buildHeadProof(rows(), 'mainnet', c.kp.pub, c.blocks[1].hash)).toEqual({ ok: false, haveIndex: -1 });
  });

  it('pending-sends: lists sends addressed to pub, and the asker\'s own head', () => {
    const me = chain();
    const sender = chain([me.kp.pub, '02' + 'bb'.repeat(32), me.kp.pub]);
    for (const b of [...me.blocks, ...sender.blocks]) archiveEngineBlock(hex(b), 'testnet');
    const { headIndex, sends } = findPendingSends(rows(), 'testnet', me.kp.pub);
    expect(headIndex).toBe(0);
    expect(sends.map(s => s.blockHash).sort()).toEqual([sender.blocks[1].hash, sender.blocks[3].hash].sort());
    expect(sends.every(s => s.sender === sender.kp.pub && s.type === 'send')).toBe(true);
  });

  it('pending-sends: a row that predates the denormalized fields is decoded once, when indexed, and the store marked dirty', () => {
    const me = chain();
    const sender = chain([me.kp.pub]);
    const b = sender.blocks[1];
    const legacy: EngineRow = { hash: b.hash, accountId: b.accountId, index: b.index, shard: b.shard, network: 'testnet', blockHex: hex(b) };
    let dirty = 0;
    const store = new EngineRowStore(() => { dirty++; });
    store.set(b.hash, legacy);
    expect(legacy.type).toBe('send');
    expect(dirty).toBe(1);
    expect(findPendingSends(store, 'testnet', me.kp.pub).sends.length).toBe(1);
    findPendingSends(store, 'testnet', me.kp.pub);
    expect(dirty).toBe(1);
  });

  it('token: no mint known → null', () => {
    const c = chain();
    archiveEngineBlock(hex(c.blocks[0]), 'testnet');
    expect(buildTokenProof(engineBlockStore, 'testnet', 'f'.repeat(64))).toBeNull();
  });

  it('delta / highestIndex / isContiguous', () => {
    const r = '02' + 'aa'.repeat(32);
    const c = chain([r, r, r]);
    for (const b of c.blocks) archiveEngineBlock(hex(b), 'testnet');
    expect(deltaRows(rows(), c.kp.pub, 'testnet', 1).map(x => x.index)).toEqual([2, 3]);
    expect(deltaRows(rows(), c.kp.pub, 'mainnet', -1)).toEqual([]);
    expect(highestIndex(rows(), 'testnet', c.kp.pub)).toBe(3);
    expect(highestIndex(rows(), 'testnet', 'nobody')).toBe(-1);
    expect(isContiguous([])).toBe(false);
    expect(isContiguous([{ index: 1 } as EngineRow])).toBe(false);
  });
});

describe('T2 at the archive: a future-dated block is deferred at first sight, never on reload (D1)', () => {
  const NOW = 1_800_000_000_000;

  it('holds a block dated past now + 5 min unarchived, then archives it once due', () => {
    const c = new TestChain(NOW + 10 * 60_000);
    archiveEngineBlock(hex(c.blocks[0]), 'testnet', NOW);
    expect(engineBlockStore.has(c.blocks[0].hash)).toBe(false);
    expect(deferredEngineBlockCount()).toBe(1);
    releaseDeferredEngineBlocks(NOW + 4 * 60_000);
    expect(engineBlockStore.has(c.blocks[0].hash)).toBe(false);
    releaseDeferredEngineBlocks(NOW + 5 * 60_000);
    expect(engineBlockStore.has(c.blocks[0].hash)).toBe(true);
    expect(deferredEngineBlockCount()).toBe(0);
  });

  it('admits at exactly the bound, and a far-future block never reaches the archive early', () => {
    const edge = new TestChain(NOW + MAX_FUTURE_SKEW_MS);
    const far = new TestChain(NOW + 365 * 24 * 3_600_000);
    archiveEngineBlock(hex(edge.blocks[0]), 'testnet', NOW);
    archiveEngineBlock(hex(far.blocks[0]), 'testnet', NOW);
    expect(engineBlockStore.has(edge.blocks[0].hash)).toBe(true);
    expect(engineBlockStore.has(far.blocks[0].hash)).toBe(false);
  });

  it('a reload keeps what was admitted, whatever the clock reads now — the check is one-sided', async () => {
    const c = new TestChain(Date.now() + 4 * 60_000);    // admissible now
    archiveEngineBlock(hex(c.blocks[0]), 'testnet');
    expect(engineBlockStore.has(c.blocks[0].hash)).toBe(true);
    await saveEngineBlocks();
    clearEngineBlocks();
    vi.useFakeTimers({ now: Date.now() - 3_600_000, toFake: ['Date'] });   // the clock stepped back an hour
    try { await loadEngineBlocks(); } finally { vi.useRealTimers(); }
    expect(engineBlockStore.has(c.blocks[0].hash)).toBe(true);
  });

  it('a wipe drops what is deferred', () => {
    archiveEngineBlock(hex(new TestChain(NOW + 60 * 60_000).blocks[0]), 'testnet', NOW);
    clearEngineBlocks();
    expect(deferredEngineBlockCount()).toBe(0);
  });
});
