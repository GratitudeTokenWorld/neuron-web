import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { generateKeyPair } from '../src/engine/core/keys.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { createBlock, createOpenBlock, encodeBlock } from '../src/engine/core/block.js';
import type { Block } from '../src/engine/core/block.js';
import { createAttestation } from '../src/engine/core/attestation.js';
import { deriveCommitment } from '../src/engine/core/identity.js';
import { bytesToHex } from '../src/engine/core/hash.js';
import {
  archiveEngineBlock, clearEngineBlocks, engineBlockStore, engineRows, setConflictPublisher,
} from './engine-blocks.js';
import type { EngineRow } from './engine-blocks.js';
import {
  buildHeadProof, buildTokenProof, deltaRows, findPendingSends, highestIndex, isContiguous,
} from './block-queries.js';
import { pendingFaceUses } from './face-slots.js';

const hex = (b: Block) => bytesToHex(encodeBlock(b));

/** A real, signed chain: open → send(s), with the accumulator each block commits to. */
function chain(sendsTo: string[] = []) {
  const kp = generateKeyPair();
  const attester = generateKeyPair();
  const commitment = deriveCommitment(kp.pub.slice(0, 16), kp.pub);
  const acc = new AccountAccumulator();
  const open = createOpenBlock(
    { accountId: kp.pub, identityCommitment: commitment, attestations: [createAttestation('personhood', commitment, attester)], timestamp: 1_000 },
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

  it('does not treat the same height on another network as a fork', () => {
    const c = chain(['02' + 'aa'.repeat(32)]);
    archiveEngineBlock(hex(c.blocks[1]), 'testnet');
    archiveEngineBlock(hex(forkAt(c, 1)), 'mainnet');
    expect(conflicts).toEqual([]);
  });
});

describe('block queries', () => {
  const rows = () => [...engineBlockStore.values()];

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
    const { headIndex, sends } = findPendingSends(rows(), 'testnet', me.kp.pub, () => {});
    expect(headIndex).toBe(0);
    expect(sends.map(s => s.blockHash).sort()).toEqual([sender.blocks[1].hash, sender.blocks[3].hash].sort());
    expect(sends.every(s => s.sender === sender.kp.pub && s.type === 'send')).toBe(true);
  });

  it('pending-sends: decodes a row that predates the denormalized fields, once, and marks the store dirty', () => {
    const me = chain();
    const sender = chain([me.kp.pub]);
    archiveEngineBlock(hex(sender.blocks[1]), 'testnet');
    const row = engineBlockStore.get(sender.blocks[1].hash)! as EngineRow;
    delete row.type; delete row.recipient; delete row.tokenId;
    let dirty = 0;
    const r1 = findPendingSends(rows(), 'testnet', me.kp.pub, () => { dirty++; });
    expect(r1.sends.length).toBe(1);
    expect(row.type).toBe('send');
    findPendingSends(rows(), 'testnet', me.kp.pub, () => { dirty++; });
    expect(dirty).toBe(1);
  });

  it('token: no mint known → null (and engineRows is re-iterable for the two-pass scan)', () => {
    const c = chain();
    archiveEngineBlock(hex(c.blocks[0]), 'testnet');
    expect(buildTokenProof(engineRows, 'testnet', 'f'.repeat(64), () => {})).toBeNull();
    expect([...engineRows].length).toBe(1);
    expect([...engineRows].length).toBe(1);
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
