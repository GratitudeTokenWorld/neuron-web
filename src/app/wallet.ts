/**
 * The accounts whose keys this device keeps, sealed at rest under the device key (device-seal.ts). The one owner of
 * that list: what the screens and the API show of it is a view without keys (api/wallet-api.ts). No DOM.
 */
import type { AccountWithKeys } from '../core/account';
import type { KeyPair } from '../core/crypto';
import { type Block, decodeBlock, encodeBlock } from '../engine/core/block';
import { bytesToHex, hexToBytes } from '../engine/core/hash';
import type { SignerKeys } from '../ledger/engine/types';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import type { NeuronNode } from '../network/node';
import { type KV, openForDevice, sealForDevice } from './device-seal';
import { NeuronError } from './errors';

export const WALLET_KEY = 'neuronchain_wallet';
/** A wallet that could not be read is put here before anything is written over it: it holds keys (S61). */
export const UNREADABLE_KEY = 'neuronchain_wallet_unreadable';

/** `openBlock`: the account's signed first block, replayed as it is after a restart; making it again would fork the chain. */
export type WalletAccount = AccountWithKeys & { openBlock?: Block };

export const signerFor = (acc: { keys: KeyPair }): SignerKeys => engineKeysFromAppPrivate(acc.keys.priv);

type Stored = Omit<WalletAccount, 'openBlock' | 'balance' | 'nonce'> & { openBlock?: string };

export class Wallet {
  accounts: WalletAccount[] = [];
  private loading: Promise<void> | undefined;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly node: Pick<NeuronNode, 'ledger' | 'localKeys' | 'addLocalKey'> & { storage?: Pick<NeuronNode['storage'], 'forgetFiller'> }, private readonly store: KV) {}

  find(pub: string): WalletAccount | undefined { return this.accounts.find(a => a.pub === pub); }

  get(pub: string): WalletAccount {
    const acc = this.find(pub);
    if (!acc) throw new NeuronError('UNKNOWN_ACCOUNT', 'This account is not on this device');
    return acc;
  }

  /** Once: a later call would undo what happened since. */
  load(): Promise<void> { return this.loading ??= this.read(); }

  private async read(): Promise<void> {
    const raw = this.store.getItem(WALLET_KEY);
    if (!raw) return;
    try {
      this.accounts = (JSON.parse(await openForDevice(raw, this.store)) as Stored[]).map(d => ({
        ...d, balance: 0, nonce: 0, faceMapHash: d.faceMapHash || '',
        openBlock: d.openBlock ? decodeBlock(hexToBytes(d.openBlock)) : undefined,
      }));
    } catch {
      this.store.setItem(UNREADABLE_KEY, raw);
    }
  }

  /** One after the other: sealing takes a moment, and an older list finishing last would drop the newest account. */
  save(): Promise<void> {
    const next = this.saving.then(async () => {
      const list = this.accounts.map(({ balance: _b, nonce: _n, openBlock, ...a }): Stored =>
        ({ ...a, ...(openBlock ? { openBlock: bytesToHex(encodeBlock(openBlock)) } : {}) }));   // a block has bigints: JSON cannot hold it
      this.store.setItem(WALLET_KEY, await sealForDevice(JSON.stringify(list), this.store));
    });
    this.saving = next.catch(() => {});
    return next;
  }

  /** Known to the node: it signs, follows and receives for them. */
  register(): void {
    for (const a of this.accounts) {
      this.node.addLocalKey(a.pub, a.keys);
      const { keys: _keys, openBlock: _open, ...account } = a;   // the ledger's record goes out to the network
      this.node.ledger.registerAccount(account);
    }
  }

  /** One that is here already takes what is new of it: its PIN may have been changed on another device. */
  async add(acc: WalletAccount): Promise<void> {
    const have = this.find(acc.pub);
    if (have) Object.assign(have, acc, { openBlock: acc.openBlock ?? have.openBlock });
    else this.accounts.push(acc);
    // Saved first: the node publishes for every key it is given, and one that could not be kept would be an account nobody holds.
    try { await this.save(); } catch (e) { if (!have) this.accounts = this.accounts.filter(a => a !== acc); throw e; }
    if (this.find(acc.pub)) this.node.addLocalKey(acc.pub, acc.keys);   // else removed or cleared meanwhile
  }

  async remove(pub: string): Promise<void> {
    this.accounts = this.accounts.filter(a => a.pub !== pub);
    this.node.localKeys.delete(pub);
    await this.save();
    await this.node.storage?.forgetFiller();
  }

  /** Every key on this device, for good. Waits for a save under way: it would bring them back. */
  async clear(): Promise<void> {
    this.accounts = [];
    this.node.localKeys.clear();
    await this.saving;
    this.store.removeItem(WALLET_KEY);
    this.store.removeItem(UNREADABLE_KEY);
    await this.node.storage?.forgetFiller();
  }
}
