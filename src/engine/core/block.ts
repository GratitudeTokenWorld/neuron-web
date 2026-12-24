import { hashJson, type Hex } from './hash.js';
import { sign, verify } from './keys.js';
import { getShard, DEFAULT_NUM_SHARDS } from './partition.js';
import { AccountAccumulator } from './accumulator.js';
import type { TypedAttestation } from './attestation.js';
import type { IdentityCommitment } from './identity.js';
import { encodeBlock } from './block-codec.js';

/** The stored/sent form (binary, block-codec.ts); the hash stays over canonicalContent. */
export { encodeBlock, decodeBlock } from './block-codec.js';

/**
 * Per-account append-only chains. Each block carries the `accumulatorRoot` of
 * its chain since the latest permanent checkpoint (accumulator.ts) and its `shard`
 * (so routing needs only the header). ARCHITECTURE.md §4.1.
 */

export const GENESIS_PREV: Hex = '0'.repeat(64);

/**
 * Free mint per verified human on open: 1M UNIT in milli-UNIT (DECISIONS #34,
 * aligned 2026-12-19, D5). The one definition — the app's grant and `STAKE_CAP`
 * derive from it.
 */
export const MINT_AMOUNT = 1_000_000_000n;

export type BlockType =
  | 'open'
  | 'send'
  | 'receive'
  | 'update'
  // Native NFTs (ARCHITECTURE.md §4.2): transferred like a payment, claim-on-receive.
  | 'nft-mint'
  | 'nft-send'
  | 'nft-receive'
  | 'nft-burn'
  // Storage economy (content/provider-ledger.ts, ARCHITECTURE.md §9). Liveness
  // is observed service, never a block.
  | 'storage-register'
  | 'storage-deregister'
  | 'storage-settle'
  // D2: the account declares what it asks the network to keep (content/storage-charge.ts).
  | 'storage-commit'
  // Chain retention step 2: a k-cosigned statement of the parent's state (checkpoint.ts).
  | 'checkpoint'
  // D21: the sender takes back its own unclaimed send after the recall horizon, refereed (send-outcome.ts).
  | 'recall'
  // Sub-accounts (sub-accounts.ts): a device/domain key's genesis, delegated by its main key — no
  // attestation, no mint, one human with its main …
  | 'sub-open'
  // … and the main's revocation of one: cut at an index, its funds moved to the main.
  | 'sub-revoke';

/** The receipt shape as it appears on the wire (mirrors `content/read-receipts.ts`). */
export interface ReadReceiptWire {
  reader: string;
  provider: string;
  counter: number;
  bytesTotal: number;
  readsTotal: number;
  lastLatencyMs: number;
  ts: number;
}

/** Payload for the `storage-*` block types (`canonicalJson` sorts nested keys). */
export interface StoragePayload {
  /** register: declared capacity in GB — an upper bound offered, not usage. */
  capacityGB?: number;
  /** register: stable device id. Custody is per-device, not per-account. */
  deviceId?: string;
  /**
   * register: DECLARATIONS, never trusted alone — they seed calibration
   * (`content/calibration.ts`); bandwidth is planned against what probers observe.
   */
  deviceClass?: string;
  declaredConcurrency?: number;
  /**
   * settle: the reader-signed receipts the payout is derived from. Carried IN the
   * block so any node re-derives the same amount — validation must not depend on
   * state a node happens to hold, or an honest block is rejected mid-chain.
   * Bounded by `MAX_RECEIPTS_PER_SETTLEMENT`; the overflow rolls to the next period.
   */
  receipts?: ReadonlyArray<{ receipt: ReadReceiptWire; signature: string }>;
  /** settle: the settlement period, strictly increasing per account. */
  periodIndex?: number;
  /** settle: root of the off-chain service record (what it served). */
  serviceRoot?: string;
  /**
   * commit: Merkle-sum root of the publish record (`content/publish-commitment.ts`),
   * whose total is the block's `storedBytes`.
   */
  publishRoot?: string;
  /** commit: how many files the publish record lists. */
  fileCount?: number;
}

/** The signed content of a block (everything except the derived root/hash/sig). */
export interface BlockContent {
  accountId: Hex;
  index: number;
  type: BlockType;
  previousHash: Hex;
  shard: number;
  timestamp: number;
  balance: bigint;
  // open-only
  identityCommitment?: IdentityCommitment;
  attestations?: TypedAttestation[];
  // send-only
  recipient?: Hex;
  // receive-only
  sourceHash?: Hex;
  // send/receive
  amount?: bigint;
  // update-only: signed metadata patch to the account record (string→string).
  updates?: Record<string, string>;
  // nft-*: tokenId (all); contentRef + nftMeta (mint only). Reuses recipient/sourceHash.
  tokenId?: Hex;
  contentRef?: string;
  nftMeta?: Record<string, string>;
  // Denormalized counterparty for display without holding its chain; the name is a
  // point-in-time snapshot. recipientName on (nft-)send; senderPub/Name on (nft-)receive.
  recipientName?: string;
  senderPub?: Hex;
  senderName?: string;
  // storage-*: provider payload. On storage-settle, `amount` is the minted milli-UNIT.
  storage?: StoragePayload;
  /**
   * Every linked block (D2, content/storage-charge.ts): `storedBytes` is the
   * account's storage state after this block — carried unchanged from the
   * parent, set only by a `storage-commit` (absent = 0); `storageCharge` is the
   * milli-UNIT BURNED for holding the parent's `storedBytes` from the parent's
   * timestamp to this one (absent = 0). An open block carries neither.
   */
  storedBytes?: number;
  storageCharge?: bigint;
  /** checkpoint-only: the cosigned record's exact bytes, hex (engine/core/checkpoint.ts). */
  checkpoint?: Hex;
  /** recall and sub-revoke: the referees' record's exact bytes, hex (send-outcome.ts; sub-cut.ts). */
  outcome?: Hex;
  /** sub-open-only: the main account's key, the label, and the main key's signature over `delegationPayload`. */
  parent?: Hex;
  label?: string;
  delegation?: Hex;
  /** sub-revoke-only: the last index of the sub's chain the main honours (`recipient` = the sub, `sourceHash` = that block). */
  cutIndex?: number;
}

export interface Block extends BlockContent {
  /** Merkle root over the chain's current segment, this block included (accumulator.ts: it restarts at a permanent checkpoint). */
  accumulatorRoot: Hex;
  /** Content hash — the block's canonical id; the next block's `previousHash`. */
  hash: Hex;
  /** Signature by `accountId` over (hash, accumulatorRoot). */
  signature: Hex;
}

/** Build the canonical content object that gets hashed (stable across nodes). */
function canonicalContent(c: BlockContent): Record<string, unknown> {
  const out: Record<string, unknown> = {
    accountId: c.accountId,
    index: c.index,
    type: c.type,
    previousHash: c.previousHash,
    shard: c.shard,
    timestamp: c.timestamp,
    balance: c.balance.toString(),
  };
  if (c.type === 'open') {
    out.identityCommitment = c.identityCommitment;
    out.attestations = c.attestations;
  } else if (c.type === 'send') {
    out.recipient = c.recipient;
    out.amount = c.amount?.toString();
    out.recipientName = c.recipientName;
  } else if (c.type === 'receive') {
    out.sourceHash = c.sourceHash;
    out.amount = c.amount?.toString();
    out.senderPub = c.senderPub;
    out.senderName = c.senderName;
  } else if (c.type === 'update') {
    out.updates = c.updates;
  } else if (c.type === 'nft-mint') {
    out.tokenId = c.tokenId;
    out.contentRef = c.contentRef;
    out.nftMeta = c.nftMeta;
  } else if (c.type === 'nft-send') {
    out.tokenId = c.tokenId;
    out.recipient = c.recipient;
    out.recipientName = c.recipientName;
  } else if (c.type === 'nft-receive') {
    out.tokenId = c.tokenId;
    out.sourceHash = c.sourceHash;
    out.senderPub = c.senderPub;
    out.senderName = c.senderName;
  } else if (c.type === 'nft-burn') {
    out.tokenId = c.tokenId;
  } else if (
    c.type === 'storage-register' || c.type === 'storage-deregister'
  ) {
    out.storage = c.storage;
  } else if (c.type === 'storage-settle') {
    // Receipts AND minted amount are both signed: any node re-derives the amount
    // from the receipts and compares it with what the signer committed to.
    out.storage = c.storage;
    out.amount = c.amount?.toString();
  } else if (c.type === 'storage-commit') {
    out.storage = c.storage;
  } else if (c.type === 'checkpoint') {
    out.checkpoint = c.checkpoint;
  } else if (c.type === 'recall') {
    out.sourceHash = c.sourceHash;
    out.amount = c.amount?.toString();
    out.outcome = c.outcome;
  } else if (c.type === 'sub-open') {
    out.parent = c.parent;
    out.label = c.label;
    out.delegation = c.delegation;
  } else if (c.type === 'sub-revoke') {
    out.recipient = c.recipient;
    out.sourceHash = c.sourceHash;
    out.cutIndex = c.cutIndex;
    out.amount = c.amount?.toString();
    out.outcome = c.outcome;
  }
  if (c.type !== 'open' && c.type !== 'sub-open') {
    // Signed on every linked block: unsigned, a relay could restate an account's
    // storage state or charge in transit.
    out.storedBytes = c.storedBytes;
    out.storageCharge = c.storageCharge?.toString();
  }
  return out;
}

export function computeContentHash(content: BlockContent): Hex {
  return hashJson(canonicalContent(content));
}

/** Canonical message signed by the account over a block. */
function blockSigningMessage(hash: Hex, accumulatorRoot: Hex): string {
  return `block ${hash} ${accumulatorRoot}`;
}

/**
 * Hash, sign, then append to the account's accumulator (mutates it). Signing
 * and encoding come first: a signer that throws (a wrong key format), or a
 * block the codec cannot carry (a field outside the type's encoding, a
 * malformed key), must leave the accumulator as it was, or every later block
 * carries a root peers refuse — and a block that cannot be stored or sent
 * would strand the chain behind it.
 */
export function createBlock(
  content: BlockContent,
  signerPriv: Hex,
  accumulator: AccountAccumulator,
): Block {
  const hash = computeContentHash(content);
  const accumulatorRoot = accumulator.rootWith({ hash, type: content.type, timestamp: content.timestamp });
  const signature = sign(blockSigningMessage(hash, accumulatorRoot), signerPriv);
  const block = { ...content, accumulatorRoot, hash, signature };
  encodeBlock(block);
  accumulator.append(block);
  return block;
}

/**
 * Hash + signature check in isolation. Does NOT prove the accumulator root
 * matches the chain — that is light-verify's inclusion proofs.
 */
export function verifyBlock(block: Block): boolean {
  if (computeContentHash(block) !== block.hash) return false;
  return verifyBlockSignature(block);
}

/** Signature-only check; does NOT re-derive the content hash. */
export function verifyBlockSignature(block: Block): boolean {
  return verify(block.signature, blockSigningMessage(block.hash, block.accumulatorRoot), block.accountId);
}

export interface OpenAccountParams {
  accountId: Hex;
  identityCommitment: IdentityCommitment;
  attestations: TypedAttestation[];
  timestamp: number;
  balance?: bigint;
  numShards?: number;
}

/** Convenience builder for the genesis open block. */
export function createOpenBlock(
  params: OpenAccountParams,
  signerPriv: Hex,
  accumulator: AccountAccumulator,
): Block {
  const content: BlockContent = {
    accountId: params.accountId,
    index: 0,
    type: 'open',
    previousHash: GENESIS_PREV,
    shard: getShard(params.accountId, params.numShards ?? DEFAULT_NUM_SHARDS),
    timestamp: params.timestamp,
    balance: params.balance ?? MINT_AMOUNT,
    identityCommitment: params.identityCommitment,
    attestations: params.attestations,
  };
  return createBlock(content, signerPriv, accumulator);
}
