import { type Block, computeContentHash, verifyBlockSignature, GENESIS_PREV } from '../core/block.js';
import { AccountAccumulator } from '../core/accumulator.js';
import type { AccountHeadProof } from '../core/light-verify.js';
import type { Hex } from '../core/hash.js';

/**
 * The account chains this node replicates — own + followed (+ assigned shards
 * on a super-node), never the network. Every block is checked (hash, signature,
 * sequential index, `previousHash`, accumulator root) and a failure leaves
 * state untouched.
 */

interface HeldAccount {
  blocks: Block[];
  accumulator: AccountAccumulator;
}

export interface ApplyResult {
  ok: boolean;
  reason?: string;
}

export class AccountStore {
  private readonly accounts = new Map<Hex, HeldAccount>();

  /** @param verifySignatures false only for sims generating their own honest blocks; structural checks always run. */
  constructor(private readonly verifySignatures: boolean = true) {}

  hasAccount(id: Hex): boolean {
    return this.accounts.has(id);
  }

  accountCount(): number {
    return this.accounts.size;
  }

  /** Total blocks held across all accounts — the node's memory footprint proxy. */
  blockCount(): number {
    let n = 0;
    for (const a of this.accounts.values()) n += a.blocks.length;
    return n;
  }

  head(id: Hex): Block | undefined {
    const a = this.accounts.get(id);
    return a ? a.blocks[a.blocks.length - 1] : undefined;
  }

  chain(id: Hex): readonly Block[] {
    return this.accounts.get(id)?.blocks ?? [];
  }

  accountIds(): Hex[] {
    return [...this.accounts.keys()];
  }

  /** Open block + head + inclusion proof of the open block — what `verifyAccountHead` checks and a snapshot ships. */
  headProof(accountId: Hex): AccountHeadProof | null {
    const a = this.accounts.get(accountId);
    if (!a || a.blocks.length === 0) return null;
    const start = a.accumulator.start;
    return {
      openBlock: a.blocks[0]!,
      headBlock: a.blocks[a.blocks.length - 1]!,
      ...(start > 0 ? { base: a.blocks[start]! } : {}),
      openInclusionProof: a.accumulator.proofHex(0),
    };
  }

  /** Idempotent on already-known blocks. */
  apply(block: Block): ApplyResult {
    if (computeContentHash(block) !== block.hash) return { ok: false, reason: 'content hash mismatch' };
    if (this.verifySignatures && !verifyBlockSignature(block)) return { ok: false, reason: 'invalid signature' };

    if (block.index === 0) return this.applyGenesis(block);

    const held = this.accounts.get(block.accountId);
    if (!held) return { ok: false, reason: 'missing prior chain (genesis not seen yet)' };

    const head = held.blocks[held.blocks.length - 1]!;
    if (block.index <= head.index) {
      const existing = held.blocks[block.index];
      if (existing && existing.hash === block.hash) return { ok: true };
      return { ok: false, reason: `stale or conflicting block at index ${block.index}` };
    }
    if (block.index !== head.index + 1) {
      return { ok: false, reason: `non-sequential index ${block.index} (head at ${head.index})` };
    }
    if (block.previousHash !== head.hash) {
      return { ok: false, reason: 'previousHash does not match current head' };
    }
    return this.commit(held, block);
  }

  private applyGenesis(block: Block): ApplyResult {
    if (block.type !== 'open' || block.previousHash !== GENESIS_PREV) {
      return { ok: false, reason: 'index 0 must be a genesis open block' };
    }
    const existing = this.accounts.get(block.accountId);
    if (existing) {
      const g = existing.blocks[0];
      return g && g.hash === block.hash
        ? { ok: true }
        : { ok: false, reason: 'conflicting open block for existing account' };
    }
    const held: HeldAccount = { blocks: [], accumulator: new AccountAccumulator() };
    this.accounts.set(block.accountId, held);
    return this.commit(held, block);
  }

  /** Peek the accumulator root before appending, so no rollback is needed. */
  private commit(held: HeldAccount, block: Block): ApplyResult {
    if (held.accumulator.rootWith(block) !== block.accumulatorRoot) {
      return { ok: false, reason: 'accumulator root mismatch' };
    }
    held.accumulator.append(block);
    held.blocks.push(block);
    return { ok: true };
  }
}
