/**
 * NeuronChain dApp API — a stable facade over NeuronNode for dApps.
 *
 *   const api = new NeuronChainAPI('testnet');
 *   await api.start();
 *   await api.send(fromPub, toPub, 100_000, keys);                 // milli-UNIT
 *   const { cid } = await api.storeContent(bytes, 'image/jpeg', keys);
 *   await api.mintNft(fromPub, cid, { name: 'x' }, engineKeys);     // native NFT
 *   api.on('block:confirmed', (block) => console.log(block));
 *
 * Smart contracts are NOT available: deployContract/callContract are deliberate
 * stubs that always return an error (no contract VM — ARCHITECTURE.md §4.2).
 * Use the native NFT methods for ownership.
 */

import { NeuronNode } from '../network/node';
import type { SignerKeys } from '../ledger/engine-ledger';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { formatUNIT, parseUNIT } from '../core/dag-block';
import type { Block } from '../engine/core/block';
import { KeyPair } from '../core/crypto';
import { NetworkType, StorageProvider } from '../core/dag-ledger';
import { ContentMeta, StreamChunk } from '../network/smoke-store';
import { EventEmitter } from '../core/events';

export { formatUNIT, parseUNIT };
export type { ContentMeta, StreamChunk };

export interface ContentHandle {
  /** Meta CID (SHA-256) — e.g. an NFT's contentRef */
  cid: string;
  /** Inner content CID for small files — pass with cid to distributeContent */
  contentCid?: string;
  /**
   * Chunk CIDs for large files (> 8 MB) stored in OPFS.
   * Pass [cid, ...chunkCids] to distributeContent so providers cache all chunks.
   */
  chunkCids?: string[];
  /** true when the file uses the OPFS streaming path (size > 8 MB) */
  isStream: boolean;
  /** Original byte length before encryption */
  size: number;
  mimeType: string;
  timestamp: number;
}

export type { StorageProvider };

export class NeuronChainAPI extends EventEmitter {
  private node: NeuronNode;

  constructor(network: NetworkType = 'testnet') {
    super();
    this.node = new NeuronNode(network);
    // Each must have an emitter behind NeuronNode — a declared event that never
    // fires is a silent bug in every dApp waiting on it. `contract:*` are the
    // exception: deliberate deferred stubs (ARCHITECTURE.md §4.2).
    const events = [
      'block:added', 'block:confirmed', 'block:rejected',
      // Ledger: a committee quorum finalized a block ({ hash }).
      'block:final',
      'account:synced', 'peer:connected', 'peer:disconnected',
      'contract:deployed', 'contract:executed', 'contract:error',
      'inbox:signal', 'auto:received', 'resync',
      // A local account claimed an NFT sent to it ({ from, tokenId }).
      'nft:received',
      // Ledger: a register/deregister block was applied.
      'storage:registered', 'storage:deregistered',
      // This node, as a holder: cached content, replaced it, or deleted it on
      // its owner's withdrawal ({ ownerPub, cids }).
      'storage:cached', 'storage:replaced', 'storage:deleted',
      'node:started', 'node:stopped',
    ];
    for (const ev of events) {
      this.node.on(ev, (...args: unknown[]) => this.emit(ev, ...args));
    }
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  async start(): Promise<void> { await this.node.start(); }
  async stop(): Promise<void>  { await this.node.stop(); }

  getStats() { return this.node.getStats(); }
  get network(): NetworkType { return this.node.ledger.network; }

  // ── Keys ──────────────────────────────────────────────────────────────────

  /** Register a local key so the node can auto-receive */
  registerKey(pub: string, keys: KeyPair): void {
    this.node.addLocalKey(pub, keys);
  }

  // ── Accounts ─────────────────────────────────────────────────────────────

  getBalance(pub: string): number { return this.node.ledger.getAccountBalance(pub); }
  getBalanceFormatted(pub: string): string { return formatUNIT(this.getBalance(pub)); }

  getAccount(pub: string) { return this.node.ledger.getAccountByPub(pub); }
  getAccountByUsername(username: string) { return this.node.ledger.getAccountByUsername(username); }
  /** Synchronous, local-only. Prefer {@link resolveAccount} which also fetches
   *  unknown counterparties on demand (G1 — records are no longer gossiped). */
  resolveAddress(identifier: string): string | null { return this.node.ledger.resolveToPublicKey(identifier); }
  /** Resolve a username/accountId, fetching + verifying from a relay directory
   *  if unknown locally. Returns null if no relay has a verifiable record. */
  resolveAccount(identifier: string): Promise<string | null> { return this.node.resolveAccount(identifier); }

  // ── Transfers ─────────────────────────────────────────────────────────────

  /**
   * Send UNIT from one account to another.
   * `amount` is in milli-UNIT (use parseUNIT() to convert from display string).
   */
  async send(
    fromPub: string,
    toIdentifier: string,
    amount: number,
    keys: KeyPair,
  ): Promise<{ block?: Block; error?: string }> {
    // G1: records are not gossiped — resolve on demand so createSend's sync lookup succeeds.
    if (!(await this.node.resolveAccount(toIdentifier))) return { error: 'Recipient not found' };
    const signer = engineKeysFromAppPrivate(keys.priv);
    await this.node.checkpointBeforeSend(fromPub, signer, amount);   // D19: best effort
    const result = await this.node.ledger.createSend(fromPub, toIdentifier, amount, signer);
    if (!result.block) return result;
    const submitResult = await this.node.submitBlock(result.block);
    if (!submitResult.success) return { error: submitResult.error };
    return { block: result.block };
  }

  // ── Content storage (smoke - IndexedDB + HTTP-over-WebRTC) ───────────────

  /** Store any bytes encrypted under the account's content key; returns a ContentHandle. */
  async storeContent(
    data: Uint8Array,
    mimeType: string,
    keys: KeyPair,
    name?: string,
  ): Promise<ContentHandle> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    const result = await this.node.store.storeWithMeta(data, { mimeType, name }, keys);
    const chunks = result.meta.streamChunks;
    return {
      cid: result.cid,
      contentCid: result.meta.contentCid,
      chunkCids: chunks?.map(c => c.cid),
      isStream: !!chunks?.length,
      size: data.length, mimeType, timestamp: result.meta.timestamp,
    };
  }

  /** Retrieve and decrypt private content by CID. Throws if decryption fails. */
  async retrieveContent(cid: string, keys: KeyPair): Promise<Uint8Array> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    await this.node.prepareRead(cid, keys);
    const result = await this.node.store.retrieveWithMeta(cid, keys);
    if (!result) throw new Error(`Content not found or decryption failed: ${cid}`);
    return result.data;
  }

  /** Store public (unencrypted) content: anyone with the CID can read it. */
  async storeContentPublic(
    data: Uint8Array,
    mimeType: string,
    name?: string,
  ): Promise<ContentHandle> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    const result = await this.node.store.storeWithMetaPublic(data, { mimeType, name });
    const chunks = result.meta.streamChunks;
    return {
      cid: result.cid,
      contentCid: result.meta.contentCid,
      chunkCids: chunks?.map(c => c.cid),
      isStream: !!chunks?.length,
      size: data.length, mimeType, timestamp: result.meta.timestamp,
    };
  }

  /** Retrieve content stored with `storeContentPublic`. */
  async retrieveContentPublic(cid: string): Promise<Uint8Array> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    await this.node.prepareRead(cid);
    const result = await this.node.store.retrieveWithMetaPublic(cid);
    if (!result) throw new Error(`Content not found: ${cid}`);
    return result.data;
  }

  /**
   * Is content available locally? Reads only the manifest and probes the first
   * chunk. `isStream` = stored via OPFS (> 8 MB); use `retrieveStream` for those.
   */
  async checkAvailability(
    cid: string,
    keys?: KeyPair,
  ): Promise<{
    available: boolean;
    isStream: boolean;
    meta?: ContentMeta & { contentCid?: string; streamChunks?: StreamChunk[] };
  }> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    await this.node.prepareRead(cid, keys);
    return this.node.store.checkAvailability(cid, keys);
  }

  /**
   * Pull-based stream of decrypted (or raw) chunks: each 8 MB chunk is read and
   * decrypted only when pulled. Small files come as one chunk; undefined if not found.
   */
  async retrieveStream(
    cid: string,
    keys?: KeyPair,
  ): Promise<{
    stream: ReadableStream<Uint8Array>;
    meta: ContentMeta & { contentCid?: string; streamChunks?: StreamChunk[] };
  } | undefined> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    await this.node.prepareRead(cid, keys);
    return this.node.store.retrieveStream(cid, keys);
  }

  /** Retrieve public or private content: tries decryption (with keys), then a public read. */
  async retrieveContentAuto(
    cid: string,
    keys?: KeyPair,
  ): Promise<{ data: Uint8Array; mimeType: string; size: number; wasEncrypted: boolean } | undefined> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    await this.node.prepareRead(cid, keys);
    const result = await this.node.store.retrieveAuto(cid, keys);
    if (!result) return undefined;
    return {
      data: result.data,
      mimeType: result.meta.mimeType,
      size: result.meta.size,
      wasEncrypted: result.wasEncrypted,
    };
  }

  /**
   * Delete locally, stop tracking the file, and send caching providers a signed
   * delete (they verify the owner's signature, and ignore it for a copy you
   * re-published after signing it). Pass the meta CID first and the inner
   * content CID if known. Each holder that drops it raises `storage:deleted` on its own node.
   */
  async deleteContent(cids: string[], ownerPub: string, keys: KeyPair): Promise<void> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    return this.node.deleteContent(cids, ownerPub, keys);
  }

  /**
   * Replace content network-wide: old CIDs deleted locally, a signed
   * ReplaceRequest tells holders to drop them and cache the new ones, which also
   * go out via the normal CacheRequest path. Store the new data first, then pass
   * both handles' [cid, contentCid].
   */
  async replaceContent(
    oldCids: string[],
    newCids: string[],
    ownerPub: string,
    keys: KeyPair,
  ): Promise<{ providers: string[]; error?: string }> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    return this.recorded(newCids, ownerPub, keys, () => this.node.replaceContent(oldCids, newCids, ownerPub, keys));
  }

  /**
   * Distributes, and enters the file in its owner's signed record: only a file in it is on a line, and a holder treats one on no line as a spare
   * (ARCHITECTURE.md §9). Described before it is sent out, while its first block is surely here. Public only if it is readable without a key.
   */
  private async recorded<T>(cids: string[], owner: string, keys: KeyPair, distribute: () => Promise<T>): Promise<T> {
    const { store, storage } = this.node, [cid] = cids;
    if (!cid || storage.getFileIndex().get(cid)?.uploaderPub === owner) return distribute();
    const { meta } = await store.checkAvailability(cid, keys);
    let size = meta?.size;
    if (!Number.isSafeInteger(size) || size! < 0) {      // JSON and text have no description
      size = 0;
      for (const c of cids) size += await store.blockSize(c) ?? 0;
    }
    const result = await distribute();
    await storage.announceFile(cid, size!, meta?.mimeType, owner, keys, meta?.encrypted === false);
    return result;
  }

  /** Store a JSON object encrypted. Returns CID. */
  async storeJSON(data: unknown, keys: KeyPair): Promise<string> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    return this.node.store.storeJSON(data, keys);
  }

  /** Retrieve and decrypt a JSON object. */
  async retrieveJSON<T>(cid: string, keys: KeyPair): Promise<T | undefined> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    await this.node.prepareRead(cid, keys);
    return this.node.store.retrieveJSON<T>(cid, keys);
  }

  /** Store raw text (HTML, CSS, JS, markdown) encrypted. Returns CID. */
  async storeText(text: string, keys: KeyPair): Promise<string> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    return this.node.store.storeText(text, keys);
  }

  async retrieveText(cid: string, keys: KeyPair): Promise<string | undefined> {
    if (!this.node.store.isStarted()) throw new Error('Node not started');
    await this.node.prepareRead(cid, keys);
    return this.node.store.retrieveText(cid, keys);
  }

  // ── Smart Contracts (deliberate stubs — no contract VM) ───────────────────

  /** ⚠ Deferred stub — there is no contract VM (ARCHITECTURE.md §4.2); always returns an error. */
  async deployContract(name: string, code: string, fromPub: string, keys: KeyPair): Promise<{ contractId?: string; error?: string }> {
    const result = await this.node.ledger.createDeploy(fromPub, name, code, keys);
    if (!result.block) return { error: result.error };
    const submitResult = await this.node.submitBlock(result.block);
    if (!submitResult.success) return { error: submitResult.error };
    return { contractId: result.block.hash };
  }

  /** ⚠ Deferred stub, as deployContract; always returns an error. */
  async callContract(
    contractId: string,
    method: string,
    args: unknown[],
    fromPub: string,
    keys: KeyPair,
  ): Promise<{ block?: Block; error?: string }> {
    const result = await this.node.ledger.createCall(fromPub, contractId, method, args, keys);
    if (!result.block) return { error: result.error };
    const submitResult = await this.node.submitBlock(result.block);
    if (!submitResult.success) return { error: submitResult.error };
    return { block: result.block };
  }

  /** Always undefined: no contract can be deployed (see deployContract). */
  getContractState(contractId: string): Record<string, unknown> | undefined {
    return this.node.ledger.contracts.get(contractId)?.state;
  }

  /** Always empty: no contract can be deployed (see deployContract). */
  listContracts(): { id: string; name: string; owner: string; deployedAt: number }[] {
    return Array.from(this.node.ledger.contracts.entries()).map(([id, c]) => ({
      id, name: c.name, owner: c.owner, deployedAt: c.deployedAt,
    }));
  }

  // ── Native NFTs ──────────────────────────────────────────────────────────────
  // Native ownership keys on the account chain, not contracts. `keys` is the
  // engine signer for `fromPub`.

  /** Mint an NFT bound to a content CID + metadata; returns its tokenId. */
  async mintNft(fromPub: string, contentRef: string, meta: Record<string, string>, keys: SignerKeys): Promise<{ tokenId?: string; error?: string }> {
    const result = await this.node.ledger.createMintNft(fromPub, contentRef, meta, keys);
    if (!result.block) return { error: result.error };
    const sub = await this.node.submitBlock(result.block);
    if (!sub.success) return { error: sub.error };
    return { tokenId: result.tokenId };
  }

  /** Transfer an owned NFT to a recipient (username or pubkey). */
  async transferNft(fromPub: string, tokenId: string, toIdentifier: string, keys: SignerKeys): Promise<{ ok?: boolean; error?: string }> {
    const wait = await this.node.checkpointBeforeNftSend(fromPub, keys, tokenId);   // D24
    if (wait) return { error: wait };
    const result = await this.node.ledger.createTransferNft(fromPub, tokenId, toIdentifier, keys);
    if (!result.block) return { error: result.error };
    const sub = await this.node.submitBlock(result.block);
    if (!sub.success) return { error: sub.error };
    return { ok: true };
  }

  /** Permanently destroy an owned NFT. */
  async burnNft(fromPub: string, tokenId: string, keys: SignerKeys): Promise<{ ok?: boolean; error?: string }> {
    const result = await this.node.ledger.createBurnNft(fromPub, tokenId, keys);
    if (!result.block) return { error: result.error };
    const sub = await this.node.submitBlock(result.block);
    if (!sub.success) return { error: sub.error };
    return { ok: true };
  }

  /** NFTs an account received whose transfer is not shown here yet: not owned, and not movable, until it is. */
  listPendingNfts(ownerPub: string): { tokenId: string; receiveHash: string; sourceHash: string }[] {
    return this.node.ledger.getPendingNftsForAccount(ownerPub);
  }

  /** NFTs currently owned by an account (with content CID + metadata). */
  listNfts(ownerPub: string): { tokenId: string; contentRef: string; meta: Record<string, string>; minter: string }[] {
    return this.node.ledger.getNftsOwnedBy(ownerPub);
  }

  // ── Decentralised storage ledger ──────────────────────────────────────────

  /**
   * Register as a storage provider (a storage-register block); StorageManager
   * then runs presence, custody sampling and the daily checks while the node runs.
   */
  async registerStorage(pub: string, capacityGB: number, keys: KeyPair): Promise<{ success: boolean; error?: string }> {
    return this.node.registerStorage(pub, capacityGB, keys);
  }

  /** Leave the storage ledger (a storage-deregister block). */
  async deregisterStorage(pub: string, keys: KeyPair): Promise<{ success: boolean; error?: string }> {
    return this.node.deregisterStorage(pub, keys);
  }

  /**
   * All registered providers, best score first — NOT lease-filtered, so it
   * includes providers whose lease has lapsed. Use getLiveStorageProviders()
   * for the set that counts toward redundancy.
   */
  getStorageProviders(): StorageProvider[] {
    return this.node.ledger.getStorageProviders();
  }

  /** Providers whose liveness lease holds now (observed service). */
  getLiveStorageProviders(): StorageProvider[] {
    return this.node.ledger.liveStorageProviders();
  }

  /** Get a specific provider's live profile (undefined if not registered). */
  getStorageProvider(pub: string): StorageProvider | undefined {
    return this.node.ledger.storageProviders.get(pub);
  }

  /**
   * Distribute CIDs to up to 10 providers, who fetch them over HTTP-over-WebRTC
   * and pin them. Pass both the meta CID and contentCid. Returns the chosen pubs. The file joins the owner's signed
   * record, which its storage fee is counted from: a `storage-commit` follows.
   */
  async distributeContent(cids: string | string[], uploaderPub: string, keys: KeyPair): Promise<{ providers: string[]; error?: string }> {
    return this.recorded([cids].flat(), uploaderPub, keys, () => this.node.distributeContent(cids, uploaderPub, keys));
  }

  // ── Block explorer ────────────────────────────────────────────────────────

  getBlock(hash: string): Block | undefined { return this.node.ledger.getBlock(hash); }
  getChain(pub: string): readonly Block[] { return this.node.ledger.getAccountChain(pub); }
  getRecentBlocks(limit = 50): Block[] { return this.node.ledger.getRecentBlocks(limit); }
  getLedgerStats() { return this.node.ledger.getStats(); }
}
