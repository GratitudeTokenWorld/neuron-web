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
import { generateKeyPair, type KeyPair } from '../core/crypto';
import type { NetworkType, StorageProvider } from '../core/dag-ledger';
import type { Block } from '../engine/core/block';
import type { FileRecord } from '../engine/content/file-index';
import { FILE_QUERY_LIMIT_MAX } from '../engine/content/file-index';
import { encodeJoinRequest, joinFingerprint, newJoinRequest, parseJoinRequest } from '../engine/core/join-request';
import { engineAccountId, engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { relayPeerIdFromAddr } from '../network/p2p/known-relays';
import { useRelays } from '../network/p2p/relay-info';
import type { ContentMeta } from '../network/smoke-store';
import type { SpaceNow } from '../network/storage/upload-room';
import { openStreamUrl } from '../network/stream-sw';
import { MAX_OFFLINE_MS, STORAGE_EPOCH_MS, STORAGE_TICK_MS, storageTiming } from '../engine/content/provider-ledger';
import { identifier, keysOf } from '../app/accounts';
import { untilRelaysKnow } from '../app/devices';
import { NeuronError, refusal, ERRORS, type ErrorCode } from '../app/errors';
import { askToKeep, readDeviceSpace, type DeviceSpace } from '../app/device-space';
import { Files, type OwnFile, type PublishedFile, type PublishEstimate, type PublishOptions, type Visibility } from '../app/files';
import { type LabelCount, Labels, type LabelSubject } from '../app/labels';
import { Payments } from '../app/payments';
import { ApiEventSource, type ApiEvents } from './events';

export { formatUNIT, parseUNIT, parseUnitAmount, NeuronError, ERRORS };
export type { ApiEvents, Block, DeviceSpace, ErrorCode, FileRecord, KeyPair, LabelCount, LabelSubject, NetworkType, NodeStats, OwnFile, PublishedFile, PublishEstimate, PublishOptions, SpaceNow, StorageProvider, Visibility };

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
export interface FileCheck {
  here: boolean;
  mimeType?: string;
  size?: number;
  name?: string;
  visibility?: Visibility;
  /** In how many pieces a large file is kept: read it with {@link NeuronChainAPI.openFile}. Absent for one that is not. */
  pieces?: number;
}
export interface Device {
  pub: string;
  label: string;
  balance: number;
  revoked: boolean;
  /** Its last block that counts, once it is revoked. */
  cutAt?: number;
}
export interface Relay {
  address: string;
  /** The machine behind it; one relay may have several addresses. */
  peerId: string;
  lastSeen: number;
  failures: number;
  /** Is there a direct connection now? Without one it is still reached over https. */
  connected: boolean;
}
export interface Provider extends StorageProvider {
  /** Seen serving within the last lease, so its copies count. */
  live: boolean;
  /** Has this device read from it? If not, latency and pass rate are not measurements. */
  measured: boolean;
}
export interface StorageOffer extends Provider {
  /** Does the account serve from this device? Its space is of one device; the others only show it. */
  onThisDevice: boolean;
  /** Set by {@link NeuronChainAPI.leaveStorage}: it still serves and is paid, but takes in nothing new. */
  leaving: boolean;
  /** How large it may grow by itself, in GB. Null: it stays as it is. Known to the device that serves. */
  growToGB: number | null;
  /** GB of it that are empty and filled, to show others that the space is there; it goes when files need the room. Null: not this device's, or it cannot be filled. */
  filledGB: number | null;
}
export interface StorageClock {
  /** 'normal', or a faster one in development; all devices must have the same. */
  name: string;
  tickMs: number;
  epochMs: number;
  leaseMs: number;
}
export interface Page { limit?: number; before?: number }

/** Entries a list gives when nothing is said, and at most. */
const PAGE = 100, PAGE_MAX = 1_000;
const NOBODY_ANSWERED = 'No device that has this file answered, or it is private to another account';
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
  private readonly labels: Labels;
  private readonly events: ApiEventSource;

  /**
   * 'testnet' unless told otherwise. `relays`: others than the network's own, as multiaddrs that end in /p2p/ and the relay's peer id;
   * the same for the whole page. Who may confirm that an account is a person is fixed, whatever relays are used.
   */
  constructor(network: NetworkType | NeuronNode | { network?: NetworkType; relays?: readonly string[] } = 'testnet') {
    if (network instanceof NeuronNode) this.node = network;
    else {
      const o = typeof network === 'string' ? { network } : network;
      if (o.relays) try { useRelays(o.relays); } catch (e) { throw new NeuronError('INVALID_INPUT', (e as Error).message); }
      this.node = new NeuronNode(o.network ?? 'testnet');
    }
    this.files = new Files(this.node);
    this.payments = new Payments(this.node);
    this.labels = new Labels(this.node);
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
  listRelays(): Relay[] {
    const connected = new Set(this.node.connectedPeerIds());
    return this.node.getKnownRelays().map(r => ({ address: r.addr, peerId: r.peerId, lastSeen: r.lastSeen, failures: r.failCount, connected: connected.has(r.peerId) }));
  }
  /** Tells the network of a relay, signed by an account registered here. `address`: a multiaddr that ends in /p2p/ and its peer id. */
  async announceRelay(o: { address: string; by: string }): Promise<void> {
    const keys = keysOf(this.node, o.by);
    if (!relayPeerIdFromAddr(o.address)) throw new NeuronError('INVALID_INPUT', 'The address must end in /p2p/ and the peer id of the relay');
    await this.node.announceRelay(o.address, keys);
  }
  /** Takes an address off this device's list. It comes back if the relay is announced again. */
  forgetRelay(address: string): Promise<void> { return this.node.forgetRelay(address); }
  /** Asks again for what the accounts here may have missed. The node does this by itself; an app may when a person looks. */
  resync(): void { this.node.requestResync(); }
  /** Says again what this device holds, for an app that was asleep: a phone stops a hidden page's timers. */
  republish(): Promise<void> { return this.node.broadcastLocalState(); }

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
      pub, known, frozen: ledger.isEquivocated(pub), ...(username && username !== pub ? { username } : {}),
      ...(known ? { balance: ledger.getAccountBalance(pub), pending: ledger.getPendingCredit(pub) } : {}),
    };
  }

  /** The public key behind a username or key, asked of the relays and verified if this device does not know it. Null: no relay knows it. */
  resolveAccount(nameOrKey: string): Promise<string | null> { return this.node.resolveAccount(identifier(nameOrKey)); }
  /**
   * A key for an account of this app's own, under a person's: it spends what they send to it and nothing else, and they can cut it off.
   * Keep all of it before anything else. The person approves the request in their signer (`device.approve`) or under
   * Account, Devices, if `code` is the same there; {@link joinAsDevice} takes the answer. `label`: lowercase letters, digits and hyphens.
   */
  async createDeviceKey(label: string): Promise<{ keys: KeyPair; request: string; code: string; madeAt: number }> {
    const keys = await generateKeyPair(), pub = engineAccountId(keys.priv);
    try { return { keys, request: encodeJoinRequest(newJoinRequest(this.network, pub, label)), code: joinFingerprint(pub), madeAt: Date.now() }; } catch (e) { throw new NeuronError('INVALID_INPUT', (e as Error).message); }
  }
  /**
   * Writes that account's first block and registers its key. Returns its public key once a relay can look it up, since nobody can pay
   * an account no relay knows; NOT_ENOUGH_RELAYS when none can within half a minute. Safe to call again.
   */
  joinAsDevice(o: { keys: KeyPair; request: string; madeAt: number; answer: string }): Promise<string> {
    const pub = engineAccountId(o.keys.priv), going = this.#joining.get(pub) ?? this.#join(pub, o).finally(() => this.#joining.delete(pub));
    this.#joining.set(pub, going);
    return going;
  }
  readonly #joining = new Map<string, Promise<string>>();
  async #join(pub: string, o: { keys: KeyPair; request: string; madeAt: number; answer: string }): Promise<string> {
    const { request } = parseJoinRequest(o.request);
    if (request?.child !== pub) throw new NeuronError('INVALID_INPUT', 'This request was not made for this key');
    if (!Number.isSafeInteger(o.madeAt) || o.madeAt <= 0 || o.madeAt > Date.now()) throw new NeuronError('INVALID_INPUT', 'madeAt is the one createDeviceKey gave');
    if (!this.node.store.isStarted()) throw new NeuronError('NOT_STARTED', 'The node is not started');
    if (!this.node.ledger.getAccountHead(pub)) {
      // Dated when the key was made, not now: made again from an empty browser it is the same block. Two different first blocks would freeze the account.
      const { block, error } = this.node.ledger.openFromJoinAnswer(engineKeysFromAppPrivate(o.keys.priv), request, o.answer.trim(), o.madeAt);
      if (!block) throw refusal(error);
      await this.node.submitBlock(block);
    }
    this.registerKey(o.keys);
    await untilRelaysKnow(this.node, pub);
    return pub;
  }
  /** The devices and servers under an account, revoked ones included. */
  listDevices(pub: string): Device[] {
    return this.node.ledger.subAccountsOf(pub).map(d => ({ pub: d.pub, label: d.label, balance: d.balance, revoked: d.cutIndex !== undefined, ...(d.cutIndex !== undefined ? { cutAt: d.cutIndex } : {}) }));
  }

  // ── Payments ──────────────────────────────────────────────────────────────

  /** `amount`: whole milli-UNIT, never rounded (parseUNIT converts what a person typed). `to`: a username or public key. */
  send(o: { from: string; to: string; amount: number | bigint }): Promise<Block> { return this.payments.send(o.from, o.to, o.amount); }
  /** Payments of this account that nobody has taken yet, as far as this device knows, with the time from which each can be recalled. */
  listWaitingSends(pub: string): WaitingSend[] {
    const { ledger } = this.node;
    return ledger.ownUnclaimedSends(pub).map(b => ({
      sendHash: b.hash, to: b.recipient ?? '', amount: Number(b.amount), sentAt: b.timestamp, recallableAt: b.timestamp + ledger.checkpointPolicy.recallAfterMs,
    }));
  }
  /** The same list, once the relays were asked which of them were taken (at most once a minute). */
  async checkWaitingSends(pub: string): Promise<WaitingSend[]> { await this.node.lookForTaken(pub); return this.listWaitingSends(pub); }
  /** How long a payment waits before it can be recalled. */
  get recallAfterMs(): number { return this.node.ledger.checkpointPolicy.recallAfterMs; }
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
  listPendingNfts(owner: string): (Partial<Nft> & { tokenId: string })[] {
    const { ledger } = this.node;
    return ledger.getPendingNftsForAccount(owner).map(({ tokenId }) => ({ ...ledger.getNftInfo(tokenId), tokenId }));
  }

  // ── Files ─────────────────────────────────────────────────────────────────

  /** Stores a file, gives it to its holders and enters it in its owner's record. Private unless `visibility` is 'public'. */
  publishFile(data: Uint8Array, o: PublishOptions): Promise<PublishedFile> { return this.files.publish(data, o); }
  /** Puts a new version in place of an own file; the holders drop the old one. It keeps the old one's visibility, name and type unless told otherwise. */
  replaceFile(cid: string, data: Uint8Array, o?: Partial<PublishOptions>): Promise<PublishedFile> { return this.files.replace(cid, data, o); }
  /** Deletes an own file here, at its holders and at the relays. Cannot be undone. */
  removeFile(cid: string, owner?: string): Promise<void> { return this.files.remove(cid, owner); }
  /** Deletes only what this device has of a file: its holders keep theirs. For a file whose owner's key is no longer here. */
  dropLocalCopy(cid: string): Promise<void> { return this.files.dropHere(cid); }
  /** Gives an own file to its holders again. */
  redistributeFile(cid: string, owner?: string): Promise<{ sentTo: number; warning?: string }> { return this.files.redistribute(cid, owner); }
  /**
   * Is there space for new files, as the devices this one knows say? `short`: others may keep what is free for an account (`freeBytes` of its storage), or as much as its person keeps for them;
   * `full`: no new files. {@link publishFile} then throws NO_PROVIDERS and stores nothing.
   */
  getStorageSpace(): SpaceNow { return this.node.storage.spaceNow(); }
  /** What publishing a file of this size costs, before anything is signed. */
  estimatePublish(size: number, owner: string): PublishEstimate { return this.files.estimate(size, owner); }
  /** Waits until enough holders have shown that they keep the file, so this device may be switched off. */
  waitUntilSafe(cid: string, timeoutMs?: number): Promise<{ safe: boolean; copies: number }> { return this.files.waitUntilSafe(cid, timeoutMs); }
  /** An account's own files, newest first. `before`: the `publishedAt` of the last one of the page before. */
  listMyFiles(owner: string, page: Page = {}): OwnFile[] { return this.files.list(owner, { ...page, limit: pageSize(page.limit) }); }

  /** One of them. Undefined: it is not a file of an account registered here. */
  getMyFile(cid: string): OwnFile | undefined { return this.files.own(cid); }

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
    if (!r) throw new NeuronError('NOT_FOUND', NOBODY_ANSWERED);
    return { stream: r.stream, ...about(r.meta), visibility: r.meta.encrypted ? 'private' : 'public' };
  }

  /**
   * An address for the `src` of a video or audio element, which can seek in it: only what is played is read. Close it when
   * done. Browser only; `sw.js` of this package must be served at `/sw.js` of the page's own address.
   */
  async openStreamUrl(cid: string, o: { owner?: string } = {}): Promise<{ url: string; close(): void }> {
    const keys = this.readKeys(o.owner), { size, mimeType, pieces } = await this.checkFile(cid, o);
    if (size === undefined || !mimeType) throw new NeuronError('NOT_FOUND', NOBODY_ANSWERED);
    if (!pieces) throw new NeuronError('INVALID_INPUT', 'This file is small: read it with readFile');
    try { return await openStreamUrl(this.node.store, cid, { size, mimeType, keys }); } catch (e) { throw new NeuronError('INTERNAL', (e as Error).message); }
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
    return { here: r.available, ...(r.meta ? { ...about(r.meta), visibility: r.meta.encrypted ? 'private' : 'public', ...(r.isStream ? { pieces: r.meta.streamChunks!.length } : {}) } : {}) };
  }

  /** Files announced in the network, asked of the relays and verified: by CID, by owner, or the newest. */
  async lookupFiles(o: { cid?: string; owner?: string; limit?: number } = {}): Promise<FileRecord[]> {
    return (await this.node.lookupFiles({ ...o, limit: Math.min(pageSize(o.limit), FILE_QUERY_LIMIT_MAX) })).records;
  }

  /** How many files the relays hold records of: the most any one of them says. Null: none answered. */
  async countFiles(): Promise<number | null> {
    const { archiveTotals } = await this.node.lookupFiles({ limit: 1 });
    return archiveTotals.length ? Math.max(...archiveTotals) : null;
  }

  // ── Labels ────────────────────────────────────────────────────────────────

  /**
   * What people say of accounts (`{ account: publicKey }`) and public files (`{ file: cid }`), as the relays counted it this day, in the order asked. Each entry has the `label` (pornography,
   * violence, spam, scam or fake), `people` (1 stands for fewer than five, for the relays say no more), `lately` (how many of them in the last seven days, told the same way) and `self` (the account, or who
   * published the file, says so). It is what people say, not a fact, and no label does not mean safe. Null: too few relays answered. Of a file, {@link checkFile} must have shown that it is public.
   */
  getLabels(subjects: readonly LabelSubject[]): Promise<(LabelCount[] | null)[]> { return this.labels.of(subjects); }

  // ── Offering storage ──────────────────────────────────────────────────────

  /**
   * What the browser says of the space on this device, how much to offer, and whether it has run out of room. What a browser says it allows is often
   * no more than a polite number, so nothing here is a promise. Outside a browser the operator sets the limit, and there is nothing to say.
   */
  getDeviceSpace(): Promise<DeviceSpace> { return readDeviceSpace(this.node.storage.diskFullAt()); }
  /** Asks the browser not to delete what is stored here when the disk gets tight. Best from a click: some ask the person. True: it will keep it. */
  askToKeepStorage(): Promise<boolean> { return askToKeep(); }
  /**
   * Offers space on this device to others under `account`, or changes how much. Paid from the storers' fees for each day the checks are passed.
   * Also asks the browser to keep what is stored ({@link askToKeepStorage}). Offer what the device has: one that runs out takes in no more.
   *
   * `growToGB`: when four fifths of it are in use it doubles by itself, up to this. Without it, it stays as it is, whatever was said before; it
   * also ends when the disk turns out to be full.
   */
  async serveStorage(o: { account: string; capacityGB: number; growToGB?: number }): Promise<void> {
    void askToKeep();   // not waited for: a person may leave the question open
    const keys = keysOf(this.node, o.account), now = this.getStorageOffer(o.account);
    // Nothing of it is on the chain but its size: no block for the same one again.
    const r = now?.onThisDevice && now.capacityGB === o.capacityGB ? { success: true } : await this.node.registerStorage(o.account, o.capacityGB, keys);
    if (!r.success) throw refusal(r.error);
    this.node.storage.growth.set(o.account, o.growToGB !== undefined && o.growToGB > o.capacityGB ? o.growToGB : undefined);
  }
  /** Tells the network where this device is, so it can be asked for files. The node does it by itself, soon after {@link serveStorage} too. */
  async announceStorage(account: string): Promise<void> { await this.node.storage.broadcastStorageStats(account, keysOf(this.node, account)); }
  /**
   * Announces that this device will stop, so that others copy its files first. Until then it takes in nothing new, and still serves and is
   * paid; {@link getStorageCounted} says when no file counts on it, and {@link stopServing} ends it. `false` takes it back.
   */
  leaveStorage(account: string, leaving = true): void {
    keysOf(this.node, account);
    if (!this.getStorageOffer(account)?.onThisDevice) throw refusal('Not a registered storage provider');
    this.node.storage.leaveAs(account, leaving);
  }
  /** Whose files are paid for on this account's space, and how much that is, asked of the relays. Null: they did not all answer. */
  async getStorageCounted(account: string): Promise<{ people: number; bytes: number } | null> {
    keysOf(this.node, account);
    return await this.node.storage.countedOn(account) ?? null;
  }
  /** Stops offering it at once: files that counted on this device are a copy short until others have them. See {@link leaveStorage}. */
  async stopServing(account: string): Promise<void> {
    const r = await this.node.deregisterStorage(account, keysOf(this.node, account));
    if (!r.success) throw refusal(r.error);
    this.node.storage.growth.set(account, undefined);
  }
  /** What an account offers. Null: nothing, as far as this device knows. */
  getStorageOffer(account: string): StorageOffer | null {
    const { ledger, storage } = this.node, p = ledger.storageProviders.get(account);
    return p && p.capacityGB > 0 ? { ...this.provider(p), onThisDevice: !storage.registeredOnAnotherDevice(account), leaving: storage.leavingAs(account), growToGB: storage.growth.limitOf(account) ?? null, filledGB: storage.filledGB(account) } : null;
  }
  /** Providers this device knows, best first. `live`: only those seen serving now, the ones that count as copies. */
  listStorageProviders(o: { live?: boolean; limit?: number } = {}): Provider[] {
    const { ledger } = this.node;
    return (o.live ? ledger.liveStorageProviders() : ledger.getStorageProviders()).slice(0, pageSize(o.limit)).map(p => this.provider(p));
  }
  /** Asks the relays for providers this device does not know yet; {@link listStorageProviders} then has them. Returns how many they named. */
  lookupStorageProviders(): Promise<number> { return this.node.refreshStorageProviders(); }
  /** Deletes the files of others from this device: those it keeps for them and those it read. Returns how many. Own files stay. */
  async clearCache(): Promise<number> {
    this.readKeys(undefined);
    const n = await this.node.store.clearCached();
    void this.node.storage.broadcastStorageStatsForLocalProviders().catch(() => {});
    return n;
  }
  /** How long the storage network's steps take. */
  get storageClock(): StorageClock { return { name: storageTiming().name, tickMs: STORAGE_TICK_MS, epochMs: STORAGE_EPOCH_MS, leaseMs: MAX_OFFLINE_MS }; }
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

  private provider(p: StorageProvider): Provider {
    return { ...p, live: this.node.ledger.isProviderLive(p.pub), measured: this.node.storage.getReceipts(p.pub).length > 0 };
  }

  private readKeys(owner: string | undefined): KeyPair | undefined {
    if (owner !== undefined) return keysOf(this.node, owner);
    if (!this.node.store.isStarted()) throw new NeuronError('NOT_STARTED', 'The node is not started');
    return undefined;
  }
}

const about = (m: ContentMeta): { mimeType: string; size: number; name?: string } => ({ mimeType: m.mimeType, size: m.size, ...(m.name ? { name: m.name } : {}) });
