/**
 * Test-only: real, signed engine chains for the archive tests — any block type
 * appended in order, plus a fork at any height (a second block at an index).
 */

import { generateKeyPair } from '../src/engine/core/keys.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { createBlock, createOpenBlock, encodeBlock } from '../src/engine/core/block.js';
import type { Block, BlockContent, BlockType } from '../src/engine/core/block.js';
import { deriveCommitment } from '../src/engine/core/identity.js';
import { bytesToBase64 } from '../src/engine/core/block-codec.js';
import { setOpenAdmissionPolicy } from './engine-blocks.js';
import { attestAt, testIdentityPolicy } from '../src/engine/core/test-identity.js';

// The archive admits only attested opens (D0): trust the test attesters.
setOpenAdmissionPolicy((network) => testIdentityPolicy(network));

/** A block as the archive answers carry it: binary, base64. */
export const b64Of = (b: Block) => bytesToBase64(encodeBlock(b));

export class TestChain {
  readonly kp: ReturnType<typeof generateKeyPair>;
  readonly blocks: Block[] = [];
  readonly #acc = new AccountAccumulator();

  constructor(timestamp = 1_000, kp = generateKeyPair()) {
    this.kp = kp;
    const commitment = deriveCommitment(this.kp.pub.slice(0, 16), this.kp.pub);
    const attester = generateKeyPair();
    this.blocks.push(createOpenBlock(
      { accountId: this.kp.pub, identityCommitment: commitment, attestations: attestAt(this.kp.pub, commitment, timestamp), timestamp },
      this.kp.priv, this.#acc,
    ));
  }

  get pub() { return this.kp.pub; }

  append(type: BlockType, extra: Partial<BlockContent> = {}): Block {
    const prev = this.blocks[this.blocks.length - 1];
    const b = createBlock({
      accountId: this.kp.pub, index: this.blocks.length, type, previousHash: prev.hash, shard: prev.shard,
      timestamp: prev.timestamp + 1, balance: prev.balance, ...extra,
    }, this.kp.priv, this.#acc);
    this.blocks.push(b);
    return b;
  }

  /** A different block at `index`, forking the chain there (not appended). */
  fork(index: number, type: BlockType = 'send', extra: Partial<BlockContent> = {}): Block {
    const prev = this.blocks[index - 1];
    const acc = new AccountAccumulator();
    for (let i = 0; i < index; i++) acc.append(this.blocks[i]);
    return createBlock({
      accountId: this.kp.pub, index, type, previousHash: prev.hash, shard: prev.shard,
      timestamp: 9_999 + index, balance: prev.balance - 2n,
      ...(type === 'send' ? { recipient: '02' + '11'.repeat(32), amount: 2n } : {}), ...extra,
    }, this.kp.priv, acc);
  }
}
