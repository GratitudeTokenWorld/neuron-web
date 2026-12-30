import './test-data-dir.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { generateKeyPair } from '../src/engine/core/keys.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { createBlock, createOpenBlock, encodeBlock } from '../src/engine/core/block.js';
import type { Block } from '../src/engine/core/block.js';
import { BlockCodecError, bytesToBase64 } from '../src/engine/core/block-codec.js';
import { deriveCommitment } from '../src/engine/core/identity.js';
import { hashHex, utf8ToBytes } from '../src/engine/core/hash.js';
import { promises as fsp } from 'fs';
import {
  archiveEngineBlock, clearEngineBlocks, engineBlockStore, loadEngineBlocks, setConflictPublisher,
  releaseDeferredEngineBlocks, deferredEngineBlockCount, saveEngineBlocks, encodeArchiveFile, decodeArchiveFile,
} from './engine-blocks.js';
import { MAX_FUTURE_SKEW_MS } from '../src/engine/core/timestamps.js';
import { ENGINE_BLOCKS_FILE } from './config.js';
import { TestChain } from './test-chains.js';
import type { EngineRow } from './engine-blocks.js';
import { EngineRowStore } from './engine-row-store.js';
/** No provider question is asked of this store. */
const LIST_ALL = () => true;
import {
  buildHeadProof, buildTokenProof, deltaRows, findPendingSends, isContiguous, wholeThrough,
} from './block-queries.js';
import { pendingFaceUses } from './face-slots.js';
import { faceDB, provisionalBindings, setFaceDB } from './face.js';
import { attestAt } from '../src/engine/core/test-identity.js';
import { FACE_MODEL } from '../src/core/face/sface.js';

const bin = (b: Block) => encodeBlock(b);
/** A row as the archive file holds it: only the network and the bytes are stored. */
const fileRow = (b: Block, network = 'testnet'): EngineRow => ({
  hash: b.hash, accountId: b.accountId, index: b.index, shard: b.shard, network, block: bin(b),
});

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
  for (let i = 0; i < index; i++) acc.append(c.blocks[i]);
  return createBlock({
    accountId: c.kp.pub, index, type: 'send', previousHash: prev.hash, shard: prev.shard,
    timestamp, balance: prev.balance - 2n, recipient: '02' + '11'.repeat(32), amount: 2n,
  }, c.kp.priv, acc);
}

const conflicts: Array<{ network: string; shard: number; a: Uint8Array; b: Uint8Array }> = [];
beforeEach(() => {
  clearEngineBlocks();
  pendingFaceUses.clear();
  conflicts.length = 0;
  setConflictPublisher((network, shard, a, b) => { conflicts.push({ network, shard, a, b }); });
});

describe('archiveEngineBlock', () => {
  it('a block posted first on the other network\'s topic does not keep the real one out (S87)', () => {
    const c = chain(['02' + 'aa'.repeat(32)]), [open, send] = c.blocks as [Block, Block];
    archiveEngineBlock(bin(open), 'testnet');
    archiveEngineBlock(bin(send), 'mainnet');
    archiveEngineBlock(bin(send), 'testnet');
    expect(engineBlockStore.chain('testnet', c.kp.pub).map(r => r.index)).toEqual([0, 1]);
    clearEngineBlocks('mainnet');
    expect(engineBlockStore.byHash('mainnet', send.hash)).toBeUndefined();
    expect(engineBlockStore.byHash('testnet', send.hash)).toBeDefined();
  });

  it('nor while it waits for its time', () => {
    const c = chain(['02' + 'aa'.repeat(32)]), late = forkAt(c, 1, 5_000_000), now = late.timestamp - MAX_FUTURE_SKEW_MS - 1;
    archiveEngineBlock(bin(late), 'mainnet', now);
    archiveEngineBlock(bin(late), 'testnet', now);
    expect(deferredEngineBlockCount()).toBe(2);
    clearEngineBlocks('mainnet');
    releaseDeferredEngineBlocks(now + 1);
    expect([...engineBlockStore.keys()]).toEqual([`testnet:${late.hash}`]);
  });

  it('stores a verified block with its denormalized fields', () => {
    const c = chain(['02' + 'aa'.repeat(32)]);
    for (const b of c.blocks) archiveEngineBlock(bin(b), 'testnet');
    expect(engineBlockStore.size).toBe(2);
    expect(engineBlockStore.get(`testnet:${c.blocks[1].hash}`)).toMatchObject({
      accountId: c.kp.pub, index: 1, type: 'send', recipient: '02' + 'aa'.repeat(32), network: 'testnet',
    });
  });

  it('drops garbage, a tampered block and a duplicate', () => {
    const c = chain();
    archiveEngineBlock(new Uint8Array(0), 'testnet');
    archiveEngineBlock(Uint8Array.of(1, 2, 3), 'testnet');
    archiveEngineBlock(Uint8Array.of(...bin(c.blocks[0]), 0), 'testnet');   // trailing byte
    archiveEngineBlock(bin({ ...c.blocks[0], balance: c.blocks[0].balance + 1n }), 'testnet');
    expect(engineBlockStore.size).toBe(0);
    archiveEngineBlock(bin(c.blocks[0]), 'testnet');
    archiveEngineBlock(bin(c.blocks[0]), 'testnet');
    expect(engineBlockStore.size).toBe(1);
  });

  it('admits an open only if it passes the shared open rule for the network it is filed under (D0)', () => {
    const kp = generateKeyPair();
    const c = deriveCommitment('n#0', kp.pub);
    const bare = createOpenBlock({ accountId: kp.pub, identityCommitment: c, attestations: [], timestamp: 1_000 }, kp.priv, new AccountAccumulator());
    archiveEngineBlock(bin(bare), 'testnet');
    const untrusted = createOpenBlock({ accountId: kp.pub, identityCommitment: c, attestations: attestAt(kp.pub, c, 1_000, { attesters: [generateKeyPair(), generateKeyPair()] }), timestamp: 1_000 }, kp.priv, new AccountAccumulator());
    archiveEngineBlock(bin(untrusted), 'testnet');
    const honest = chain().blocks[0]!;
    archiveEngineBlock(bin(honest), 'mainnet');           // attested for testnet
    expect(engineBlockStore.size).toBe(0);
    archiveEngineBlock(bin(honest), 'testnet');
    expect(engineBlockStore.has(`testnet:${honest.hash}`)).toBe(true);
  });

  it('drops an unattested open from the archive file on load', async () => {
    const kp = generateKeyPair();
    const bare = createOpenBlock({ accountId: kp.pub, identityCommitment: hashHex(utf8ToBytes('c')), attestations: [], timestamp: 1_000 }, kp.priv, new AccountAccumulator());
    const good = chain().blocks[0]!;
    await fsp.writeFile(ENGINE_BLOCKS_FILE, encodeArchiveFile([fileRow(bare), fileRow(good)]));
    await loadEngineBlocks();
    expect(engineBlockStore.has(`testnet:${good.hash}`)).toBe(true);
    expect(engineBlockStore.has(`testnet:${bare.hash}`)).toBe(false);
  });

  it('makes a provisional face slot permanent when the account\'s OPEN block lands', () => {
    const c = chain(['02' + 'aa'.repeat(32)]);
    pendingFaceUses.set(`testnet:${c.kp.pub}`, { nid: 'n', username: 'u', at: 0, network: 'testnet' });
    archiveEngineBlock(bin(c.blocks[1]), 'testnet');   // a send does not
    expect(pendingFaceUses.has(`testnet:${c.kp.pub}`)).toBe(true);
    archiveEngineBlock(bin(c.blocks[0]), 'testnet');
    expect(pendingFaceUses.has(`testnet:${c.kp.pub}`)).toBe(false);
  });

  it('an archived open holds its judge-only face binding for good (never a release candidate)', () => {
    const c = chain();
    setFaceDB([{ model: FACE_MODEL, descriptor: new Array(128).fill(0), count: 1, network: 'testnet', nid: 'n',
      bound: { [c.kp.pub]: 0 }, meta: { [c.kp.pub]: { at: 0, role: 'judge' } } }]);
    expect(provisionalBindings().map(([a]) => a)).toEqual([c.kp.pub]);
    archiveEngineBlock(bin(c.blocks[0]), 'testnet');
    expect(provisionalBindings()).toEqual([]);
    expect(faceDB()[0]!.meta![c.kp.pub]!.role).toBe('complete');
  });

  it('publishes fork evidence ONCE per forked height, with both siblings', () => {
    const c = chain(['02' + 'aa'.repeat(32)]);
    for (const b of c.blocks) archiveEngineBlock(bin(b), 'testnet');
    const fork1 = forkAt(c, 1);
    archiveEngineBlock(bin(fork1), 'testnet');
    expect(conflicts).toEqual([{ network: 'testnet', shard: c.blocks[1].shard, a: bin(c.blocks[1]), b: bin(fork1) }]);
    // A third sibling at the same height: archived, but no second publish.
    const fork2 = forkAt(c, 1, 12_345);
    archiveEngineBlock(bin(fork2), 'testnet');
    expect(conflicts.length).toBe(1);
    expect(engineBlockStore.size).toBe(4);
    // The rows are the only index of heights: gone with them, and a fork over a removed row is none.
    engineBlockStore.delete(`testnet:${c.blocks[1].hash}`); engineBlockStore.delete(`testnet:${fork1.hash}`);
    expect(engineBlockStore.atIndex('testnet', c.blocks[1].accountId, 1).map(r => r.hash)).toEqual([fork2.hash]);
    engineBlockStore.delete(`testnet:${fork2.hash}`);
    archiveEngineBlock(bin(fork1), 'testnet');
    expect(conflicts.length).toBe(1);
    engineBlockStore.clear();
    expect(engineBlockStore.indexEntries).toBe(0);
  });

  it('a block with an index or timestamp it could not file cannot be signed or decoded at all', () => {
    // Under JSON a signature covered whatever its signer chose (`{"toString":1}`
    // verified, then threw on every comparison the indexes make). The codec
    // types every field: such a block is refused before it is signed.
    expect(() => new TestChain().append('send', { recipient: '02' + '11'.repeat(32), amount: 1n, index: JSON.parse('{"toString":1}') }))
      .toThrow(BlockCodecError);
    expect(() => new TestChain().append('send', { recipient: '02' + '11'.repeat(32), amount: 1n, timestamp: 'x' as unknown as number }))
      .toThrow(BlockCodecError);
  });

  it('one bad record in the saved archive is dropped on load — every record after it still loads', async () => {
    const evil = new TestChain();
    const forged = { ...evil.append('send', { recipient: '02' + '11'.repeat(32), amount: 1n }), amount: 5n };
    const honest = chain(['02' + 'aa'.repeat(32)]);
    const junk: EngineRow = { ...fileRow(honest.blocks[0]!), block: Uint8Array.of(1, 99, 0) };
    await fsp.writeFile(ENGINE_BLOCKS_FILE, encodeArchiveFile([fileRow(evil.blocks[0]!), fileRow(forged), junk, ...honest.blocks.map(b => fileRow(b))]));
    await loadEngineBlocks();
    expect(engineBlockStore.has(`testnet:${forged.hash}`)).toBe(false);
    expect(engineBlockStore.chain('testnet', honest.kp.pub)).toHaveLength(2);
    expect(engineBlockStore.size).toBe(3);   // evil's open, and the honest chain
  });

  it('the archive file round-trips, keeps the exact bytes, and a truncated or foreign file loads what it can without throwing', async () => {
    const c = chain(['02' + 'aa'.repeat(32), '02' + 'bb'.repeat(32)]);
    for (const b of c.blocks) archiveEngineBlock(bin(b), 'testnet');
    await saveEngineBlocks();
    const file = new Uint8Array(await fsp.readFile(ENGINE_BLOCKS_FILE));
    expect([...file.subarray(0, 5)]).toEqual([0x4e, 0x45, 0x42, 0x41, 1]);
    clearEngineBlocks();
    await loadEngineBlocks();
    for (const b of c.blocks) expect(engineBlockStore.get(`testnet:${b.hash}`)!.block).toEqual(bin(b));
    expect(engineBlockStore.chain('testnet', c.kp.pub).map(r => r.index)).toEqual([0, 1, 2]);
    // Cut mid-record: the whole records before the cut load.
    const cut = decodeArchiveFile(file.subarray(0, file.length - 10));
    expect(cut.truncated).toBe(true);
    expect(cut.records).toHaveLength(2);
    // The JSON archive of before: nothing loads, nothing throws.
    clearEngineBlocks();
    await fsp.writeFile(ENGINE_BLOCKS_FILE, JSON.stringify([{ blockHex: '00' }]));
    await loadEngineBlocks();
    expect(engineBlockStore.size).toBe(0);
  });

  it('the row store files a row it cannot index by position without throwing, and leaves nothing behind it', () => {
    // Rows are built from decoded blocks; a test (or a future caller) can still hand the store anything.
    const store = new EngineRowStore(LIST_ALL);
    const row: EngineRow = {
      hash: 'h', accountId: 'a', index: JSON.parse('{"toString":1}'), shard: 0, network: 'testnet',
      block: Uint8Array.of(1, 9), type: 'storage-deregister',
    };
    expect(() => store.set(row.hash, row)).not.toThrow();
    expect(store.chain('testnet', 'a')).toEqual([]);
    store.delete(row.hash);
    expect(store.indexEntries).toBe(0);
  });

  it('does not treat the same height on another network as a fork', () => {
    const c = chain(['02' + 'aa'.repeat(32)]);
    archiveEngineBlock(bin(c.blocks[1]), 'testnet');
    archiveEngineBlock(bin(forkAt(c, 1)), 'mainnet');
    expect(conflicts).toEqual([]);
  });
});

describe('block queries', () => {
  const rows = () => engineBlockStore;

  it('head-proof: serves a contiguous chain that contains the send', () => {
    const recipient = '02' + 'aa'.repeat(32);
    const c = chain([recipient, recipient]);
    for (const b of c.blocks) archiveEngineBlock(bin(b), 'testnet');
    const p = buildHeadProof(rows(), 'testnet', c.kp.pub, c.blocks[1].hash);
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.body.open).toBe(bytesToBase64(bin(c.blocks[0])));
      expect(p.body.head).toBe(bytesToBase64(bin(c.blocks[2])));
      expect(p.body.send).toBe(bytesToBase64(bin(c.blocks[1])));
      expect(p.body.history).toEqual([bytesToBase64(bin(c.blocks[0]))]);   // D15/D19: from the open (no checkpoint) through the parent
      expect(p.body.anchorParent).toBeUndefined();
    }
  });

  it('head-proof: refuses a gappy chain (haveIndex −1) or an unknown send (haveIndex = our head)', () => {
    const r = '02' + 'aa'.repeat(32);
    const c = chain([r, r]);
    archiveEngineBlock(bin(c.blocks[0]), 'testnet');
    archiveEngineBlock(bin(c.blocks[2]), 'testnet');   // index 1 missing
    expect(buildHeadProof(rows(), 'testnet', c.kp.pub, c.blocks[2].hash)).toEqual({ ok: false, haveIndex: -1 });
    archiveEngineBlock(bin(c.blocks[1]), 'testnet');
    expect(buildHeadProof(rows(), 'testnet', c.kp.pub, 'f'.repeat(64))).toEqual({ ok: false, haveIndex: 2 });
    expect(buildHeadProof(rows(), 'mainnet', c.kp.pub, c.blocks[1].hash)).toEqual({ ok: false, haveIndex: -1 });
  });

  it('pending-sends: lists sends addressed to pub, and the asker\'s own head', () => {
    const me = chain();
    const sender = chain([me.kp.pub, '02' + 'bb'.repeat(32), me.kp.pub]);
    for (const b of [...me.blocks, ...sender.blocks]) archiveEngineBlock(bin(b), 'testnet');
    const { headIndex, sends } = findPendingSends(rows(), 'testnet', me.kp.pub);
    expect(headIndex).toBe(0);
    expect(sends.map(s => s.blockHash).sort()).toEqual([sender.blocks[1].hash, sender.blocks[3].hash].sort());
    expect(sends.every(s => s.sender === sender.kp.pub && s.type === 'send')).toBe(true);
  });

  it('token: no mint known → null', () => {
    const c = chain();
    archiveEngineBlock(bin(c.blocks[0]), 'testnet');
    expect(buildTokenProof(engineBlockStore, 'testnet', 'f'.repeat(64))).toBeNull();
  });

  it('delta / wholeThrough / isContiguous', () => {
    const r = '02' + 'aa'.repeat(32);
    const c = chain([r, r, r]);
    for (const b of c.blocks) archiveEngineBlock(bin(b), 'testnet');
    expect(deltaRows(rows(), c.kp.pub, 'testnet', 1).map(x => x.index)).toEqual([2, 3]);
    expect(deltaRows(rows(), c.kp.pub, 'mainnet', -1)).toEqual([]);
    expect(wholeThrough(rows(), 'testnet', c.kp.pub)).toBe(3);
    expect(wholeThrough(rows(), 'testnet', 'nobody')).toBe(-1);
    // Blocks that arrived without those before them: asked for from the gap on, or the missing one never comes.
    const late = chain([r, r, r]);
    for (const i of [1, 3]) archiveEngineBlock(bin(late.blocks[i]!), 'testnet');
    expect(wholeThrough(rows(), 'testnet', late.kp.pub)).toBe(-1);
    archiveEngineBlock(bin(late.blocks[0]!), 'testnet');
    expect(wholeThrough(rows(), 'testnet', late.kp.pub)).toBe(1);
    expect(isContiguous([])).toBe(false);
    expect(isContiguous([{ index: 1 } as EngineRow])).toBe(false);
  });
});

describe('T2 at the archive: a future-dated block is deferred at first sight, never on reload (D1)', () => {
  const NOW = 1_800_000_000_000;

  it('holds a block dated past now + 5 min unarchived, then archives it once due', () => {
    const c = new TestChain(NOW + 10 * 60_000);
    archiveEngineBlock(bin(c.blocks[0]), 'testnet', NOW);
    expect(engineBlockStore.has(`testnet:${c.blocks[0].hash}`)).toBe(false);
    expect(deferredEngineBlockCount()).toBe(1);
    releaseDeferredEngineBlocks(NOW + 4 * 60_000);
    expect(engineBlockStore.has(`testnet:${c.blocks[0].hash}`)).toBe(false);
    releaseDeferredEngineBlocks(NOW + 5 * 60_000);
    expect(engineBlockStore.has(`testnet:${c.blocks[0].hash}`)).toBe(true);
    expect(deferredEngineBlockCount()).toBe(0);
  });

  it('admits at exactly the bound, and a far-future block never reaches the archive early', () => {
    const edge = new TestChain(NOW + MAX_FUTURE_SKEW_MS);
    const far = new TestChain(NOW + 365 * 24 * 3_600_000);
    archiveEngineBlock(bin(edge.blocks[0]), 'testnet', NOW);
    archiveEngineBlock(bin(far.blocks[0]), 'testnet', NOW);
    expect(engineBlockStore.has(`testnet:${edge.blocks[0].hash}`)).toBe(true);
    expect(engineBlockStore.has(`testnet:${far.blocks[0].hash}`)).toBe(false);
  });

  it('a reload keeps what was admitted, whatever the clock reads now — the check is one-sided', async () => {
    const c = new TestChain(Date.now() + 4 * 60_000);    // admissible now
    archiveEngineBlock(bin(c.blocks[0]), 'testnet');
    expect(engineBlockStore.has(`testnet:${c.blocks[0].hash}`)).toBe(true);
    await saveEngineBlocks();
    clearEngineBlocks();
    vi.useFakeTimers({ now: Date.now() - 3_600_000, toFake: ['Date'] });   // the clock stepped back an hour
    try { await loadEngineBlocks(); } finally { vi.useRealTimers(); }
    expect(engineBlockStore.has(`testnet:${c.blocks[0].hash}`)).toBe(true);
  });

  it('a wipe drops what is deferred', () => {
    archiveEngineBlock(bin(new TestChain(NOW + 60 * 60_000).blocks[0]), 'testnet', NOW);
    clearEngineBlocks();
    expect(deferredEngineBlockCount()).toBe(0);
  });
});
