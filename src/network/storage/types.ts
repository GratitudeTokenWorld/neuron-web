/**
 * Wire shapes and shared state types for the storage subsystem.
 */

import type { HeldBefore } from './change-over';
import type { HolderProof } from './holder-proofs';
import type { SlicedFile } from './slice-files';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { presenceRepostMs } from '../../engine/content/presence';

// Every cadence is a FRACTION of the timing profile, never wall-clock, or the
// compressed `fast` profile would look broken (SCREENING.md §8).
/**
 * How often scores are re-emitted to the UI so time-based figures stay current,
 * and presence re-posted — the cadence relays list providers for discovery by.
 */
export const statsRefreshMs = presenceRepostMs;   // 30 min at production timing
export const spotCheckBaseMs = () => Math.max(10_000, STORAGE_EPOCH_MS / 24); // 1 h at production timing
export const receiptWindowMs = () => STORAGE_EPOCH_MS;                // one epoch of rolling receipts

export interface StorageReceipt {
  [key: string]: unknown;
  /** Provider that served the content */
  providerPub: string;
  /** Peer that retrieved and signed the receipt */
  requesterPub: string;
  cid: string;
  latencyMs: number;
  success: boolean;
  timestamp: number;
  /** Engine signature by requesterPub over `receiptSigningPayload` (providerSmokeAddr included). */
  signature: string;
  /** Provider's smoke address — signed; trusted for routing only on a self-receipt. */
  providerSmokeAddr?: string;
  /** On a self-receipt: whom the copy is held for — signed; a holder is admitted only for its owner. */
  ownerPub?: string;
  /** 1-indexed response rank among all providers checked in this spot-check round (1 = fastest) */
  responseRank?: number;
  /** Total number of providers checked in this spot-check round */
  totalProviders?: number;
  /** Actual bytes stored by this provider after caching — lets other nodes update free-space stats immediately */
  actualStoredBytes?: number;
}

export interface CacheRequest {
  [key: string]: unknown;
  cid: string;
  /** Additional CIDs that must also be cached (e.g. contentCid inside a meta envelope) */
  additionalCids?: string[];
  /**
   * Holders with a LIVE lease this CID already has (not merely confirmed —
   * SCREENING.md §6). Providers ignore the request once it reaches `redundancyTarget`.
   */
  confirmedProviderCount?: number;
  /**
   * The owner's target holder count (demand is observed by the OWNER, so it
   * travels with the request). ⚠ Attacker-written: receivers clamp it to
   * MAX_REPLICA_TARGET.
   */
  redundancyTarget?: number;
  /** Fallback fetch sources for new holders if the uploader is unreachable. */
  confirmedProviderSmokeAddrs?: string[];
  /**
   * The file is kept in slices (docs/research/2027-01-01/pieces.md §10) and this is the holder's number: `additionalCids` are
   * the slice lists, then the slice of this number of each part. For one holder alone, as nobody else gets the number.
   */
  slices?: { lists: number; number: number };
  /** Public keys of providers selected to cache this CID */
  targetProviders: string[];
  uploaderPub: string;
  /** Uploader's smoke address to pull from; omitted once its copy is released. */
  uploaderSmokeAddr?: string;
  /**
   * Where the holder sends its receipt: the owner's smoke address now, set even
   * once its copy is released (DECISIONS.md D8 — no topic carries receipts).
   */
  replyAddr?: string;
  /**
   * The uploader's open block (binary, base64: `blockToBase64`). Outside the signature, and
   * needs no signature: holders check it opens `uploaderPub`'s own chain under
   * the consensus identity rule, which makes the claim attested (claims.ts, D18).
   */
  ownerOpen?: string;
  timestamp: number;
  /** Engine signature by uploaderPub over `cachePayload`: every field but `ownerOpen`, and the network. */
  signature: string;
}

export interface DeleteRequest {
  /** All CIDs to delete (meta + content) */
  cids: string[];
  ownerPub: string;
  timestamp: number;
  /**
   * Engine signature by ownerPub over `deletePayload`. Valid forever once
   * captured — holders also require it to postdate the owner's own records
   * they acted on (withdrawal-clock.ts).
   */
  signature: string;
}

export interface ReplaceRequest {
  [key: string]: unknown;
  /** Primary old CID being replaced */
  oldCid: string;
  /** Additional old CIDs to drop (e.g. old inner contentCid) */
  oldAdditionalCids?: string[];
  /** New primary CID to cache */
  newCid: string;
  /** Additional new CIDs to cache (e.g. new inner contentCid) */
  newAdditionalCids?: string[];
  ownerPub: string;
  /** Smoke Hub address of the owner - providers use this to fetch new blocks via WebRTC */
  uploaderSmokeAddr?: string;
  /** The owner's open block, as on CacheRequest.ownerOpen. */
  ownerOpen?: string;
  /** As on CacheRequest.replyAddr. Unsigned here, like `uploaderSmokeAddr`: a wrong one loses a receipt, or a pull of bytes that are hash-checked. */
  replyAddr?: string;
  timestamp: number;
  /** Engine signature by ownerPub over `replacePayload` — both CID lists, additional CIDs included. */
  signature: string;
}

/** An own CID tracked for redundancy. `confirmedProviders` is "ever confirmed" — count live via liveHolderCount. */
export interface TrackedCid {
  ownerPub: string;
  confirmedProviders: Set<string>;
  additionalCids: string[];
  lastDistributed: number;
  /**
   * Newest time this node published the CID as its owner (signed a cache
   * request, or staged it) — persisted, so a restart still refuses a delete
   * signed before it (withdrawal-clock.ts).
   */
  publishedAt?: number;
  /**
   * Holders the owner's own selection named in a cache request for this CID —
   * the only ones that may be admitted (D6/D7: count only assigned holders, so
   * a stranger's key cannot become one by signing a receipt). Capped
   * (confirmed-holders.ts → noteAssigned); absent on records saved before it.
   */
  assigned?: Set<string>;
  /**
   * What each confirmed holder has proven — its human and backing keys
   * (holder-proofs.ts) — as last saved, so a restart neither waits for a relay
   * to show them again nor lets a holder drop a declaration.
   */
  proofs?: Record<string, HolderProof>;
  /**
   * The holder list a relay last took, and its timestamp (holder-list-publisher.ts)
   * — persisted, so a restart does not publish every list again. `shrunkAt`: since
   * when the proven set is smaller, kept so short sessions add up to the wait.
   * `toldAt`: when it was last sent to the holders themselves.
   */
  listed?: { holders: string[]; standIns?: string[]; /** Of a file in slices: the numbers beside them. */ numbers?: number[]; at: number; shrunkAt?: number; toldAt?: number };
  /** Others keep it in slices, each holder another one (slice-files.ts). `additionalCids` stays what the file is made of. */
  slices?: SlicedFile;
  /** It is changing over from whole copies to slices or back, and these hold it the old way (change-over.ts). Gone once a list names the new ones. */
  was?: HeldBefore;
  /** When it last changed over, or was given up on. */
  changedAt?: number;
  /** This device has let the parts of a file in slices go. Not set again before it has brought one back: the same bytes here later are another file's. */
  letGo?: boolean;
}

/** The blocks besides the root that every holder of the file has alike, so their answers about them can be compared. */
export const sharedParts = (t: TrackedCid): readonly string[] => (t.slices ? t.slices.lists.map(l => l.cid) : t.additionalCids);

/**
 * Storage messages, delivered POINT TO POINT to the parties they name
 * (DECISIONS.md D8): a cache, delete or replace request to its holders, a
 * receipt to the owner, or that the file is still coming (coming.ts), a holder list to those it names, a call to a stand-in
 * (watch.ts, stand-in.ts) — over smoke at the recipient's presence address
 * (smoke/storage-channel.ts: the signalling channel), never on a topic.
 */
export type StorageMessageKind = 'cache' | 'delete' | 'replace' | 'receipt' | 'coming' | 'list' | 'stand-in';

// Shape checks only, before a handler that verifies the signature.
type Rec = Record<string, unknown>;
export const isStorageReceipt = (r: Rec): boolean => !!(r.providerPub && r.requesterPub && r.cid);
export const isCacheRequest = (r: Rec): boolean => !!(r.cid && r.uploaderPub && Array.isArray(r.targetProviders));
export const isDeleteRequest = (r: Rec): boolean => !!(Array.isArray(r.cids) && r.ownerPub && r.signature);
export const isReplaceRequest = (r: Rec): boolean => !!(r.oldCid && r.newCid && r.ownerPub && r.signature);
