/**
 * Chain retention — what keeping financial history for 1 / 2 / 5 / 10 / 25
 * years (or forever) costs one device, one archive node and one full mirror.
 * (Lucian, 2026-12-19: "store it for 1 year only, for each account … see if we
 * can keep 10 years or more easily.") Write-up:
 * docs/research/2026-12-19/chain-retention.md.
 *
 * ## Hypotheses and falsifiers
 *
 * - **H-R1** — a human's OWN history is not what limits a device: ten years of
 *   a typical account fit a phone budget. *Falsified if* `deviceYearsFit` for
 *   the typical profile on the phone budget is below 10.
 * - **H-R2** — a machine account at one transaction a minute cannot keep even
 *   one year on an IoT-class budget, whatever the window. *Falsified if*
 *   `deviceYearsFit` for the machine profile on the IoT budget is ≥ 1.
 * - **H-R3** — under K-of-S rendezvous archival, the window sets the archive
 *   fleet size linearly and nothing else: per-node bytes are fixed by declared
 *   capacity. *Falsified if* fleet size is not ∝ window at fixed N.
 * - **H-R4** — "forever" violates the sustained invariant (ARCHITECTURE §1.1)
 *   in the shipping code twice over: bytes, and the reference accumulator's
 *   O(chain) work per appended block. *Falsified if* per-block accumulator work
 *   does not grow with chain length.
 * - **H-R5** — pruning block bodies breaks G2 head proofs and delta sync unless
 *   something replaces the pruned prefix. *Falsified if* a packet built from a
 *   pruned chain verifies, or a fresh store accepts a chain tail.
 *
 * ## Inputs
 *
 * MEASURED — block sizes are the bytes of real signed engine blocks built here
 * with the same fields `EngineLedger`'s creators write (src/ledger/engine-ledger.ts
 * createSend/createReceive/createUpdate/createMintNft/…/createStorageSettle),
 * validated by the engine's own `AccountStore` (signature, linkage, accumulator
 * root) and, for storage blocks, `ProviderLedger.validate`. Encodings: the
 * shipping binary one (core/block-codec.ts, since chain-retention step 1) as
 * the client IndexedDB row (network/p2p/store.ts `saveEngineBlock`), the gossip
 * message (libp2p-network.ts `publishEngineBlock`) and the relay archive file
 * record (relay/engine-blocks.ts `encodeArchiveFile`); canonical JSON (what the
 * hash covers); and, for comparison, the hex-in-JSON forms those three used
 * before (re-measured on the same blocks). Accumulator and codec timings are
 * this machine's. ASSUMED — activity profiles, population mixes, device budgets,
 * archive redundancy K and node capacities: every one is a parameter. DERIVED —
 * everything per year, per window, per N.
 *
 * Nothing here changes production code. `CheckpointCandidate` is a prototype of
 * a mechanism Lucian has not chosen, measured only for its size.
 *
 * The engine stays pure: the app ledger (src/ledger) is not imported, so its
 * per-type balance rules are mirrored, not run — the blocks below carry the
 * balances `checkLinkedBlock` would accept.
 */

import { generateKeyPair, sign, type KeyPair } from '../core/keys.js';
import { AccountAccumulator, MerkleTree } from '../core/accumulator.js';
import { createBlock, createOpenBlock, encodeBlock, decodeBlock, computeContentHash, type Block, type BlockContent, type StoragePayload } from '../core/block.js';
import { encodeBlockMessage } from '../core/block-codec.js';
import { deriveCommitment } from '../core/identity.js';
import { bytesToHex, canonicalJson, hashHex, hashJson, utf8ToBytes, type Hex } from '../core/hash.js';
import { buildPacketFromChain, verifyPacket } from '../core/counterparty-proof.js';
import { AccountStore } from '../node/account-store.js';
import { ProviderLedger, STORAGE_EPOCH_MS } from '../content/provider-ledger.js';
import { receiptPayload, type ReadReceipt } from '../content/read-receipts.js';
import { settlementOutcome, settlementPeriodMs, periodIndexAt, GB_BYTES } from '../content/storage-settlement.js';
import { castCommitteeVote, seatQuorum } from '../consensus/finality.js';
import { DEFAULT_NUM_SHARDS } from '../core/partition.js';
import { runArchivalScenario } from './archival.js';
import { attestAt } from '../core/test-identity.js';
import { identityPolicy } from '../core/trusted-attesters.js';
import { cosign, checkpointToHex, NO_STORAGE, type CheckpointStatement } from '../core/checkpoint.js';
import { MAX_ATTESTATION_TTL_MS } from '../core/attestation.js';
import { prunePlan } from '../core/pruning.js';

export const KB = 1024;
export const MB = 1024 * KB;
export const GB = 1024 * MB;
export const TB = 1024 * GB;
export const YEAR_MS = 365 * 24 * 3600 * 1000;

/** The shipping genesis grant in milli-UNIT (VERIFICATION_MINT_AMOUNT, src/core — app layer, so literal). */
const LEDGER_MINT = 1_000_000_000n;
/** Shipping quorum outside LOCAL_ONLY (src/ledger/engine/types.ts REQUIRED_ATTESTERS). */
const OPEN_ATTESTERS = 2;
/** ASSUMED field contents: a 12-character username, a 20-character NFT name, a UUID device id. */
const USERNAME_A = 'alice_wonder';
const USERNAME_B = 'bob_builder1';
const NFT_NAME = 'Sunset over the lake';
const DEVICE_ID = '3f2b8c1e-9a4d-4e7b-b6a2-5c0d8e1f2a3b';
/** ASSUMED typical amount (12.5 UNIT in milli-UNIT) — digits only change a few bytes. */
const AMOUNT = 12_500n;
/** ASSUMED storer state for the D2 blocks: 3 GB declared, a month's charge (AccountStore does not run the charge rule). */
const STORED_BYTES = 3 * 1024 ** 3;
const STORAGE_CHARGE = 166_667n;

// ── 1. Block sizes (MEASURED) ──────────────────────────────────────────────────

export interface BlockSize {
  /** Block type, plus the receipt count for settles. */
  label: string;
  type: Block['type'];
  /** canonicalJson bytes — what the hash covers (+ the three envelope fields). */
  canonical: number;
  /** The binary encoding (core/block-codec.ts): what is stored and sent. */
  binary: number;
  /** One client IndexedDB `engineblocks` row: key fields as text + the bytes (a proxy: IDB's own overhead is engine-specific). */
  idbRow: number;
  /** The engine-blocks gossip message `uv generation | block`, before libp2p framing. */
  gossip: number;
  /** One relay archive file record: `u8 len | network | u32 len | block`. */
  relayRow: number;
  /** BEFORE step 1: the IndexedDB row with `blockHex` = hex of the canonical bytes. */
  idbRowJson: number;
  /** BEFORE step 1: the gossip payload `{ blockHex, _gen }`. */
  gossipJson: number;
  /** BEFORE step 1: the relay archive row (`EngineRow` with `blockHex`) as serialised to disk. */
  relayRowJson: number;
  /** Binary bytes of accumulatorRoot + hash + signature (the per-block proof envelope). */
  envelope: number;
}

function json(v: unknown): number {
  return utf8ToBytes(JSON.stringify(v)).length;
}

/** The binary proof envelope: accumulatorRoot 32 + hash 32 + signature 64. */
export const BINARY_ENVELOPE = 32 + 32 + 64;
/** The network name every row carries (relay archive record, previous relay row). */
const NETWORK = 'testnet';

export function measureBlock(block: Block, label: string = block.type): BlockSize {
  const canonicalBytes = utf8ToBytes(canonicalJson(block));
  const binary = encodeBlock(block).length;
  const blockHex = bytesToHex(canonicalBytes);
  return {
    label,
    type: block.type,
    canonical: canonicalBytes.length,
    binary,
    idbRow: json({ hash: block.hash, accountId: block.accountId, index: block.index, _engVersion: 123_456 }) + binary,
    gossip: encodeBlockMessage(4, encodeBlock(block)).length,
    relayRow: 1 + NETWORK.length + 4 + binary,
    idbRowJson: json({ hash: block.hash, accountId: block.accountId, index: block.index, blockHex, _engVersion: 123_456 }),
    gossipJson: json({ blockHex, _gen: 1 }),
    relayRowJson: json({
      hash: block.hash, accountId: block.accountId, index: block.index, shard: block.shard,
      network: NETWORK, blockHex, type: block.type,
      ...(block.recipient ? { recipient: block.recipient } : {}),
      ...(block.tokenId ? { tokenId: block.tokenId } : {}),
    }),
    envelope: BINARY_ENVELOPE,
  };
}

export interface CodecTiming {
  label: string;
  /** µs per encodeBlock (median of `rounds` rounds of `reps`). */
  encodeUs: number;
  /** µs per decodeBlock. */
  decodeUs: number;
  /** µs per computeContentHash (canonicalJson + SHA-256) — what verifying a decoded block adds, before the signature. */
  hashUs: number;
}

/** MEASURED on this machine: codec cost per block, by type. */
export function measureCodecTiming(blocks: readonly { label: string; block: Block }[], reps = 200, rounds = 5): CodecTiming[] {
  const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
  const time = (f: () => void) => {
    const per: number[] = [];
    f(); // warm
    for (let r = 0; r < rounds; r++) {
      const t0 = performance.now();
      for (let i = 0; i < reps; i++) f();
      per.push(((performance.now() - t0) * 1000) / reps);
    }
    return median(per);
  };
  return blocks.map(({ label, block }) => {
    const bytes = encodeBlock(block);
    let sink = 0;
    const encodeUs = time(() => { sink += encodeBlock(block).length; });
    const decodeUs = time(() => { sink += decodeBlock(bytes).index; });
    const hashUs = time(() => { sink += computeContentHash(block).length; });
    void sink;
    return { label, encodeUs, decodeUs, hashUs };
  });
}

interface Chain {
  keys: KeyPair;
  blocks: Block[];
  acc: AccountAccumulator;
}

function head(c: Chain): Block {
  return c.blocks[c.blocks.length - 1]!;
}

function openChain(attesters: KeyPair[], ts: number): Chain {
  const keys = generateKeyPair();
  const acc = new AccountAccumulator();
  const commitment = deriveCommitment(hashHex(utf8ToBytes(`nullifier ${keys.pub}`)), keys.pub);
  const open = createOpenBlock({
    accountId: keys.pub,
    identityCommitment: commitment,
    attestations: attestAt(keys.pub, commitment, ts, { attesters }),
    timestamp: ts,
    balance: LEDGER_MINT,
  }, keys.priv, acc);
  return { keys, blocks: [open], acc };
}

function append(c: Chain, patch: Omit<BlockContent, 'accountId' | 'index' | 'previousHash' | 'shard'>): Block {
  const h = head(c);
  const block = createBlock({
    accountId: c.keys.pub, index: h.index + 1, previousHash: h.hash, shard: h.shard, ...patch,
  }, c.keys.priv, c.acc);
  c.blocks.push(block);
  return block;
}

function signedReceipt(reader: KeyPair, provider: Hex, bytesTotal: number, ts: number) {
  const receipt: ReadReceipt = { reader: reader.pub, provider, counter: 1, bytesTotal, readsTotal: 1, lastLatencyMs: 42, ts };
  return { receipt, signature: sign(receiptPayload(receipt), reader.priv) };
}

/**
 * A provider chain (open → storage-register → storage-settle carrying
 * `receipts` reader-signed receipts), every storage block accepted by the
 * shipping `ProviderLedger.validate` before it is measured.
 */
export function buildSettleChain(receipts: number, attesters: KeyPair[], ts: number): Chain {
  const c = openChain(attesters, ts);
  const ledger = new ProviderLedger();
  const register = append(c, {
    type: 'storage-register', timestamp: ts, balance: head(c).balance,
    storage: { capacityGB: 100, deviceId: DEVICE_ID },
  });
  const regErr = ledger.validate(register);
  if (regErr) throw new Error(regErr);
  ledger.apply(register);

  const periodIndex = periodIndexAt(ts, settlementPeriodMs(STORAGE_EPOCH_MS));
  const env = Array.from({ length: receipts }, () => signedReceipt(generateKeyPair(), c.keys.pub, GB_BYTES, ts));
  const storage: StoragePayload = { periodIndex, receipts: env, serviceRoot: hashHex(utf8ToBytes('service')) };
  const credit = ledger.settlementCredit({ accountId: c.keys.pub, storage } as unknown as Block);
  const outcome = settlementOutcome({
    claim: { creditedBytes: credit.payableBytes, distinctReaders: credit.distinctReaders, periodIndex },
  });
  const amount = BigInt(Math.max(1, outcome.minted));
  const settle = append(c, {
    type: 'storage-settle', timestamp: ts, balance: head(c).balance + amount, storage, amount,
  });
  const err = ledger.validate(settle);
  if (err) throw new Error(`settle refused by the shipping validator: ${err}`);
  return c;
}

export interface MeasuredChains {
  /** Account A: open, update, send, receive, nft-mint, nft-send, nft-receive, nft-burn, storage-register, storage-commit. */
  a: Chain;
  /** Account B, the counterparty. */
  b: Chain;
  sizes: BlockSize[];
  /** The measured blocks themselves, by label (for timing). */
  blocks: { label: string; block: Block }[];
  /** Every block passed `AccountStore.apply` (signature, linkage, accumulator root). */
  allValid: boolean;
}

/**
 * Two real counterparties exercising every block type a person writes, plus
 * three provider chains whose settles carry 3 (the distinct-reader floor), 16
 * and 256 (`MAX_RECEIPTS_PER_SETTLEMENT`) receipts.
 */
export function measureBlockSizes(ts = Date.UTC(2026, 11, 19)): MeasuredChains {
  const attesters = Array.from({ length: OPEN_ATTESTERS }, () => generateKeyPair());
  const a = openChain(attesters, ts);
  const b = openChain(attesters, ts);
  let t = ts;

  append(a, { type: 'update', timestamp: ++t, balance: head(a).balance, updates: { username: USERNAME_A } });
  append(b, { type: 'update', timestamp: ++t, balance: head(b).balance, updates: { username: USERNAME_B } });
  const aSend = append(a, {
    type: 'send', timestamp: ++t, balance: head(a).balance - AMOUNT, recipient: b.keys.pub, amount: AMOUNT, recipientName: USERNAME_B,
  });
  const bSend = append(b, {
    type: 'send', timestamp: ++t, balance: head(b).balance - AMOUNT, recipient: a.keys.pub, amount: AMOUNT, recipientName: USERNAME_A,
  });
  append(b, {
    type: 'receive', timestamp: ++t, balance: head(b).balance + AMOUNT, sourceHash: aSend.hash, amount: AMOUNT,
    senderPub: a.keys.pub, senderName: USERNAME_A,
  });
  append(a, {
    type: 'receive', timestamp: ++t, balance: head(a).balance + AMOUNT, sourceHash: bSend.hash, amount: AMOUNT,
    senderPub: b.keys.pub, senderName: USERNAME_B,
  });
  const contentRef = hashHex(utf8ToBytes('some image bytes'));
  const mintIndex = head(a).index + 1;
  const tokenId = hashHex(utf8ToBytes(`nft:${a.keys.pub}:${mintIndex}:${contentRef}`)); // nftTokenId (ledger/engine/nft-state.ts)
  append(a, { type: 'nft-mint', timestamp: ++t, balance: head(a).balance, tokenId, contentRef, nftMeta: { name: NFT_NAME } });
  const aNftSend = append(a, {
    type: 'nft-send', timestamp: ++t, balance: head(a).balance, tokenId, recipient: b.keys.pub, recipientName: USERNAME_B,
  });
  append(b, {
    type: 'nft-receive', timestamp: ++t, balance: head(b).balance, tokenId, sourceHash: aNftSend.hash,
    senderPub: a.keys.pub, senderName: USERNAME_A,
  });
  const bNftSend = append(b, {
    type: 'nft-send', timestamp: ++t, balance: head(b).balance, tokenId, recipient: a.keys.pub, recipientName: USERNAME_A,
  });
  append(a, {
    type: 'nft-receive', timestamp: ++t, balance: head(a).balance, tokenId, sourceHash: bNftSend.hash,
    senderPub: b.keys.pub, senderName: USERNAME_B,
  });
  append(a, { type: 'nft-burn', timestamp: ++t, balance: head(a).balance, tokenId });
  append(a, {
    type: 'storage-register', timestamp: ++t, balance: head(a).balance, storage: { capacityGB: 100, deviceId: DEVICE_ID },
  });
  // D2: a storage commit (Merkle-sum root of the publish record + file count), and the
  // block after it, which carries storedBytes and the storage charge every linked block signs.
  append(a, {
    type: 'storage-commit', timestamp: ++t, balance: head(a).balance, storedBytes: STORED_BYTES,
    storage: { publishRoot: hashHex(utf8ToBytes('publish record')), fileCount: 12 },
  });
  const charged = append(a, {
    type: 'send', timestamp: t + YEAR_MS / 12, balance: head(a).balance - AMOUNT - STORAGE_CHARGE,
    recipient: b.keys.pub, amount: AMOUNT, recipientName: USERNAME_B, storedBytes: STORED_BYTES, storageCharge: STORAGE_CHARGE,
  });

  const store = new AccountStore(true);
  let allValid = true;
  for (const blk of [...a.blocks, ...b.blocks]) if (!store.apply(blk).ok) allValid = false;

  const labelled = a.blocks.map((blk) => ({ label: blk === charged ? 'send (storing, charged)' : blk.type, block: blk }));
  for (const n of [3, 16, 256]) {
    const p = buildSettleChain(n, attesters, ts);
    for (const blk of p.blocks) if (!store.apply(blk).ok) allValid = false;
    labelled.push({ label: `storage-settle (${n} receipts)`, block: head(p) });
  }
  // Labels are unique: the first send/receive is the plain one.
  const seen = new Set<string>();
  const blocks = labelled.filter((x) => !seen.has(x.label) && seen.add(x.label));
  return { a, b, sizes: blocks.map((x) => measureBlock(x.block, x.label)), blocks, allValid };
}

export function sizeOf(sizes: readonly BlockSize[], label: string): BlockSize {
  const s = sizes.find((x) => x.label === label);
  if (!s) throw new Error(`no measured block '${label}'`);
  return s;
}

// ── 2. Activity → bytes per account per year (ASSUMED profiles, DERIVED bytes) ──

export interface ActivityProfile {
  name: string;
  /** ASSUMED: financial transfers touching this account per year (each = one block on its chain). */
  txPerYear: number;
  /** ASSUMED: share of those that are sends (the rest are receives). */
  sendShare: number;
  /** ASSUMED: storage settlements per year (a provider settles once per 30-day period at most). */
  settlesPerYear: number;
}

export const PROFILES: Record<'idle' | 'typical' | 'heavy' | 'machine' | 'provider', ActivityProfile> = {
  idle: { name: 'idle (1 tx/month)', txPerYear: 12, sendShare: 0.5, settlesPerYear: 0 },
  typical: { name: 'typical (3 tx/day)', txPerYear: 3 * 365, sendShare: 0.5, settlesPerYear: 0 },
  heavy: { name: 'heavy (100 tx/day)', txPerYear: 100 * 365, sendShare: 0.5, settlesPerYear: 0 },
  machine: { name: 'machine (1 tx/min)', txPerYear: 60 * 24 * 365, sendShare: 0.5, settlesPerYear: 0 },
  // A typical human who also provides storage: 12 settles/yr at the 256-receipt cap (worst case).
  provider: { name: 'typical + provider (12 settles @256)', txPerYear: 3 * 365, sendShare: 0.5, settlesPerYear: 12 },
};

export interface YearlyCost {
  profile: ActivityProfile;
  blocksPerYear: number;
  /** Own chain, canonical JSON bytes — the hashed form, and what was stored before step 1. */
  canonical: number;
  /** Own chain as relay archive file records — what the shipping relay holds on disk (binary). */
  relayRow: number;
  /** Own chain, binary encoding — what a BlockArchive holder stores. */
  binary: number;
  /**
   * The device: own blocks as IndexedDB rows + the proven foreign send each
   * receive persists (ARCHITECTURE §4.3 "anything a proof claim registers
   * must be persisted").
   */
  device: number;
  /** The same device bytes in the hex-in-JSON rows of before step 1. */
  deviceJson: number;
  /** Relay rows before step 1 (JSON, hex). */
  relayRowJson: number;
  /** 32-byte leaf hashes only — the accumulator's floor if bodies are pruned but leaves kept. */
  leaves: number;
}

export function yearlyCost(p: ActivityProfile, sizes: readonly BlockSize[]): YearlyCost {
  const send = sizeOf(sizes, 'send');
  const recv = sizeOf(sizes, 'receive');
  const settle = sizeOf(sizes, 'storage-settle (256 receipts)');
  const sends = p.txPerYear * p.sendShare;
  const recvs = p.txPerYear - sends;
  const blocksPerYear = p.txPerYear + p.settlesPerYear;
  const per = (f: (s: BlockSize) => number) => sends * f(send) + recvs * f(recv) + p.settlesPerYear * f(settle);
  return {
    profile: p,
    blocksPerYear,
    canonical: per((s) => s.canonical),
    relayRow: per((s) => s.relayRow),
    binary: per((s) => s.binary),
    device: per((s) => s.idbRow) + recvs * send.idbRow,
    deviceJson: per((s) => s.idbRowJson) + recvs * send.idbRowJson,
    relayRowJson: per((s) => s.relayRowJson),
    leaves: blocksPerYear * 32,
  };
}

// ── 3. The concatenated record: a yearly checkpoint (CANDIDATE, size only) ──

/**
 * A prototype of the per-account checkpoint ("a concatenated record … rotated
 * at 1 year"). NOT a block type and not decided; built only so its size is a
 * measurement. Each commits to everything a pruned prefix carried that a later
 * block's validation reads (see the write-up, §4).
 */
export interface CheckpointCandidate {
  accountId: Hex;
  /** 0, 1, 2 … — one per rotation; two at one seq are equivocation evidence. */
  seq: number;
  /** Hash of the previous checkpoint: the chain of these IS the concatenated record. */
  prevCheckpoint: Hex;
  /** The open block's hash — the identity anchor (open is never pruned). */
  openHash: Hex;
  /** Last block index the checkpoint covers, its hash and the accumulator root there. */
  throughIndex: number;
  throughHash: Hex;
  accumulatorRoot: Hex;
  /** Balance at `throughIndex` (the block already carries it; restated so the record stands alone). */
  balance: string;
  timestamp: number;
  /** Storage: last settled period and the root over per-reader settled baselines (settle's serviceRoot). */
  lastSettledPeriod: number;
  serviceRoot: Hex;
  /** Root over (tokenId → custody index) for tokens held, and over the profile record (username, pqPub…). */
  nftCustodyRoot: Hex;
  profileRoot: Hex;
  /** Root over sends received inside the window — the double-claim guard a pruned chain loses. */
  claimedSendsRoot: Hex;
  signature: Hex;
}

export function buildCheckpointCandidate(chain: readonly Block[], seq: number, prevCheckpoint: Hex, priv: Hex): CheckpointCandidate {
  const h = chain[chain.length - 1]!;
  const r = (s: string) => hashHex(utf8ToBytes(s));
  const body = {
    accountId: h.accountId, seq, prevCheckpoint, openHash: chain[0]!.hash,
    throughIndex: h.index, throughHash: h.hash, accumulatorRoot: h.accumulatorRoot,
    balance: h.balance.toString(), timestamp: h.timestamp,
    lastSettledPeriod: 0, serviceRoot: r('service'), nftCustodyRoot: r('nft'), profileRoot: r('profile'),
    claimedSendsRoot: r('claimed'),
  };
  return { ...body, signature: sign(`checkpoint ${hashJson(body)}`, priv) };
}

export interface CheckpointCost {
  /** Canonical bytes of one account-signed checkpoint. */
  checkpointBytes: number;
  /**
   * DERIVED: the same record in the block codec's primitives — 33-byte key, 32-byte
   * hashes and roots raw, minimal varints for seq / index / balance / time /
   * period, a 64-byte signature, version + type bytes. Not an encoding that exists yet (step 2).
   */
  checkpointBinaryDerived: number;
  /** One committee vote (VRF proof + signature) — MEASURED from castCommitteeVote. */
  voteBytes: number;
  /** ⌈2/3 × 64⌉ seats; worst case one vote per seat. */
  quorumVotes: number;
  /** Checkpoint + a full committee certificate, worst case. */
  certifiedBytes: number;
}

export function measureCheckpoint(chains: MeasuredChains): CheckpointCost {
  const cp = buildCheckpointCandidate(chains.a.blocks, 1, hashHex(utf8ToBytes('prev')), chains.a.keys.priv);
  const checkpointBytes = utf8ToBytes(canonicalJson(cp)).length;
  const uvLen = (n: bigint | number) => { let v = BigInt(n), k = 1; while (v >= 128n) { v >>= 7n; k++; } return k; };
  const checkpointBinaryDerived = 2 + 33 + uvLen(cp.seq) + 32 + 32 + uvLen(cp.throughIndex) + 32 + 32
    + uvLen(BigInt(cp.balance)) + uvLen(cp.timestamp) + uvLen(cp.lastSettledPeriod) + 32 * 4 + 64;
  const voter = generateKeyPair();
  const blk = chains.a.blocks[chains.a.blocks.length - 1]!;
  // Weight = total weight → the voter wins seats, so a real vote is produced.
  const vote = castCommitteeVote(voter.priv, voter.pub, blk, 'seed', 1, 1, 1, 64);
  if (!vote) throw new Error('expected a committee vote');
  const voteBytes = utf8ToBytes(canonicalJson(vote)).length;
  const quorumVotes = seatQuorum({ committeeSize: 64 });
  return { checkpointBytes, checkpointBinaryDerived, voteBytes, quorumVotes, certifiedBytes: checkpointBytes + quorumVotes * voteBytes };
}

// ── 3b. The BUILT checkpoint (step 2, 2026-12-20): MEASURED with the real codec ──

export interface BuiltCheckpointCost {
  /** The checkpoint block as stored and sent (binary, k = 2 cosignatures), and its other forms. */
  block: BlockSize;
  /** The cosigned record alone (statement + 2 cosignatures). */
  recordBytes: number;
  /** A G2 packet's history+anchorParent cost when the anchor is a checkpoint right before the send. */
  packetAnchorBytes: number;
}

/**
 * A real `checkpoint` block over account A's head, cosigned by two keys the way
 * relays cosign (checkpoint.ts), measured like every other block.
 */
export function measureBuiltCheckpoint(chains: MeasuredChains): BuiltCheckpointCost {
  const a = chains.a;
  const h = head(a);
  const statement: CheckpointStatement = {
    network: 'testnet', accountId: a.keys.pub, genesis: a.blocks[0]!.hash, seq: 1, prev: a.blocks[0]!.hash,
    throughIndex: h.index, throughHash: h.hash, throughRoot: h.accumulatorRoot,
    balance: h.balance, pending: 0n, pendingReceives: [], tokens: 0, keptSeq: 0, keptPrev: a.blocks[0]!.hash, ubiThrough: 0, ubi: 0n, ...NO_STORAGE, pooled: [], pooledAmounts: [], stateHash: '00'.repeat(32),
  };
  const ts = h.timestamp + 1;
  const cosigs = [generateKeyPair(), generateKeyPair()].map(k => cosign(statement, k, ts, ts + MAX_ATTESTATION_TTL_MS));
  const record = checkpointToHex({ statement, cosigs });
  const cp = append(a, {
    type: 'checkpoint', timestamp: ts, balance: h.balance, checkpoint: record,
    ...(h.storedBytes ? { storedBytes: h.storedBytes } : {}),
  });
  const block = measureBlock(cp, 'checkpoint (2 cosigs)');
  a.blocks.pop();   // measured, not kept: later measurements read A's chain as built
  return { block, recordBytes: record.length / 2, packetAnchorBytes: block.binary + sizeOf(chains.sizes, 'send').binary };
}

/**
 * DERIVED: what a fresh node downloads to verify one account at `ageYears`
 * under the decided retention: the open, one checkpoint per year (kept
 * forever), and at most one year of blocks since the latest checkpoint
 * (bytes per year = a profile's relay records). Payments older than the
 * latest checkpoint are not needed to verify the head (the checkpoint's
 * cosigners vouched for them); the 10-year window is what archives KEEP, not
 * what a fresh node must fetch.
 */
export function freshNodeBytes(args: { openBytes: number; checkpointBytes: number; perYear: number; ageYears: number }): number {
  return args.openBytes + Math.floor(args.ageYears) * args.checkpointBytes + Math.min(1, args.ageYears) * args.perYear;
}

// ── 4. Retention windows: device and archive ─────────────────────────────────

/** Retention windows in years; Infinity = forever (evaluated at `FOREVER_HORIZON_YEARS`). */
export const WINDOWS = [1, 2, 5, 10, 25, Infinity] as const;
/** ASSUMED horizon at which "forever" is evaluated — it has no steady state. */
export const FOREVER_HORIZON_YEARS = 50;

/**
 * Bytes one account's history occupies under window `w` at account age `age`:
 * the window of bodies + the permanent part (open block; and, for a finite
 * window, one checkpoint per elapsed year — the concatenated record).
 */
export function heldBytes(perYear: number, w: number, age: number, permanent: { open: number; checkpoint: number }): number {
  const years = Math.min(w, age);
  const checkpoints = Number.isFinite(w) ? Math.ceil(age) * permanent.checkpoint : 0;
  return years * perYear + permanent.open + checkpoints;
}

/** ASSUMED device budgets for chain data (not the device's whole storage). */
export const DEVICE_BUDGETS = {
  iot: { name: 'IoT device (4 MB flash)', bytes: 4 * MB },
  phone: { name: 'phone app (1 GB)', bytes: 1 * GB },
  pi32: { name: 'Raspberry Pi, 32 GB card (20 GB usable)', bytes: 20 * GB },
  pi128: { name: 'Raspberry Pi, 128 GB card (100 GB usable)', bytes: 100 * GB },
} as const;

/** Years of own history (device encoding) that fit in `budget` after the permanent part. */
export function deviceYearsFit(c: YearlyCost, budget: number, permanentBytes: number): number {
  return Math.max(0, budget - permanentBytes) / c.device;
}

/** ASSUMED population mixes (fractions sum to 1). */
export const MIXES = {
  humans: { idle: 0.4, typical: 0.55, heavy: 0.05, machine: 0 },
  withMachines: { idle: 0.396, typical: 0.5445, heavy: 0.0495, machine: 0.01 },
} as const;

export type Mix = { idle: number; typical: number; heavy: number; machine: number };

export function mixPerYear(mix: Mix, costs: Record<'idle' | 'typical' | 'heavy' | 'machine', YearlyCost>, f: (c: YearlyCost) => number): number {
  return mix.idle * f(costs.idle) + mix.typical * f(costs.typical) + mix.heavy * f(costs.heavy) + mix.machine * f(costs.machine);
}

export interface ArchiveProjection {
  accounts: number;
  window: number;
  /** All history once (= one opt-in full mirror). */
  fullMirrorBytes: number;
  /** K copies across the rendezvous fleet. */
  fleetBytes: number;
  /** Archive nodes of `capacity` needed so the BUSIEST stays within it (max/avg balance measured). */
  fleetNodes: number;
}

export function projectArchive(args: {
  accounts: number; perAccountPerYear: number; window: number; horizonYears: number;
  permanentPerAccount: number; redundancy: number; capacity: number; balance: number;
}): ArchiveProjection {
  const perAccount = Math.min(args.window, args.horizonYears) * args.perAccountPerYear + args.permanentPerAccount;
  const fullMirrorBytes = args.accounts * perAccount;
  const fleetBytes = fullMirrorBytes * args.redundancy;
  return {
    accounts: args.accounts, window: args.window, fullMirrorBytes, fleetBytes,
    fleetNodes: Math.ceil((fleetBytes * args.balance) / args.capacity),
  };
}

/** MEASURED max/avg load of the shipping HRW assignment (archival.ts) at a feasible size. */
export function measuredArchiveBalance(redundancy: number): number {
  return runArchivalScenario({ accounts: 8_000, archiveNodes: 128, redundancy, bytesPerAccount: 1 }).balance;
}

/**
 * The shipping client persists every accepted block of every subscribed shard
 * (network/node.ts handleIncomingEngineBlock → saveEngineBlock; subscribed: own
 * shard + senders' shards). Under a fixed 4096-shard space that is N/4096
 * accounts' traffic per subscribed shard — DERIVED here, per year.
 */
export function shardSubscriptionBytesPerYear(accounts: number, perAccountDeviceBytes: number, numShards = DEFAULT_NUM_SHARDS): number {
  return (accounts / numShards) * perAccountDeviceBytes;
}

// ── 5. Accumulator work per appended block (MEASURED timing, DERIVED scaling) ──

export interface AccumulatorTiming {
  leaves: number;
  /** ms for one root over the segment (what addBlock/AccountStore run per block) at this size. */
  msPerAppendCheck: number;
  /** DERIVED: µs per SHA-256 compression, from 2n+1 hashes per root. */
  usPerHash: number;
}

/** Times the shipping reference accumulator (RFC-6962, recompute-from-leaves). */
export function measureAccumulator(sizes: readonly number[], reps = 3): AccumulatorTiming[] {
  return sizes.map((n) => {
    const acc = new AccountAccumulator();
    for (let i = 0; i < n; i++) acc.append({ hash: hashHex(utf8ToBytes(`leaf ${i}`)), type: 'send', timestamp: 0 });
    const leaf = { hash: hashHex(utf8ToBytes('next')), type: 'send', timestamp: 0 };
    acc.rootWith(leaf); // warm
    const t0 = performance.now();
    for (let r = 0; r < reps; r++) acc.rootWith(leaf);
    const ms = (performance.now() - t0) / reps;
    return { leaves: n, msPerAppendCheck: ms, usPerHash: (ms * 1000) / (2 * n + 1) };
  });
}

/** DERIVED seconds of hashing to validate ONE new block on a chain of `leaves` (one root recompute). */
export function secondsPerBlockAt(leaves: number, usPerHash: number): number {
  return ((2 * leaves + 1) * usPerHash) / 1e6;
}

// ── 6. What pruning breaks, demonstrated against the shipping code ───────────

export interface PruningProbe {
  /** G2 packet from the full chain verifies (control). */
  fullPacketOk: boolean;
  /** Packet from the in-window tail only (prefix bodies AND leaves dropped). */
  prunedPacketOk: boolean;
  prunedPacketReason?: string;
  /** Packet whose holder dropped prefix BODIES but kept open block + every 32-byte leaf. */
  leavesKeptPacketOk: boolean;
  /** A fresh AccountStore offered the in-window tail (delta sync / bootstrap from an archive that pruned). */
  tailApplyOk: boolean;
  tailApplyReason?: string;
}

/**
 * Build a `length`-block chain with a send at `sendIndex`, prune everything
 * before `keepFrom`, and ask the shipping verifiers what still works.
 */
/** A well-formed key nobody holds: the codec refuses a malformed recipient. */
const FILLER_RECIPIENT = '02' + '00'.repeat(32);

export function probePruning(length: number, keepFrom: number, sendIndex: number): PruningProbe {
  const attester = generateKeyPair();
  const policy = identityPolicy('testnet', [attester.pub], 1);
  const c = openChain([attester], Date.UTC(2026, 0, 1));
  const recipient = generateKeyPair().pub;
  for (let i = 1; i < length; i++) {
    append(c, {
      type: 'send', timestamp: Date.UTC(2026, 0, 1) + i, balance: head(c).balance - 1n,
      recipient: i === sendIndex ? recipient : FILLER_RECIPIENT, amount: 1n,
    });
  }
  const send = c.blocks[sendIndex]!;
  const full = buildPacketFromChain(c.blocks, send.hash)!;
  const fullPacketOk = verifyPacket(full, recipient, policy).ok;

  // Holder that kept the open block and the in-window bodies but dropped the
  // prefix (bodies and leaves), with no permanent checkpoint to start from.
  // With one, the suffix proves itself (accumulator.ts; ledger/segment-proofs.test.ts).
  const tail = c.blocks.slice(keepFrom);
  const pruned = buildPacketFromChain([c.blocks[0]!, ...tail], send.hash);
  const pv = pruned ? verifyPacket(pruned, recipient, policy) : { ok: false, reason: 'cannot be built: the segment has a gap' };

  // Holder that kept the open block and every leaf hash (32 B/block), but not the bodies.
  const leaves = new MerkleTree();
  for (const b of c.blocks) leaves.add(b.hash);
  const kept = {
    openBlock: c.blocks[0]!, headBlock: head(c), openInclusionProof: leaves.proofHex(0),
    sendBlock: send, sendInclusionProof: leaves.proofHex(sendIndex), history: c.blocks.slice(0, sendIndex),
  };
  const leavesKeptPacketOk = verifyPacket(kept, recipient, policy).ok;

  const fresh = new AccountStore(true);
  let tailApply: { ok: boolean; reason?: string } = { ok: true };
  for (const b of tail) {
    tailApply = fresh.apply(b);
    if (!tailApply.ok) break;
  }
  return {
    fullPacketOk,
    prunedPacketOk: pv.ok,
    prunedPacketReason: pv.reason,
    leavesKeptPacketOk,
    tailApplyOk: tailApply.ok,
    tailApplyReason: tailApply.reason,
  };
}

// ── 7. Pruning (step 3): bytes per account before / after the decided rule ────

export interface PruningMeasurement {
  years: number;
  paymentsPerYear: number;
  blocks: number;
  /** Every block of the built chain passed `AccountStore.apply`. */
  allValid: boolean;
  dropped: number;
  permanentCheckpoints: number;
  /** Encoded bytes of the chain as held: binary (archive), relay records, IndexedDB rows. */
  before: { binary: number; relayRow: number; idbRow: number };
  after: { binary: number; relayRow: number; idbRow: number };
  /** 32 B per dropped block: what a holder still keeps while the accumulator is one tree over all leaves. */
  leafBytes: number;
}

/**
 * MEASURED: build one real account over `years` periods — the open, a
 * cosigned checkpoint at the start of every period from the second, and
 * `paymentsPerYear` payments (alternating send / receive) spread over each
 * period — every block checked by the shipping `AccountStore`; then ask the
 * shipping rule (`core/pruning.ts prunePlan`) what may go with every payment
 * resolved, and measure the chain in each stored encoding before and after.
 * Builds are O(n²) in hashing (the reference accumulator), so the activity
 * here is small; heavier profiles are DERIVED from per-block sizes.
 */
export function measurePruning(years: number, paymentsPerYear: number, ts0 = Date.UTC(2026, 0, 1)): PruningMeasurement {
  const attesters = Array.from({ length: OPEN_ATTESTERS }, () => generateKeyPair());
  const cosigners = [generateKeyPair(), generateKeyPair()];
  const a = openChain(attesters, ts0);
  const other = generateKeyPair().pub;
  let prevCp = a.blocks[0]!.hash;
  let seq = 0;
  for (let y = 0; y < years; y++) {
    const start = ts0 + y * YEAR_MS;
    if (y > 0) {
      const h = head(a);
      const statement: CheckpointStatement = {
        network: 'testnet', accountId: a.keys.pub, genesis: a.blocks[0]!.hash, seq: ++seq, prev: prevCp,
        throughIndex: h.index, throughHash: h.hash, throughRoot: h.accumulatorRoot,
        balance: h.balance, pending: 0n, pendingReceives: [], tokens: 0, keptSeq: seq - 1, keptPrev: prevCp, ubiThrough: 0, ubi: 0n, ...NO_STORAGE, pooled: [], pooledAmounts: [], stateHash: '00'.repeat(32),
      };
      const t = start + 1;
      const cosigs = cosigners.map(k => cosign(statement, k, t, t + MAX_ATTESTATION_TTL_MS));
      prevCp = append(a, { type: 'checkpoint', timestamp: t, balance: h.balance, checkpoint: checkpointToHex({ statement, cosigs }) }).hash;
    }
    for (let i = 0; i < paymentsPerYear; i++) {
      const t = start + 2 + Math.floor(((i + 1) * (YEAR_MS - 4)) / (paymentsPerYear + 1));
      if (i % 2 === 0) {
        append(a, { type: 'send', timestamp: t, balance: head(a).balance - AMOUNT, recipient: other, amount: AMOUNT, recipientName: USERNAME_B });
      } else {
        append(a, {
          type: 'receive', timestamp: t, balance: head(a).balance + AMOUNT, sourceHash: hashHex(utf8ToBytes(`src ${y} ${i}`)),
          amount: AMOUNT, senderPub: other, senderName: USERNAME_B,
        });
      }
    }
  }
  const store = new AccountStore(true);
  let allValid = true;
  for (const b of a.blocks) if (!store.apply(b).ok) allValid = false;

  const plan = prunePlan(a.blocks, { sendResolved: () => true, receiveReleased: () => true }, YEAR_MS);
  // Sends are counted as dropped: the decided scope. Their deletion waits for baked credits (pruning.ts header).
  const dropped = new Set([...plan.drop, ...plan.dropSends]);
  const sum = (blocks: readonly Block[]) => blocks.reduce((s, b) => {
    const m = measureBlock(b);
    return { binary: s.binary + m.binary, relayRow: s.relayRow + m.relayRow, idbRow: s.idbRow + m.idbRow };
  }, { binary: 0, relayRow: 0, idbRow: 0 });
  return {
    years, paymentsPerYear, blocks: a.blocks.length, allValid,
    dropped: dropped.size, permanentCheckpoints: plan.permanentCheckpoints.length,
    before: sum(a.blocks),
    after: sum(a.blocks.filter(b => !dropped.has(b.index))),
    leafBytes: dropped.size * 32,
  };
}

/**
 * DERIVED steady state of one account at `ageYears` under the rule, from
 * per-block sizes: before = everything since the open; after = the open, one
 * permanent checkpoint per period, and the payments of the last
 * `retention + 2` periods (a payment goes once the latest permanent
 * checkpoint is a whole retention after the FIRST permanent checkpoint that
 * follows it — both cosigner-dated, so up to two periods more than the
 * retention are held). `leaves` adds 32 B per dropped
 * block, the floor while the accumulator stays one tree over every leaf.
 */
export function prunedSteadyState(args: {
  perYear: number; blocksPerYear: number; ageYears: number; open: number; checkpoint: number; retention?: number;
  /** Bytes and blocks per year that are never pruned (storage settles: only payments go). */
  keptPerYear?: number; keptBlocksPerYear?: number;
}): { before: number; after: number; afterWithLeaves: number } {
  const retention = args.retention ?? 10;
  const years = Math.ceil(args.ageYears);
  const kept = args.keptPerYear ?? 0;
  const payments = args.perYear - kept;
  const before = args.open + args.ageYears * args.perYear + Math.max(0, years - 1) * args.checkpoint;
  const keptYears = Math.min(args.ageYears, retention + 2);
  const after = args.open + args.ageYears * kept + keptYears * payments + Math.max(0, years - 1) * args.checkpoint;
  const droppedBlocks = Math.max(0, args.ageYears - keptYears) * (args.blocksPerYear - (args.keptBlocksPerYear ?? 0));
  return { before, after, afterWithLeaves: after + droppedBlocks * 32 };
}

/**
 * How many old settles the shipping rule lets go (`prunePlan`: a settle goes
 * only once every per-reader baseline it set is carried by a later kept one).
 * Hypothesis H-S1: with the receipt cap at 256, almost none do unless nearly
 * every reader keeps reading from the same provider. Falsified by a drop share
 * well above (1 − oneTime)^receipts.
 *
 * ASSUMED: `settles` blocks a year apart for `years`, `receipts` distinct
 * readers each; a reader is a one-time visitor with probability `oneTime`,
 * else drawn from a returning pool of `pool` readers whose totals only grow.
 * MEASURED here: the share of old-enough settles in `drop` under that model.
 */
export function settlePruningYield(args: { years: number; settlesPerYear: number; receipts: number; pool: number; oneTime: number; seed?: number }):
{ settles: number; oldEnough: number; dropped: number; expectedShare: number } {
  let s = args.seed ?? 1;
  const rand = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 2 ** 32; };
  const shape = (index: number, type: Block['type'], timestamp: number) => ({ type, index, timestamp, hash: `s${index}` }) as unknown as Block;
  const chain: Block[] = [shape(0, 'open', 0)];
  const sets = new Map<number, Array<[string, number]>>();
  const totals = new Map<string, number>();
  let visitors = 0;
  for (let y = 0; y < args.years; y++) {
    chain.push(shape(chain.length, 'checkpoint', y * YEAR_MS + 1));
    for (let k = 0; k < args.settlesPerYear; k++) {
      const set = new Map<string, number>();
      while (set.size < args.receipts) {
        const reader = rand() < args.oneTime ? `v${visitors++}` : `p${Math.floor(rand() * args.pool)}`;
        if (set.has(reader)) continue;
        const total = (totals.get(reader) ?? 0) + 1;
        totals.set(reader, total);
        set.set(reader, total);
      }
      sets.set(chain.length, [...set]);
      chain.push(shape(chain.length, 'storage-settle', y * YEAR_MS + 2 + k));
    }
  }
  chain.push(shape(chain.length, 'checkpoint', args.years * YEAR_MS + 1), shape(chain.length + 1, 'update', args.years * YEAR_MS + 2));
  const plan = prunePlan(chain, { sendResolved: () => true, receiveReleased: () => true, settleBaselines: b => sets.get(b.index) ?? [] }, YEAR_MS);
  const dropped = plan.drop.filter(i => chain[i]!.type === 'storage-settle').length;
  return { settles: sets.size, oldEnough: dropped + plan.heldSettles.length, dropped, expectedShare: (1 - args.oneTime) ** args.receipts };
}
