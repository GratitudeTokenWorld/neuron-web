/**
 * NeuronChainAPI — the network for other people's apps, and for this one's screens.
 *
 *   const api = new NeuronChainAPI('testnet');
 *   await api.start();
 *   const me = api.registerKey(keys);
 *   await api.send({ from: me, to: 'maria', amount: parseUNIT('1.5') });
 *   const file = await api.publishFile(bytes, { owner: me, mimeType: 'image/jpeg', visibility: 'public' });
 *   await api.mintNft({ owner: me, contentRef: file.cid, meta: { name: 'x' } });
 *   const stop = api.on('auto:received', ({ from, amount }) => console.log(from, amount));
 *
 * Rules: a method returns its result or throws a NeuronError, whose `code` never changes meaning. An account is named by its
 * public key; its private key is given once, to registerKey. Amounts are whole milli-UNIT. What this device cannot know is
 * left out, never shown as 0. The API may still change while the network is in development ({@link VERSION}).
 *
 * There are no smart contracts, by design (ARCHITECTURE.md §4.2): NFTs are part of the chain itself.
 */

import { NeuronNode, type NodeStats } from '../network/node';
import { parseUNIT, parseUnitAmount } from '../core/amount';
import { formatUNIT } from '../core/dag-block';
import type { KeyPair } from '../core/crypto';
import type { NetworkType, StorageProvider } from '../core/dag-ledger';
import type { Block } from '../engine/core/block';
import type { FileRecord } from '../engine/content/file-index';
import { FILE_QUERY_LIMIT_MAX } from '../engine/content/file-index';
import { engineAccountId } from '../ledger/key-bridge';
import type { ContentMeta } from '../network/smoke-store';
import { identifier, keysOf } from '../app/accounts';
import { NeuronError, refusal, ERRORS, type ErrorCode } from '../app/errors';
import { Files, type OwnFile, type PublishedFile, type PublishEstimate, type PublishOptions, type Visibility } from '../app/files';
import { Payments } from '../app/payments';
import { ApiEventSource, type ApiEvents } from './events';

export { formatUNIT, parseUNIT, parseUnitAmount, NeuronError, ERRORS };
export type { ApiEvents, Block, ErrorCode, FileRecord, KeyPair, NetworkType, NodeStats, OwnFile, PublishedFile, PublishEstimate, PublishOptions, StorageProvider, Visibility };

export interface AccountView {
  pub: string;
  /** Does this device hold the account's chain? If not, what follows is absent: unknown, not zero. */
  known: boolean;
  username?: string;
  /** Milli-UNIT that can be spent. */
  balance?: number;
  /** Milli-UNIT received whose payment is not shown to this device yet: not spendable. */
  pending?: number;
  /** It signed two blocks for one place in its chain, and is frozen for good. */
  frozen: boolean;
}

export interface FileContent {
  data: Uint8Array;
  mimeType: string;
  size: number;
  name?: string;
  visibility: Visibility;
}

export interface FileStream {
  /** Decrypted pieces, each fetched when it is asked for. */
  stream: ReadableStream<Uint8Array>;
  mimeType: string;
  size: number;
  name?: string;
  visibility: Visibility;
}

export interface Nft { tokenId: string; contentRef: string; meta: Record<string, string>; minter: string }
export type BlockStatus = ReturnType<NeuronNode['ledger']['getBlockStatus']>;
export type LedgerCounts = ReturnType<NeuronNode['ledger']['getStats']> & { sizeBytes: number };
export type StorageAccount = NonNullable<ReturnType<NeuronNode['storage']['storageAccount']>>;
export type StoragePay = NonNullable<Awaited<ReturnType<NeuronNode['storage']['payFigures']>>>;
export interface WaitingSend {
  sendHash: string;
  to: string;
  amount: number;
  sentAt: number;
  /** From then on {@link NeuronChainAPI.recallPayment} may take it back, in ms since 1970. */
  recallableAt: number;
}
export interface Incoming { payments: { from: string; amount: number }[]; nfts: { from: string; tokenId: string }[] }
export interface FileCheck { here: boolean; mimeType?: string; size?: number; name?: string }
export interface Device { pub: string; label: string; balance: number; revoked: boolean }
export interface Relay { address: string; lastSeen: number; failures: number }
export interface Page { limit?: number; before?: number }

/** Entries a list gives when nothing is said, and at most. */
const PAGE = 100, PAGE_MAX = 1_000;
const pageSize = (limit = PAGE): number => {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new NeuronError('INVALID_INPUT', 'limit must be a whole number');
  return Math.min(limit, PAGE_MAX);
};

export class NeuronChainAPI {
  /** Of the names, arguments, events and error codes of this class. 0: it may change until the network leaves development. */
  static readonly VERSION = '0.1.0';

  private readonly node: NeuronNode;
  private readonly files: Files;
  private readonly payments: Payments;
  private readonly events: ApiEventSource;

  /** A network's name starts a node of its own; a node that exists is used as it is. */
  constructor(network: NetworkType | NeuronNode = 'testnet') {
    this.node = typeof network === 'string' ? new NeuronNode(network) : network;
    this.files = new Files(this.node);
    this.payments = new Payments(this.node);
    this.events = new ApiEventSource(this.node);
  }

  // ── The node ──────────────────────────────────────────────────────────────

  /** Connects to the network and catches up with the accounts registered here. */
  start(): Promise<void> { return this.node.start(); }
  /** Leaves the network. Nothing is received or served until the next start. */
  stop(): Promise<void> { return this.node.stop(); }
  /** 'testnet' or 'mainnet'. */
  get network(): NetworkType { return this.node.ledger.network; }
  /** Status, connected peers and running time of this node. */
  getStats(): NodeStats { return this.node.getStats(); }
  /** Counts over the chains this device holds: its own and those it follows, not the network's. */
  getLedgerStats(): LedgerCounts { return { ...this.node.ledger.getStats(), sizeBytes: this.node.ledger.estimateBlockchainSizeBytes() }; }
  /** The relays this device knows, with when each was last reached. */
  listRelays(): Relay[] { return this.node.getKnownRelays().map(r => ({ address: r.addr, lastSeen: r.lastSeen, failures: r.failCount })); }

  /** Calls `listener` for each such event; returns what ends that. */
  on<E extends keyof ApiEvents>(event: E, listener: (data: ApiEvents[E]) => void): () => void { return this.events.on(event, listener); }

  // ── Accounts ──────────────────────────────────────────────────────────────

  /**
   * Hands over an account's key: from then on this node signs for it when asked, and takes in what is sent to it. Returns its public key.
   * ⚠ The same key must never be used in two places at once: two blocks for one place in the chain freeze the account for good.
   */
  registerKey(keys: KeyPair): string {
    let pub: string;
    try { pub = engineAccountId(keys.priv); } catch { throw new NeuronError('INVALID_INPUT', 'This is not a key pair'); }
    this.node.addLocalKey(pub, keys);
    return pub;
  }

  /** Balance, name and state of an account, as far as this device knows them. */
  getAccount(pub: string): AccountView {
    const { ledger } = this.node, known = ledger.knowsAccountBalance(pub), username = ledger.getAccountByPub(pub)?.username;
    return {
      pub, known, frozen: ledger.isEquivocated(pub), ...(username ? { username } : {}),
      ...(known ? { balance: ledger.getAccountBalance(pub), pending: ledger.getPendingCredit(pub) } : {}),
    };
  }

  /** The public key behind a username or key, asked of the relays and verified if this device does not know it. Null: no relay knows it. */
  resolveAccount(nameOrKey: string): Promise<string | null> { return this.node.resolveAccount(identifier(nameOrKey)); }
  /** The devices and servers under an account, revoked ones included. */
  listDevices(pub: string): Device[] {
    return this.node.ledger.subAccountsOf(pub).map(d => ({ pub: d.pub, label: d.label, balance: d.balance, revoked: d.cutIndex !== undefined }));
  }

  // ── Payments ──────────────────────────────────────────────────────────────

  /** `amount`: whole milli-UNIT, never rounded (parseUNIT converts what a person typed). `to`: a username or public key. */
  send(o: { from: string; to: string; amount: number | bigint }): Promise<Block> { return this.payments.send(o.from, o.to, o.amount); }
  /** Payments of this account that nobody has taken yet, with the time from which each can be recalled. */
  listWaitingSends(pub: string): WaitingSend[] {
    const { ledger } = this.node;
    return ledger.ownUnclaimedSends(pub).map(b => ({
      sendHash: b.hash, to: b.recipient ?? '', amount: Number(b.amount), sentAt: b.timestamp, recallableAt: b.timestamp + ledger.checkpointPolicy.recallAfterMs,
    }));
  }
  /** Takes back such a payment. Too early is NOT_PERMITTED, with the wait in `retryAfterMs`. */
  recallPayment(o: { from: string; sendHash: string }): Promise<Block> { return this.payments.recall(o.from, o.sendHash); }
  /** What was sent to this account and not taken in yet; the node does that by itself. */
  listIncoming(pub: string): Incoming {
    const { ledger } = this.node;
    return {
      payments: ledger.getUnclaimedForAccount(pub).map(u => ({ from: u.fromPub, amount: u.amount })),
      nfts: ledger.getUnclaimedNftsForAccount(pub).map(u => ({ from: u.fromPub, tokenId: u.tokenId })),
    };
  }

  // ── NFTs ──────────────────────────────────────────────────────────────────

  /** `contentRef`: usually a file's CID, but any text may be it. */
  async mintNft(o: { owner: string; contentRef: string; meta?: Record<string, string> }): Promise<{ tokenId: string }> {
    return { tokenId: (await this.payments.mintNft(o.owner, o.contentRef, o.meta)).tokenId };
  }
  /** Gives it to a username or public key; the receiver's node takes it in by itself. */
  transferNft(o: { from: string; tokenId: string; to: string }): Promise<Block> { return this.payments.transferNft(o.from, o.tokenId, o.to); }
  /** Destroys it for good. */
  burnNft(o: { owner: string; tokenId: string }): Promise<Block> { return this.payments.burnNft(o.owner, o.tokenId); }
  /** Takes in an NFT of {@link listIncoming} at once instead of waiting for the node. */
  claimNft(o: { owner: string; tokenId: string }): Promise<Block> { return this.payments.claimNft(o.owner, o.tokenId); }
  /** The NFTs an account owns, as far as this device holds the chains. */
  listNfts(owner: string): Nft[] { return this.node.ledger.getNftsOwnedBy(owner); }
  /** Received, but its transfer is not shown to this device yet: not owned, and not movable, until it is. */
  listPendingNfts(owner: string): { tokenId: string }[] { return this.node.ledger.getPendingNftsForAccount(owner).map(p => ({ tokenId: p.tokenId })); }

  // ── Files ─────────────────────────────────────────────────────────────────

  /** Stores a file, gives it to its holders and enters it in its owner's record. Private unless `visibility` is 'public'. */
  publishFile(data: Uint8Array, o: PublishOptions): Promise<PublishedFile> { return this.files.publish(data, o); }
  /** Puts a new version in place of an own file; the holders drop the old one. It keeps the old one's visibility, name and type unless told otherwise. */
  replaceFile(cid: string, data: Uint8Array, o?: Partial<PublishOptions>): Promise<PublishedFile> { return this.files.replace(cid, data, o); }
  /** Deletes an own file here, at its holders and at the relays. Cannot be undone. */
  removeFile(cid: string, owner?: string): Promise<void> { return this.files.remove(cid, owner); }
  /** Gives an own file to its holders again. */
  redistributeFile(cid: string, owner?: string): Promise<{ sentTo: number; warning?: string }> { return this.files.redistribute(cid, owner); }
  /** What publishing a file of this size costs, before anything is signed. */
  estimatePublish(size: number, owner: string): PublishEstimate { return this.files.estimate(size, owner); }
  /** Waits until enough holders have shown that they keep the file, so this device may be switched off. */
  waitUntilSafe(cid: string, timeoutMs?: number): Promise<{ safe: boolean; copies: number }> { return this.files.waitUntilSafe(cid, timeoutMs); }
  /** An account's own files, newest first. `before`: the `publishedAt` of the last one of the page before. */
  listMyFiles(owner: string, page: Page = {}): OwnFile[] { return this.files.list(owner, { ...page, limit: pageSize(page.limit) }); }

  /** Reads a whole file. A private one needs `owner`, an account registered here. For a large one, {@link openFile}. */
  async readFile(cid: string, o: { owner?: string } = {}): Promise<FileContent> {
    const { stream, visibility, ...meta } = await this.openFile(cid, o);
    return { data: new Uint8Array(await new Response(stream as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer()), ...meta, visibility };
  }

  /** Reads a file piece by piece, so that a large one is never in memory as a whole. */
  async openFile(cid: string, o: { owner?: string } = {}): Promise<FileStream> {
    const keys = this.readKeys(o.owner);
    await this.node.prepareRead(cid, keys);
    const r = await this.node.store.retrieveStream(cid, keys);
    if (!r) throw new NeuronError('NOT_FOUND', 'No device that has this file answered, or it is private to another account');
    return { stream: r.stream, ...about(r.meta), visibility: r.meta.encrypted ? 'private' : 'public' };
  }

  /**
   * Is the file on this device, and what does it say of itself? Asks the network for the description if it is not here, for some seconds;
   * with `localOnly` it asks nobody.
   */
  async checkFile(cid: string, o: { owner?: string; localOnly?: boolean } = {}): Promise<FileCheck> {
    const keys = this.readKeys(o.owner), { store } = this.node;
    if (o.localOnly && !await store.hasLocalBlock(cid)) return { here: false };
    if (!o.localOnly) await this.node.prepareRead(cid, keys);
    const r = await store.checkAvailability(cid, keys);
    return { here: r.available, ...(r.meta ? about(r.meta) : {}) };
  }

  /** Files announced in the network, asked of the relays and verified: by CID, by owner, or the newest. */
  async lookupFiles(o: { cid?: string; owner?: string; limit?: number } = {}): Promise<FileRecord[]> {
    return (await this.node.lookupFiles({ ...o, limit: Math.min(pageSize(o.limit), FILE_QUERY_LIMIT_MAX) })).records;
  }

  // ── Offering storage ──────────────────────────────────────────────────────

  /** Offers space on this device to others under `account`, or changes how much. Paid from the storers' fees for each day the checks are passed. */
  async serveStorage(o: { account: string; capacityGB: number }): Promise<void> {
    const r = await this.node.registerStorage(o.account, o.capacityGB, keysOf(this.node, o.account));
    if (!r.success) throw refusal(r.error);
  }
  /** Stops offering it. */
  async stopServing(account: string): Promise<void> {
    const r = await this.node.deregisterStorage(account, keysOf(this.node, account));
    if (!r.success) throw refusal(r.error);
  }
  /** Providers this device knows, best first. `live`: only those seen serving now, the ones that count as copies. */
  listStorageProviders(o: { live?: boolean; limit?: number } = {}): StorageProvider[] {
    const { ledger } = this.node;
    return (o.live ? ledger.liveStorageProviders() : ledger.getStorageProviders()).slice(0, pageSize(o.limit));
  }
  /** What an account stores, what it pays and until when that is covered. Null: this device does not hold its chain. */
  getStorageAccount(pub: string): StorageAccount | null { return this.node.storage.storageAccount(pub); }
  /** What an account registered here has earned by keeping files. Null: the relays did not all say. */
  async getStoragePay(pub: string): Promise<StoragePay | null> {
    keysOf(this.node, pub);
    return await this.node.storage.payFigures(pub) ?? null;
  }

  // ── Blocks ────────────────────────────────────────────────────────────────

  /** A block of a chain this device holds. */
  getBlock(hash: string): Block | undefined { return this.node.ledger.getBlock(hash); }
  /** Any block, asked of the relays if it is not here; its hash and signature are checked. Null: no relay has it. */
  async lookupBlock(hash: string): Promise<Block | null> { return this.getBlock(hash) ?? await this.node.fetchNetworkBlock(hash); }
  /** 'unknown' for a block this device does not hold. */
  getBlockStatus(hash: string): BlockStatus { return this.node.ledger.getBlockStatus(hash); }
  /** An account's blocks as far as this device holds them, newest first. `before`: the index of the last one of the page before. */
  getChain(pub: string, { limit, before = Infinity }: Page = {}): Block[] {
    return this.node.ledger.getAccountChain(pub).filter(b => b.index < before).slice(-pageSize(limit) || Infinity).reverse();
  }
  /** Blocks of the chains this device holds, newest first. */
  getRecentBlocks(limit = 50): Block[] { return this.node.ledger.getRecentBlocks(pageSize(limit)); }

  private readKeys(owner: string | undefined): KeyPair | undefined {
    if (owner !== undefined) return keysOf(this.node, owner);
    if (!this.node.store.isStarted()) throw new NeuronError('NOT_STARTED', 'The node is not started');
    return undefined;
  }
}

const about = (m: ContentMeta): { mimeType: string; size: number; name?: string } => ({ mimeType: m.mimeType, size: m.size, ...(m.name ? { name: m.name } : {}) });
