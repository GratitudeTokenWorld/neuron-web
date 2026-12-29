import './test-data-dir.js';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { describe, it, expect, beforeEach } from 'vitest';
import { encodeBlock, type Block } from '../src/engine/core/block.js';
import { checkpointPolicyFrom, checkpointToHex, cosign, D21_DEFAULTS, NO_STORAGE, type CheckpointStatement } from '../src/engine/core/checkpoint.js';
import { potEventsFromChains, type PotEvents } from '../src/engine/core/ubi.js';
import { generateKeyPair } from '../src/engine/core/keys.js';
import { TEST_ATTESTERS, testIdentityPolicy } from '../src/engine/core/test-identity.js';
import { archiveEngineBlock, clearEngineBlocks } from './engine-blocks.js';
import { clearSendOutcomes } from './send-outcomes.js';
import { clearUbiPot, loadUbiPot, notePotBlock, potEventsOf, saveUbiPot } from './ubi-pot.js';
import { TestChain } from './test-chains.js';

/** The pot as a relay keeps it: only what k cosigners signed about the block's own parent counts, whatever the order. */
const YEAR = D21_DEFAULTS.ubiPeriodMs;
const T0 = 40 * YEAR;
const archive = (...bs: Block[]) => { for (const b of bs) archiveEngineBlock(encodeBlock(b), 'testnet', T0 + 13 * YEAR); };
const plain = (e: PotEvents) => [e.opens, e.pooled, e.claimers].map(m => [...(m as Map<number, unknown>)].sort((a, b) => a[0] - b[0]));

function checkpoint(c: TestChain, ts: number, over: Partial<CheckpointStatement>, signers = TEST_ATTESTERS): Block {
  const p = c.blocks[c.blocks.length - 1]!;
  const s: CheckpointStatement = {
    network: 'testnet', accountId: c.pub, genesis: c.blocks[0]!.hash, seq: 1, prev: c.blocks[0]!.hash, throughIndex: p.index, throughHash: p.hash,
    throughRoot: p.accumulatorRoot, balance: p.balance, pending: 0n, pendingReceives: [], tokens: 0, keptSeq: 0, keptPrev: c.blocks[0]!.hash,
    ubiThrough: 0, ubi: 0n, ...NO_STORAGE, pooled: [], pooledAmounts: [], stateHash: '00'.repeat(32), ...over,
  };
  return c.append('checkpoint', { checkpoint: checkpointToHex({ statement: s, cosigs: signers.map(a => cosign(s, a, ts)) }), timestamp: ts });
}
const paid = (c: TestChain, amount: bigint) => c.append('send', { recipient: '02' + '11'.repeat(32), amount, balance: c.blocks[c.blocks.length - 1]!.balance - amount });

function scene() {
  const a = new TestChain(T0), b = new TestChain(T0 + YEAR);
  const s = paid(a, 100n), s2 = paid(b, 7n);
  checkpoint(a, T0 + 11 * YEAR, { ubiThrough: 50, pooled: [s.hash], pooledAmounts: [100n] });
  checkpoint(b, T0 + 12 * YEAR, { ubiThrough: 51, pooled: [s2.hash], pooledAmounts: [7n] });
  return { a, b, s, s2 };
}

describe('the relay\'s UBI pot table (§4.6 prerequisite 9)', () => {
  beforeEach(() => { clearEngineBlocks(); clearSendOutcomes(); clearUbiPot(); });

  it('equals the pot of the whole chains, in either order, and archived twice', () => {
    const { a, b } = scene();
    const want = plain(potEventsFromChains([a.blocks, b.blocks], D21_DEFAULTS));
    archive(...a.blocks, ...b.blocks);
    expect(plain(potEventsOf('testnet'))).toEqual(want);
    expect(potEventsOf('testnet').pooled.get(51)).toBe(100n);
    clearEngineBlocks(); clearUbiPot();
    archive(...[...a.blocks, ...b.blocks].reverse());
    clearEngineBlocks();                                       // the archive goes, the table stays; then every block again
    archive(...a.blocks, ...b.blocks);
    expect(plain(potEventsOf('testnet'))).toEqual(want);
  });

  it('a checkpoint nobody cosigned, one of k only, or another account\'s cosigned statement adds nothing', () => {
    const { a } = scene();
    const mal = new TestChain(T0), s = paid(mal, 5n);
    archive(...a.blocks, ...mal.blocks);
    const before = plain(potEventsOf('testnet'));
    const claim = { ubiThrough: 50, pooled: [s.hash], pooledAmounts: [1_000_000n] };
    const head = () => { mal.blocks.pop(); };
    archive(checkpoint(mal, T0 + 11 * YEAR, claim, [generateKeyPair(), generateKeyPair()])); head();
    archive(checkpoint(mal, T0 + 11 * YEAR, claim, [TEST_ATTESTERS[0]!])); head();
    // Alice's genuine record on the stranger's chain; and a genuine record that is not about this block's parent.
    archive(mal.append('checkpoint', { checkpoint: a.blocks[2]!.checkpoint, timestamp: T0 + 11 * YEAR })); head();
    archive(checkpoint(mal, T0 + 11 * YEAR, { ...claim, throughHash: 'ab'.repeat(32) })); head();
    expect(plain(potEventsOf('testnet'))).toEqual(before);
  });

  it('two blocks over one cosigned statement pay once', () => {
    const { a, b } = scene();
    archive(...a.blocks, ...b.blocks);
    const before = plain(potEventsOf('testnet'));
    const cp = a.blocks.pop()!;
    const twin = a.append('checkpoint', { checkpoint: cp.checkpoint, timestamp: cp.timestamp + 5 });
    expect(twin.hash).not.toBe(cp.hash);
    archive(twin);
    expect(plain(potEventsOf('testnet'))).toEqual(before);
  });

  it('survives a restart without the archive; an unreadable file stops the relay; a wipe empties it', async () => {
    const file = join(await fs.mkdtemp(join(tmpdir(), 'pot-')), 'pot.json');
    const { a, b } = scene();
    archive(...a.blocks, ...b.blocks);
    const want = plain(potEventsOf('testnet'));
    await saveUbiPot(file);
    clearUbiPot();
    expect(potEventsOf('testnet').opens.size).toBe(0);
    await loadUbiPot(file);
    expect(plain(potEventsOf('testnet'))).toEqual(want);
    notePotBlock('testnet', a.blocks[2]!, checkpointPolicyFrom(testIdentityPolicy('testnet')));   // the archive load after it: nothing twice
    expect(plain(potEventsOf('testnet'))).toEqual(want);
    await fs.writeFile(file, '[["testnet",{"floor":');
    await expect(loadUbiPot(file)).rejects.toThrow();
    await loadUbiPot(`${file}.absent`);                        // none yet is not an error
  });
});
