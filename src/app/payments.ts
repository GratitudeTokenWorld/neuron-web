/**
 * What an account signs about value: payments, NFTs, taking a payment back. Each is one operation that ends with the block
 * accepted here and sent out, or throws a NeuronError and has written nothing the caller asked for. No DOM.
 */
import { milliUnits } from '../core/amount';
import type { Block } from '../engine/core/block';
import type { NeuronNode } from '../network/node';
import { identifier, signerOf } from './accounts';
import { NeuronError, refusal } from './errors';

type Made = { block?: Block; error?: string };

export class Payments {
  constructor(private readonly node: Pick<NeuronNode,
    'store' | 'ledger' | 'localKeys' | 'resolveAccount' | 'checkpointBeforeSend' | 'checkpointBeforeNftSend' | 'writeOwn' | 'recallSend'>) {}

  async send(from: string, to: string, amount: number | bigint): Promise<Block> {
    const keys = signerOf(this.node, from), milli = milliUnits(amount);
    if (milli === undefined) throw new NeuronError('INVALID_INPUT', 'The amount must be a whole, positive number of milli-UNIT');
    const who = await this.recipient(to);
    return this.write(from, () => this.node.ledger.createSend(from, who, milli, keys), () => this.node.checkpointBeforeSend(from, keys, milli));   // D19: best effort
  }

  async mintNft(owner: string, contentRef: string, meta: Record<string, string> = {}): Promise<{ tokenId: string; block: Block }> {
    const keys = signerOf(this.node, owner);
    if (typeof contentRef !== 'string' || Object.values(meta).some(v => typeof v !== 'string')) throw new NeuronError('INVALID_INPUT', 'What an NFT stands for and its details must be texts');
    const block = await this.write(owner, () => this.node.ledger.createMintNft(owner, contentRef, meta, keys));
    return { tokenId: block.tokenId!, block };
  }

  async transferNft(from: string, tokenId: string, to: string): Promise<Block> {
    const keys = signerOf(this.node, from), who = await this.recipient(to);
    return this.write(from, () => this.node.ledger.createTransferNft(from, tokenId, who, keys), () => this.node.checkpointBeforeNftSend(from, keys, tokenId));   // D24
  }

  async burnNft(owner: string, tokenId: string): Promise<Block> {
    const keys = signerOf(this.node, owner);
    return this.write(owner, () => this.node.ledger.createBurnNft(owner, tokenId, keys));
  }

  /** Takes an NFT that was sent to `owner`; the node does so by itself a moment after it arrives. */
  async claimNft(owner: string, tokenId: string): Promise<Block> {
    const keys = signerOf(this.node, owner), { ledger } = this.node;
    return this.write(owner, async () => {
      const sent = ledger.getUnclaimedNftsForAccount(owner).find(u => u.tokenId === tokenId);
      return sent ? ledger.createReceiveNft(owner, sent.nftSendHash, keys, tokenId) : { error: 'NFT transfer not found or already claimed' };
    });
  }

  /** Takes back a payment nobody claimed, once its time is over (D21). Too early: NOT_PERMITTED, with the wait in `retryAfterMs`. */
  async recall(from: string, sendHash: string): Promise<Block> {
    const r = await this.node.recallSend(from, sendHash, signerOf(this.node, from));
    if (r.block) return r.block;
    throw refusal(r.error, r.eligibleAt && !r.claimed ? Math.max(0, r.eligibleAt - Date.now()) : undefined);
  }

  private async recipient(to: string): Promise<string> {
    const pub = await this.node.resolveAccount(identifier(to));   // G1: fetched and verified if unknown here
    if (!pub) throw new NeuronError('NOT_FOUND', 'Recipient not found');
    return pub;   // the key just found, never the name again: what the name means here may be another's word
  }

  private async write(pub: string, make: () => Promise<Made>, before?: () => Promise<string | void>): Promise<Block> {
    const { block, error } = await this.node.writeOwn(pub, make, before);
    if (!block) throw refusal(error);
    return block;
  }
}
