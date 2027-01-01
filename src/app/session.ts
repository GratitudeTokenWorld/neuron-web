/**
 * A person's device on the network: their node, the accounts it keeps for them, and what has to happen around a start, a
 * stop and a wipe. No DOM: the screens and other people's wallets both run on this (api/wallet-api.ts).
 */
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import type { NeuronNode } from '../network/node';
import { ownAccountRecord, signAccountData } from '../network/node/account-records';
import type { KV } from './device-seal';
import { Pins } from './pins';
import { ShareRepair } from './share-redundancy';
import { clearAllAttempts } from './signup-attempt';
import { Votes } from './votes';
import { Wallet, type WalletAccount } from './wallet';

export type Log = (text: string, level?: 'info' | 'success' | 'warn' | 'error') => void;

/** Relay discovery has settled by then: asked too early, the shares' repair would see too few relays and leave it. */
const SHARE_SWEEP_MS = 8_000;

export class Session {
  readonly wallet: Wallet;
  readonly pins: Pins;
  readonly shares: ShareRepair;
  readonly votes: Votes;
  private sweep: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly node: NeuronNode, readonly store: KV, readonly log: Log) {
    this.wallet = new Wallet(node, store);
    this.pins = new Pins(this.wallet, node);
    this.shares = new ShareRepair(node, log);
    this.votes = new Votes(node, this.wallet, store);
  }

  async start(): Promise<void> {
    const { node, wallet } = this;
    await wallet.load();
    await node.start();
    wallet.register();
    this.sweep = setTimeout(() => { void this.shares.sweep(wallet.accounts).catch(() => {}); }, SHARE_SWEEP_MS);
    // Nothing is deleted for having been away: lapsed copies stop COUNTING, not existing (custody.ts → planRejoin).
    await node.storage.reclaimLapsedLeases();
    // Whose a record is can be told only once the keys are registered.
    await node.storage.pruneForeignFileIndex();
    // What an owner withdrew while this device was away: the deletion is not sent twice.
    void node.sweepWithdrawnContent().catch(() => {});
    for (const acc of wallet.accounts) await this.replayOpen(acc);
    void node.publishLocalData();
    this.votes.start();
  }

  async stop(): Promise<void> {
    clearTimeout(this.sweep);
    this.votes.stop();
    await this.node.stop();
  }

  /** The signed first block exactly as it was: making it again would fork the chain. */
  private async replayOpen(acc: WalletAccount): Promise<void> {
    if (this.node.ledger.getAccountHead(acc.pub)) return;
    if (!acc.openBlock) { this.log(`Account ${acc.username}: no stored open block; will sync from network`, 'warn'); return; }
    try { await this.node.submitBlock(acc.openBlock); }
    catch (e) { this.log(`Account ${acc.username}: open block not replayed (${(e as Error).message}); will sync from network`, 'warn'); }
  }

  /**
   * An account's public record after its PIN or face changed. The ledger's copy first: the node sends the record out from
   * there every 20 s and would otherwise undo the change, and a recovery then fails its check against the record.
   */
  publishRecord(acc: WalletAccount): void {
    const { ledger, net } = this.node;
    const { faceMapHash, linkedAnchor, pinSalt, pinVerifier, pqPub, pqKemPub } = acc;
    ledger.updateAccountFields(acc.pub, { faceMapHash, linkedAnchor, pinSalt, pinVerifier, ...(pqPub ? { pqPub } : {}), ...(pqKemPub ? { pqKemPub } : {}) });
    const known = ledger.accounts.get(acc.pub);
    if (known) net.saveAccount(signAccountData(ownAccountRecord(known), acc.keys));
  }

  /** Everything of the network on this device beyond what `Libp2pNetwork.applyReset` clears; every way to a reset ends here. */
  async wipe(): Promise<void> {
    const { node } = this;
    node.ledger.reset();
    node.storage.resetState();
    if (node.store.isStarted()) await node.store.clearAllContent().catch(() => {});
    await this.wallet.clear();
    this.pins.forget();
    clearAllAttempts(['testnet', 'mainnet'], this.store);
  }

  /** True if the whole test network was reset, which only its operators can; otherwise this device alone was cleared. */
  async reset(): Promise<boolean> {
    const operator = this.wallet.accounts[0];
    const everywhere = await this.node.net.clearAll(operator ? engineKeysFromAppPrivate(operator.keys.priv) : undefined);
    await this.wipe();
    return everywhere;
  }
}
