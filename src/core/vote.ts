import { signData, verifySignature, KeyPair } from './crypto';

/**
 * LEGACY conflict-vote signing, carried from neuronchain. Only the static
 * `createVote`/`verifyVote` remain (node.ts); the tally state machine had no
 * callers and was deleted. Engine consensus is fraud proofs + ECVRF
 * committees (ARCHITECTURE.md §5).
 */

export interface Vote {
  blockHash: string;
  voterPub: string;
  approve: boolean;
  stake: number;
  timestamp: number;
  signature: string;
  /** Head block hash of voter's chain - allows receivers to verify balance */
  chainHeadHash?: string;
  /**
   * G6: the voter lacks parent-chain context. Signed and counted for
   * participation, excluded from the approve/reject threshold.
   */
  abstain?: boolean;
}

export class VoteManager {
  /** Create a signed vote with balance proof (chain head hash) */
  static async createVote(
    blockHash: string,
    approve: boolean,
    stake: number,
    keys: KeyPair,
    chainHeadHash?: string,
    abstain?: boolean,
  ): Promise<Vote> {
    const timestamp = Date.now();
    // G6: abstain flag is included in payload so it cannot be stripped without breaking the sig
    const payload = `vote:${blockHash}:${approve}:${stake}:${timestamp}:${chainHeadHash || ''}:${abstain ? '1' : '0'}`;
    const signature = await signData(payload, keys);
    return { blockHash, voterPub: keys.pub, approve, stake, timestamp, signature, chainHeadHash, abstain };
  }

  /** Verify a vote signature. Handles three payload formats for backwards compatibility. */
  static async verifyVote(vote: Vote): Promise<boolean> {
    const result = await verifySignature(vote.signature, vote.voterPub);
    // Current format: includes abstain flag
    const v3 = `vote:${vote.blockHash}:${vote.approve}:${vote.stake}:${vote.timestamp}:${vote.chainHeadHash || ''}:${vote.abstain ? '1' : '0'}`;
    if (result === v3) return true;
    // v2: includes chainHeadHash but no abstain
    const v2 = `vote:${vote.blockHash}:${vote.approve}:${vote.stake}:${vote.timestamp}:${vote.chainHeadHash || ''}`;
    if (result === v2) return true;
    // v1: original format without chainHeadHash
    const v1 = `vote:${vote.blockHash}:${vote.approve}:${vote.stake}:${vote.timestamp}`;
    return result === v1;
  }
}
