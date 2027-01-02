/**
 * What a node remembers between runs, as the network layer uses it: the
 * browser keeps it in IndexedDB (p2p/store.ts), a server in files
 * (storage-node/file-records.ts). DOM- and Node-free, so both sides import it.
 */

import type { Block as EngineBlock } from '../engine/core/block';
import type { KnownRelayRecord } from './p2p/known-relays';
import type { StoredStart } from './node/chain-starts';

export interface TrackedCidRecord {
  cid: string;
  ownerPub: string;
  additionalCids: string[];
  confirmedProviders: string[];
  lastDistributed: number;
  /** The owner's newest publish of this CID (storage/types.ts → TrackedCid.publishedAt). */
  publishedAt?: number;
  /** Holders the owner assigned (storage/types.ts → TrackedCid.assigned). */
  assignedProviders?: string[];
  /** What the holders have proven (storage/types.ts → TrackedCid.proofs). */
  proofs?: Record<string, { human?: string; groups?: Record<string, number> }>;
  /** The holder list last published (storage/types.ts → TrackedCid.listed). */
  listed?: { holders: string[]; standIns?: string[]; at: number; shrunkAt?: number; toldAt?: number };
  /** Who keeps which slice (storage/types.ts → TrackedCid.slices). */
  slices?: { lists: Array<{ cid: string; size: number; pieces: string }>; numbers: Array<[string, number]>; placed?: boolean };
  /** Who held it before it changed over (storage/types.ts → TrackedCid.was). */
  was?: { holders: string[]; standIns: string[]; since: number; slices?: TrackedCidRecord['slices']; settled?: boolean };
  /** storage/types.ts → TrackedCid.changedAt, letGo. */
  changedAt?: number;
  letGo?: boolean;
}

export interface FileIndexRecord {
  cid: string;
  sizeBytes: number;
  mimeType?: string;
  timestamp: number;
  uploaderPub: string;
  /** An own withdrawal at `timestamp`, kept so a replayed older announcement is refused (storage/own-files.ts). */
  removed?: boolean;
  /** engine/content/file-index.ts → FileRecord. */
  upTo?: number;
  /** No archive has shown this own withdrawal yet: it is told again until one does. Local only. */
  untold?: true;
  /** Stored unencrypted, so its holders may be listed (D32 (a)). Local only, never announced; absent = not public. */
  public?: true;
  /** engine/content/file-index.ts → FileRecord. */
  slices?: boolean;
  formAt?: number;
  /** Another device of the account said so. Local only. */
  formAdopted?: true;
}

export type EngineBlockMeta = { seenAt?: number; claimShown?: boolean };

export interface NodeRecords {
  /**
   * Gossip a block only once its save resolves. A server sets it: a block peers hold that its restart loses forks its
   * chain. Not the browser, where a failing IndexedDB would silently stop every payment.
   */
  readonly saveBeforeGossip?: boolean;
  open(): Promise<void>;
  getAccountVersionCounter(): number;
  getEngineBlockVersionCounter(): number;

  loadKnownRelays(): Promise<KnownRelayRecord[]>;
  putKnownRelay(record: KnownRelayRecord): Promise<void>;
  deleteKnownRelay(addr: string): Promise<void>;

  getAccount(pub: string): Promise<Record<string, unknown> | undefined>;
  putAccount(acc: Record<string, unknown>): Promise<void>;
  /** Our own record, stamped with the next account version; returns what was written. */
  putOwnAccount(clean: Record<string, unknown>, generation: number): Record<string, unknown>;
  loadAccount(pub: string, generation: number): Promise<Record<string, unknown> | null>;
  loadAccounts(generation: number): Promise<Map<string, Record<string, unknown>>>;
  loadChangedAccounts(sinceVersion: number, generation: number): Promise<Map<string, Record<string, unknown>>>;

  putKeyBlob(entry: Record<string, unknown>): Promise<void>;
  loadKeyBlob(pub: string): Promise<Record<string, unknown> | null>;
  newestKeyBlobByUsername(username: string): Promise<Record<string, unknown> | null>;

  saveTrackedCid(record: TrackedCidRecord): Promise<void>;
  loadTrackedCids(): Promise<TrackedCidRecord[]>;
  deleteTrackedCid(cid: string): Promise<void>;

  /** Rejects if the record is not written. */
  saveFileIndexRecord(record: FileIndexRecord): Promise<void>;
  loadFileIndex(): Promise<FileIndexRecord[]>;
  deleteFileIndexRecord(cid: string): Promise<void>;

  /** Stamps the next engine-block version; a receive keeps its first `seenAt` and any claim shown (S42). Rejects when it was not written. */
  saveEngineBlock(block: EngineBlock, seenAt?: number): Promise<void>;
  markEngineClaimShown(receiveHash: string): Promise<void>;
  loadEngineBlockMeta(): Promise<Map<string, EngineBlockMeta>>;
  loadAllEngineBlocks(): Promise<EngineBlock[]>;
  loadEngineBlocksSince(sinceVersion: number): Promise<EngineBlock[]>;
  engineBlockBytesAfter(accountId: string, haveIndex: number): Promise<Uint8Array[]>;

  loadChainStarts(): Promise<StoredStart[]>;
  saveChainStart(row: StoredStart): Promise<void>;
  deleteChainStart(pub: string): Promise<void>;

  /** Wipes everything a reset wipes (known relays stay) and the engine-block watermark. */
  clearForReset(): Promise<void>;
}

/**
 * A record from an EARLIER generation describes an account a reset destroyed;
 * serving it once routed a transfer to a dead pub. Unstamped records count as current.
 */
export function isCurrentGeneration(acc: Record<string, unknown>, generation: number): boolean {
  return !(typeof acc._gen === 'number' && acc._gen < generation);
}

/** Sorted by (accountId, index) so opens precede dependents. */
export function sortEngineBlocks(blocks: EngineBlock[]): EngineBlock[] {
  return blocks.sort((a, b) => a.accountId === b.accountId ? a.index - b.index : (a.accountId < b.accountId ? -1 : 1));
}
