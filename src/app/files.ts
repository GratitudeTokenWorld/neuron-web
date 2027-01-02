/**
 * A person's files, each as one operation: publish, replace, remove, give out again. The caller sees one CID; the blocks inside a file stay in here.
 * What every path keeps: a file that is given out is in its owner's signed record, or it is on no line and its holders take it for a spare
 * (ARCHITECTURE.md §9, S77). No DOM.
 */
import type { KeyPair } from '../core/crypto';
import type { NeuronNode } from '../network/node';
import { dayFee, PERIOD_DAYS, raiseFee } from '../engine/content/escrow';
import { FREE_TIER_BYTES } from '../engine/content/storage-price';
import { keysOf } from './accounts';
import { NeuronError } from './errors';

export type Visibility = 'private' | 'public';

export interface PublishOptions {
  /** The account it belongs to; its key must be registered here. */
  owner: string;
  mimeType: string;
  name?: string;
  /** Who can read it: its owner, or anybody who has the CID. Private unless it says 'public'. */
  visibility?: Visibility;
}

export interface OwnFile {
  cid: string;
  owner: string;
  size: number;
  mimeType?: string;
  /** Absent if another device published it, so that this one cannot tell. */
  visibility?: Visibility;
  publishedAt: number;
  /** Copies whose holders this device knows to be there now. Absent if another device looks after the file. */
  copies?: number;
  /** Holders that ever showed it, those gone since included. Not copies. */
  copiesEver?: number;
}

export interface PublishedFile extends OwnFile {
  name?: string;
  visibility: Visibility;
  /** Holders it was sent to; 0 without a warning: it is still being prepared, and goes out by itself. Being sent is not being kept: {@link Files.waitUntilSafe}. */
  sentTo: number;
  /** True if the account had this very file already: the same bytes, name, type and visibility are the same file. */
  again: boolean;
  /** Why it could not be sent to all it should; it is stored here and goes out later. Of a replacement also why the old version may still be there; removing that one again is safe, and NOT_FOUND then says that it is gone. */
  warning?: string;
}

export interface PublishEstimate {
  /** Is there room for it on at least two devices now? If not, `warning` says what is missing. With room, a warning says that the account cannot pay for keeping it. */
  canPlace: boolean;
  /** True: publishing it now would throw NO_PROVIDERS, for space is short in the network; `warning` says what helps. */
  refused?: true;
  warning?: string;
  /** Milli-UNIT burned when it is published, and paid for each 30 days it is kept. Both 0 while others keep no more for the account than is free: 10 GB (1 GB of files in ten copies, nearly 2 GB in slices) for a person who offers 12.5 GB of space and shows it, 1 GB for others. */
  burnedNow: bigint;
  feePer30Days: bigint;
}

type Described = { contentCid?: string; streamChunks?: { cid: string }[]; encrypted?: boolean; size?: number; mimeType?: string; name?: string };

/** The blocks a file is made of besides its root, by its own description. */
const partsOf = (m: Described | undefined): string[] => m?.streamChunks?.length ? m.streamChunks.map(c => c.cid) : m?.contentCid ? [m.contentCid] : [];

export class Files {
  constructor(private readonly node: Pick<NeuronNode, 'store' | 'storage' | 'ledger' | 'localKeys' | 'distributeContent' | 'deleteContent'>) {}

  /** Stores it here, sends it to its holders and enters it in the owner's record; the storage fee then counts it. */
  async publish(data: Uint8Array, o: PublishOptions): Promise<PublishedFile> {
    const keys = keysOf(this.node, o.owner), visibility = visibilityOf(o.visibility);
    await this.mustFit(o.owner, data);
    const { cid, parts } = await this.put(data, o, visibility, keys);
    const sent = await this.node.distributeContent([cid, ...parts], o.owner, keys);
    return this.record(cid, data.length, o, visibility, keys, sent);
  }

  /** A new version in place of `cid`, whose copies its holders drop. As visible as the old one unless told otherwise. */
  async replace(cid: string, data: Uint8Array, o: Partial<PublishOptions> = {}): Promise<PublishedFile> {
    const owner = this.ownerOf(cid, o.owner), keys = keysOf(this.node, owner), old = await this.describe(cid, keys);
    const visibility = o.visibility === undefined ? this.known(cid, old) ?? 'private' : visibilityOf(o.visibility);
    const next = { owner, mimeType: o.mimeType ?? old?.mimeType ?? 'application/octet-stream', name: o.name ?? old?.name };
    const { storage } = this.node;
    await this.mustFit(owner, data, storage.keptOf(cid) ?? storage.keptOfNew(old?.size ?? 0));
    const { cid: fresh, parts } = await this.put(data, next, visibility, keys);
    const before = [cid, ...await this.blocksOf(cid, keys, old)], sent = await this.node.distributeContent([fresh, ...parts], owner, keys);
    const file = await this.record(fresh, data.length, next, visibility, keys, sent);
    // Last, so that wherever this stops one of the two is whole and listed. What the new one lists too stays (StorageManager.notShared).
    if (fresh !== cid) {
      // The new one is out and recorded: a caller told that this failed would publish it again.
      try { await this.node.deleteContent(before, owner, keys); } catch (e) { return { ...file, warning: [file.warning, `The old version may still be there: ${e instanceof Error ? e.message : String(e)}`].filter(Boolean).join(' ') }; }
    }
    return file;
  }

  /** Deletes it here and asks its holders and the relays to: signed, and not to be taken back. */
  async remove(cid: string, owner?: string): Promise<void> {
    const pub = this.ownerOf(cid, owner ?? this.node.storage.ownerOfUnwritten(cid)), keys = keysOf(this.node, pub);
    await this.node.deleteContent([cid, ...await this.blocksOf(cid, keys)], pub, keys);
  }

  async dropHere(cid: string): Promise<void> {
    if (!this.node.store.isStarted()) throw new NeuronError('NOT_STARTED', 'The node is not started');
    for (const c of this.node.storage.dropsHere(cid)) await this.node.store.deleteBlock(c);
  }

  /** Sends a file that is stored here to its holders again. */
  async redistribute(cid: string, owner?: string): Promise<{ sentTo: number; warning?: string }> {
    const pub = this.ownerOf(cid, owner), keys = keysOf(this.node, pub);
    const sent = await this.node.distributeContent([cid, ...await this.blocksOf(cid, keys)], pub, keys);
    return { sentTo: sent.providers.length, ...(sent.error ? { warning: sent.error } : {}) };
  }

  /** What publishing `size` more bytes costs this account, before anything is signed. */
  estimate(size: number, owner: string): PublishEstimate {
    if (!Number.isSafeInteger(size) || size < 0) throw new NeuronError('INVALID_INPUT', 'A size in whole bytes is needed');
    const { ledger, storage } = this.node, account = storage.storageAccount(owner), now = account?.localStoredBytes ?? 0, then = now + storage.keptOfNew(size), { feasible, warning } = ledger.checkPublishFeasibility(storage.shareOfNew(size)), why = storage.noRoomFor(owner, size);
    // What is free for it may be less than what the chain takes no fee for (core/storage-lock.ts `whenFree`).
    const free = ledger.freeBytesOf(owner, true), fee = (kept: number): bigint => dayFee(kept > free ? kept + FREE_TIER_BYTES - free : 0);
    const burnedNow = raiseFee(Math.max(now, account?.storedBytes ?? 0), then), period = BigInt(PERIOD_DAYS) * fee(then), has = BigInt(ledger.getAccountBalance(owner)) + (account?.lockedMilli ?? 0n) - burnedNow;
    // A lock of more than is stored needs a period's fee (escrow.ts `lockError`).
    const poor = free < FREE_TIER_BYTES && period > 0n && has < period ? `Only part of your files will be looked after: ${Number(period) / 1000} UNIT are needed for 30 days of what is not free. Offer space, or receive UNIT.` : undefined, say = warning ?? poor;
    return {
      ...(why ? { canPlace: false, refused: true as const, warning: why } : { canPlace: feasible, ...(say ? { warning: say } : {}) }),
      burnedNow, feePer30Days: period - BigInt(PERIOD_DAYS) * fee(now),
    };
  }

  /** Waits until enough devices have shown that they keep it, so this one may be switched off. */
  async waitUntilSafe(cid: string, timeoutMs?: number): Promise<{ safe: boolean; copies: number }> {
    const { handedOff, live } = await this.node.storage.awaitHandoff(cid, timeoutMs);
    return { safe: handedOff, copies: live };
  }

  /** The owner's files, newest first; `before`: the `publishedAt` of the last one of the page before. */
  list(owner: string, { limit = 100, before = Infinity }: { limit?: number; before?: number } = {}): OwnFile[] {
    const { storage } = this.node;
    return [...storage.getFileIndex().values()].filter(r => r.uploaderPub === owner && r.timestamp < before)
      .sort((a, b) => b.timestamp - a.timestamp).slice(0, Math.max(0, limit)).map(r => this.own(r.cid)!);
  }

  /** One of the files of the accounts here; undefined for any other. */
  own(cid: string): OwnFile | undefined {
    const { storage } = this.node, r = storage.getFileIndex().get(cid);
    if (!r) return undefined;
    const mine = storage.partsOf(cid) !== undefined, copies = storage.holderCounts(cid);   // mine: sent out from this device
    return {
      cid, owner: r.uploaderPub, size: r.sizeBytes, mimeType: r.mimeType, publishedAt: r.timestamp,
      ...(r.public || mine ? { visibility: r.public ? 'public' as const : 'private' as const } : {}),
      ...(mine ? { copies: copies.live, copiesEver: copies.ever } : {}),
    };
  }

  private ownerOf(cid: string, said?: string): string {
    const recorded = this.node.storage.getFileIndex().get(cid)?.uploaderPub, owner = recorded ?? said;
    if (!owner || (said && said !== owner)) throw new NeuronError('NOT_FOUND', 'This file is not one of this account');
    return owner;
  }

  /** Before anything is stored or signed: a file nobody has room for would cost its fee and stay on this device. */
  private async mustFit(owner: string, data: Uint8Array, instead = 0): Promise<void> {
    if (!(data instanceof Uint8Array) || !this.node.store.isStarted()) return;   // refused for that, by `put`
    const why = await this.node.storage.askRoomFor(owner, data.length, instead);
    if (why) throw new NeuronError('NO_PROVIDERS', why);
  }

  private async put(data: Uint8Array, o: { mimeType: string; name?: string }, visibility: Visibility, keys: KeyPair): Promise<{ cid: string; parts: string[] }> {
    if (!(data instanceof Uint8Array)) throw new NeuronError('INVALID_INPUT', 'The file must be a Uint8Array');
    const about = { mimeType: o.mimeType, name: o.name }, { store } = this.node;
    const { cid, meta } = visibility === 'public' ? await store.storeWithMetaPublic(data, about) : await store.storeWithMeta(data, about, keys);
    return { cid, parts: partsOf(meta) };
  }

  private async record(
    cid: string, size: number, o: { owner: string; mimeType: string; name?: string }, visibility: Visibility, keys: KeyPair, sent: { providers: string[]; error?: string },
  ): Promise<PublishedFile> {
    const again = this.node.storage.getFileIndex().has(cid);
    await this.node.storage.announceFile(cid, size, o.mimeType, o.owner, keys, visibility === 'public');
    return {
      cid, owner: o.owner, size, mimeType: o.mimeType, name: o.name, visibility, publishedAt: this.node.storage.getFileIndex().get(cid)?.timestamp ?? Date.now(),
      copies: this.node.storage.holderCounts(cid).live, sentTo: sent.providers.length, again, ...(sent.error ? { warning: sent.error } : {}),
    };
  }

  /** Its own description, from here or from a holder; none if it cannot be read now. */
  private async describe(cid: string, keys: KeyPair): Promise<Described | undefined> {
    return (await this.node.store.checkAvailability(cid, keys).catch(() => undefined))?.meta;
  }

  /** As this device sent it out, which stays known when the description is gone; else as the file describes itself. */
  private async blocksOf(cid: string, keys: KeyPair, described?: Described): Promise<string[]> {
    return this.node.storage.partsOf(cid) ?? partsOf(described ?? await this.describe(cid, keys));
  }

  private known(cid: string, m: Described | undefined): Visibility | undefined {
    if (this.node.storage.getFileIndex().get(cid)?.public || m?.encrypted === false) return 'public';
    return m ? 'private' : undefined;
  }
}

/** Private unless it plainly says public: 'Public' or a misspelt option must not publish openly, nor pass for a choice. */
function visibilityOf(v: Visibility | undefined): Visibility {
  if (v === undefined || v === 'private' || v === 'public') return v ?? 'private';
  throw new NeuronError('INVALID_INPUT', "visibility is 'private' or 'public'");
}
