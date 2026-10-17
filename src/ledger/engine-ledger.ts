import { EventEmitter } from '../core/events.js';
import { VERIFICATION_MINT_AMOUNT } from '../core/dag-block.js';
import type { Vote } from '../core/vote.js';
import {
  createOpenBlock,
  createBlock,
  computeContentHash,
  verifyBlockSignature,
  GENESIS_PREV,
  type Block,
  type StoragePayload,
} from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { settlementOutcome } from '../engine/content/storage-settlement.js';
import {
  buildPacketFromChain, verifyPacket, buildMintProofFromChain, verifyMintProof,
  type CounterpartyPacket, type MintProof,
} from '../engine/core/counterparty-proof.js';
import { checkQuorum, type TypedAttestation, type QuorumPolicy } from '../engine/core/attestation.js';
import { InMemoryIdentityRegistry, deriveCommitment, type Nullifier } from '../engine/core/identity.js';
import { getShard, DEFAULT_NUM_SHARDS } from '../engine/core/partition.js';
import { proveDoubleSpend, verifyDoubleSpend, type DoubleSpendEvidence } from '../engine/consensus/fraud.js';
import { ValidatorRegistry } from '../engine/consensus/validators.js';
import { EpochSeeds } from '../engine/consensus/seed.js';
import { CommitteeFinality, type CommitteeVote, type WeightSource } from '../engine/consensus/finality.js';
import { hashHex, utf8ToBytes, type Hex } from '../engine/core/hash.js';
import {
  ProviderLedger,
  type StorageProviderState,
} from '../engine/content/provider-ledger.js';

/**
 * Signer shape the engine block builders need (compressed P-256 pub + 32-byte
 * priv, both hex). App accounts hold WebCrypto JWKs; key-bridge.ts converts.
 */
export interface SignerKeys {
  pub: string;
  priv: string;
}

export interface LedgerAccount {
  username: string;
  pub: string;
  // Directory-record fields the app's Account carries through registerAccount.
  // Not engine state: `balance` here is a stale record value, never chain state.
  balance?: number;
  nonce?: number;
  createdAt?: number;
  faceMapHash?: string;
  linkedAnchor?: string;
  pqPub?: string;
  pqKemPub?: string;
  pinSalt?: string;
  pinVerifier?: string;
}

/** A legacy contract record (loaded from IDB by node.ts); there is no VM to create one. */
export interface LegacyContract {
  name: string;
  owner: string;
  code: string;
  deployedAt: number;
  state: Record<string, unknown>;
}

export interface OpenIdentity {
  nullifier: Nullifier;
  attestations: TypedAttestation[];
}

interface Held {
  chain: Block[];
  acc: AccountAccumulator;
}

const MINT = BigInt(VERIFICATION_MINT_AMOUNT);

/**
 * Recipient-witnessed finality: a foreign block is `pending` this long after we
 * apply it, then `confirmed`, unless a double-spend proof freezes its account
 * first (→ `rejected`). Latency only, no bandwidth cost.
 */
export const CHALLENGE_WINDOW_MS = 5_000;

/**
 * Per-shard committee size for VRF self-sortition; a block is `final` at
 * ⌈2/3 × this⌉ seats. Larger = stronger finality, more votes — O(committee), not O(network).
 */
export const DEFAULT_COMMITTEE_SIZE = 64;

/** How many past epochs of validator-weight snapshots to retain (bounds late-vote verification). */
export const EPOCH_WEIGHT_RETAIN = 4;

/**
 * Independent personhood attesters required to OPEN an account (k-of-N Sybil
 * resistance; ARCHITECTURE.md §10.2). Gates new accounts only — replayed chains
 * go through addBlock. Build-injected (`__REQUIRED_ATTESTERS__`): 1 for a
 * LOCAL_ONLY dev stack, else 2; 2 outside the bundler.
 */
declare const __REQUIRED_ATTESTERS__: number | undefined;
export const REQUIRED_ATTESTERS = typeof __REQUIRED_ATTESTERS__ !== 'undefined' ? __REQUIRED_ATTESTERS__ : 2;

/**
 * EngineLedger — the app-facing ledger on the engine: identity-attested,
 * nullifier-deduped accounts, payments, native NFTs, the storage economy, fraud
 * proofs and committee finality, over shard-tagged account-chain blocks.
 * Balances are bigint internally, exposed as `number` milli-UNIT.
 */
export class EngineLedger extends EventEmitter {
  private readonly held = new Map<string, Held>();
  private readonly accountsByPub = new Map<string, LedgerAccount>();
  private readonly usernameToPub = new Map<string, string>();
  private readonly identity = new InMemoryIdentityRegistry();
  /** sendBlockHash → unclaimed send. */
  readonly unclaimedSends = new Map<string, { fromPub: string; toPub: string; amount: number }>();
  /**
   * sourceHashes a receive has claimed. Replay order is not causal: a receive
   * applied before its send would otherwise let the send re-offer itself and be
   * claimed twice.
   */
  private readonly claimedSends = new Set<string>();
  private readonly claimedNftTransfers = new Set<string>();
  /**
   * Native NFTs, transferred like payments. `nftOwner`: tokenId → owner (derived
   * from `nftCustody`); `nftInfo`: immutable minter + CID + metadata;
   * `unclaimedNftTransfers` mirrors `unclaimedSends`.
   */
  private readonly nftOwner = new Map<string, string>();
  /**
   * Per-token custody: tokenId → accountId → index of the LATEST own-chain block
   * touching the token, and whether it left the account holding it. Ownership is
   * derived from this, never last-write-wins: replay order is not causal, and a
   * round trip let an older receive steal the token back (ARCHITECTURE.md §4.3).
   */
  private readonly nftCustody = new Map<string, Map<string, { index: number; holds: boolean }>>();
  private readonly nftInfo = new Map<string, { minter: string; contentRef: string; meta: Record<string, string> }>();
  private readonly unclaimedNftTransfers = new Map<string, { tokenId: string; fromPub: string; toPub: string }>();
  private readonly burnedNfts = new Set<string>();
  /**
   * Accounts proven to have double-spent: frozen, every block `rejected`, balance
   * void. Evidence is self-verifying (fraud.ts), so no committee is needed.
   */
  private readonly equivocated = new Map<string, DoubleSpendEvidence>();
  /** hash → local apply time, for foreign blocks within the challenge window. Pruned once settled. */
  private readonly appliedAt = new Map<string, number>();
  /**
   * Validator set + epoch randomness. Bonding the free mint (opt-in, locked)
   * makes an account a shard validator; the seed accumulates from committee VRF
   * betas, no beacon. Bond capped at the mint, so every full-mint validator has
   * equal stake weight and AGE differentiates: one human, one age-weighted vote.
   */
  private validatorRegistry = new ValidatorRegistry(MINT);
  private seeds = new EpochSeeds();
  private epoch = 0;
  /** Committee finality (V5): fast `final` status above optimistic `confirmed`. */
  private committee = this.makeCommittee();
  /**
   * Per-epoch weight snapshots, so a vote (even a late one) verifies against the
   * weights its sortition used. Epoch 0 uses live weights; pruned past EPOCH_WEIGHT_RETAIN.
   */
  private epochWeightSnapshots = new Map<number, { total: number; byId: Map<string, number> }>();
  /**
   * Storage economy: registrations, lease liveness (observed service) and
   * settlement validation; the ledger adds signing and balance conservation.
   * Public so the network layer can feed observations and reader-attested
   * service — the only thing that makes a settlement payable.
   */
  readonly providerLedger = new ProviderLedger();

  constructor(
    readonly network: 'mainnet' | 'testnet' = 'testnet',
    private readonly numShards: number = DEFAULT_NUM_SHARDS,
    /** Identity quorum required on an open block (default: ≥1 personhood attestation). */
    private readonly identityPolicy: QuorumPolicy = { min: 1, requiredTypes: ['personhood'] },
  ) {
    super();
  }

  // ── Accounts / lookup ───────────────────────────────────────────────────────

  registerAccount(account: LedgerAccount): void {
    if (!this.accountsByPub.has(account.pub)) {
      this.accountsByPub.set(account.pub, account);
      if (account.username) this.usernameToPub.set(account.username, account.pub);
      this.emit('account:created', account);
    }
  }

  /**
   * Merge rotated fields into the in-memory record — LOCAL key/PIN/face rotations
   * only. registerAccount() ignores known accounts and publishLocalData() rebuilds
   * records from this map, so without it a rotation reverted within seconds and
   * recovery failed its anchor check. Never a gossip entry point: the account
   * `_sig` covers only pub/username/createdAt/faceMapHash. `createUpdate` (on-chain) has no caller yet.
   */
  updateAccountFields(pub: string, fields: Record<string, unknown>): void {
    const acc = this.accountsByPub.get(pub) as (LedgerAccount & Record<string, unknown>) | undefined;
    if (!acc) return;
    const nextUsername = typeof fields.username === 'string' ? fields.username : undefined;
    if (nextUsername && nextUsername !== acc.username) {
      this.usernameToPub.delete(acc.username);
      this.usernameToPub.set(nextUsername, pub);
    }
    Object.assign(acc, fields);
    this.emit('account:updated', { pub, updates: fields });
  }

  getAccountByUsername(username: string): LedgerAccount | undefined {
    const pub = this.usernameToPub.get(username);
    return pub ? this.accountsByPub.get(pub) : undefined;
  }

  resolveToPublicKey(identifier: string): string | null {
    if (this.accountsByPub.has(identifier)) return identifier;
    return this.usernameToPub.get(identifier) ?? null;
  }

  // ── Chain state ──────────────────────────────────────────────────────────────

  getAccountHead(pub: string): Block | null {
    const h = this.held.get(pub);
    return h && h.chain.length ? h.chain[h.chain.length - 1]! : null;
  }

  /**
   * Do we KNOW this balance? `getAccountBalance` returns 0 for chains we do not
   * hold — the normal case under the scale invariant — so ask this before
   * rendering one (SCREENING.md §5). A frozen account's balance is known: void.
   */
  knowsAccountBalance(pub: string): boolean {
    return this.equivocated.has(pub) || !!this.getAccountHead(pub);
  }

  getAccountBalance(pub: string): number {
    if (this.equivocated.has(pub)) return 0;  // frozen: balance void
    const head = this.getAccountHead(pub);
    return head ? Number(head.balance) : 0;
  }

  getAccountChain(pub: string): readonly Block[] {
    return this.held.get(pub)?.chain ?? [];
  }

  getShardOf(pub: string): number {
    return getShard(pub, this.numShards);
  }

  // ── Block creation (owner-signed) ────────────────────────────────────────────

  /**
   * Open an account on the engine. Enforces global one-human-one-account dedup via
   * the nullifier and an attestation quorum, then mints the genesis open block.
   */
  async openAccount(pub: string, keys: SignerKeys, identity: OpenIdentity, opts?: { bond?: boolean }): Promise<Block> {
    if (this.held.has(pub)) throw new Error('Account already opened');

    const commitment = deriveCommitment(identity.nullifier, pub);
    const quorum = checkQuorum(identity.attestations, commitment, this.identityPolicy);
    if (!quorum.ok) throw new Error(`Identity quorum failed: ${quorum.reason}`);

    const reg = this.identity.register(identity.nullifier, commitment, pub);
    if (!reg.ok) throw new Error(reg.reason ?? 'Identity already used');

    const acc = new AccountAccumulator();
    const block = createOpenBlock(
      {
        accountId: pub,
        identityCommitment: commitment,
        attestations: identity.attestations,
        timestamp: Date.now(),
        balance: MINT,
        numShards: this.numShards,
      },
      keys.priv,
      acc,
    );
    this.held.set(pub, { chain: [block], acc });
    this.allBlocks.set(block.hash, block);
    this.emit('block:added', block);
    this.emit('block:confirmed', block); // optimistic
    // Opt-in: bond the free mint to become a shard validator (capped at the mint,
    // locked while bonded — secures the network instead of being spendable).
    if (opts?.bond) this.bondStake(pub, MINT);
    return block;
  }

  async createSend(senderPub: string, recipientIdentifier: string, amount: number, keys: SignerKeys): Promise<{ block?: Block; error?: string }> {
    const recipientPub = this.resolveToPublicKey(recipientIdentifier);
    if (!recipientPub) return { error: 'Recipient not found' };
    const head = this.getAccountHead(senderPub);
    if (!head) return { error: 'Account not opened' };
    if (amount <= 0) return { error: 'Amount must be positive' };
    const amt = BigInt(Math.round(amount));
    // Bonded stake is locked: only the free (un-bonded) balance is spendable.
    const available = head.balance - this.validatorRegistry.bondedOf(senderPub);
    if (available < amt) return { error: 'Insufficient balance' };

    const h = this.held.get(senderPub)!;
    const block = createBlock(
      {
        accountId: senderPub,
        index: head.index + 1,
        type: 'send',
        previousHash: head.hash,
        shard: head.shard,
        timestamp: Date.now(),
        balance: head.balance - amt,
        recipient: recipientPub,
        amount: amt,
        recipientName: this.accountsByPub.get(recipientPub)?.username,
      },
      keys.priv,
      h.acc,
    );
    h.chain.push(block);
    this.unclaimedSends.set(block.hash, { fromPub: senderPub, toPub: recipientPub, amount });
    this.allBlocks.set(block.hash, block);
    this.emit('block:added', block);
    this.emit('block:confirmed', block);
    return { block };
  }

  async createReceive(recipientPub: string, sendBlockHash: string, keys: SignerKeys): Promise<{ block?: Block; error?: string }> {
    const unclaimed = this.unclaimedSends.get(sendBlockHash);
    if (!unclaimed) return { error: 'Send block not found or already claimed' };
    if (unclaimed.toPub !== recipientPub) return { error: 'This send is not addressed to you' };
    const head = this.getAccountHead(recipientPub);
    if (!head) return { error: 'Account not opened' };

    const h = this.held.get(recipientPub)!;
    const block = createBlock(
      {
        accountId: recipientPub,
        index: head.index + 1,
        type: 'receive',
        previousHash: head.hash,
        shard: head.shard,
        timestamp: Date.now(),
        balance: head.balance + BigInt(Math.round(unclaimed.amount)),
        sourceHash: sendBlockHash,
        amount: BigInt(Math.round(unclaimed.amount)),
        senderPub: unclaimed.fromPub,
        senderName: this.accountsByPub.get(unclaimed.fromPub)?.username,
      },
      keys.priv,
      h.acc,
    );
    h.chain.push(block);
    this.claimedSends.add(sendBlockHash);
    this.unclaimedSends.delete(sendBlockHash);
    this.allBlocks.set(block.hash, block);
    this.emit('block:added', block);
    this.emit('block:confirmed', block);
    return { block };
  }

  /**
   * Append a signed account-update block: a metadata patch (username, profile,
   * linkedAnchor, pqPub, …) on the account's own chain, balance unchanged.
   */
  async createUpdate(pub: string, updates: Record<string, string>, keys: SignerKeys): Promise<{ block?: Block; error?: string }> {
    const head = this.getAccountHead(pub);
    if (!head) return { error: 'Account not opened' };
    if (this.equivocated.has(pub)) return { error: 'Account frozen' };
    if (!updates || Object.keys(updates).length === 0) return { error: 'No updates provided' };

    const h = this.held.get(pub)!;
    const block = createBlock(
      {
        accountId: pub,
        index: head.index + 1,
        type: 'update',
        previousHash: head.hash,
        shard: head.shard,
        timestamp: Date.now(),
        balance: head.balance, // updates never move balance
        updates,
      },
      keys.priv,
      h.acc,
    );
    h.chain.push(block);
    this.allBlocks.set(block.hash, block);
    this.applyAccountUpdate(pub, updates);
    this.emit('block:added', block);
    this.emit('block:confirmed', block);
    return { block };
  }

  /** Apply a metadata patch to the local account record (username re-indexed). */
  private applyAccountUpdate(pub: string, updates: Record<string, string>): void {
    const acc = this.accountsByPub.get(pub);
    if (acc && typeof updates.username === 'string' && updates.username && updates.username !== acc.username) {
      this.usernameToPub.delete(acc.username);
      acc.username = updates.username;
      this.usernameToPub.set(updates.username, pub);
    }
    this.emit('account:updated', { pub, updates });
  }

  // ── Native NFTs ──────────────────────────────────────────────────────────────

  /** Deterministic, collision-free token id: unique per (minter, chain index, content). */
  private nftTokenId(minter: string, index: number, contentRef: string): Hex {
    return hashHex(utf8ToBytes(`nft:${minter}:${index}:${contentRef}`));
  }

  /** Mint a new NFT bound to `contentRef` (a content CID) + metadata; owner = minter. */
  async createMintNft(pub: string, contentRef: string, meta: Record<string, string>, keys: SignerKeys): Promise<{ block?: Block; tokenId?: string; error?: string }> {
    const head = this.getAccountHead(pub);
    if (!head) return { error: 'Account not opened' };
    if (this.equivocated.has(pub)) return { error: 'Account frozen' };
    if (!contentRef) return { error: 'contentRef required' };
    const h = this.held.get(pub)!;
    const index = head.index + 1;
    const tokenId = this.nftTokenId(pub, index, contentRef);
    const block = createBlock(
      { accountId: pub, index, type: 'nft-mint', previousHash: head.hash, shard: head.shard,
        timestamp: Date.now(), balance: head.balance, tokenId, contentRef, nftMeta: meta },
      keys.priv, h.acc,
    );
    h.chain.push(block);
    this.allBlocks.set(block.hash, block);
    this.applyNftMint(block);
    this.emit('block:added', block);
    this.emit('block:confirmed', block);
    return { block, tokenId };
  }

  /** Transfer an owned NFT to a recipient — claimable by them via {@link createReceiveNft}. */
  async createTransferNft(pub: string, tokenId: string, recipientIdentifier: string, keys: SignerKeys): Promise<{ block?: Block; error?: string }> {
    const recipientPub = this.resolveToPublicKey(recipientIdentifier);
    if (!recipientPub) return { error: 'Recipient not found' };
    if (this.equivocated.has(pub)) return { error: 'Account frozen' };
    if (this.nftOwner.get(tokenId) !== pub) return { error: 'You do not own this NFT' };
    const head = this.getAccountHead(pub)!;
    const h = this.held.get(pub)!;
    const block = createBlock(
      { accountId: pub, index: head.index + 1, type: 'nft-send', previousHash: head.hash, shard: head.shard,
        timestamp: Date.now(), balance: head.balance, tokenId, recipient: recipientPub,
        recipientName: this.accountsByPub.get(recipientPub)?.username },
      keys.priv, h.acc,
    );
    h.chain.push(block);
    this.allBlocks.set(block.hash, block);
    this.applyNftSend(block);
    this.emit('block:added', block);
    this.emit('block:confirmed', block);
    return { block };
  }

  /** Claim an incoming NFT transfer — the recipient becomes the owner. */
  async createReceiveNft(recipientPub: string, nftSendHash: string, keys: SignerKeys): Promise<{ block?: Block; error?: string }> {
    // Every other mutating entry point refuses on a frozen account; this one did
    // not, so a claim could still append to an equivocated chain.
    if (this.equivocated.has(recipientPub)) return { error: 'Account frozen' };
    const unclaimed = this.unclaimedNftTransfers.get(nftSendHash);
    if (!unclaimed) return { error: 'NFT transfer not found or already claimed' };
    if (unclaimed.toPub !== recipientPub) return { error: 'This NFT is not addressed to you' };
    const head = this.getAccountHead(recipientPub);
    if (!head) return { error: 'Account not opened' };
    const h = this.held.get(recipientPub)!;
    const block = createBlock(
      { accountId: recipientPub, index: head.index + 1, type: 'nft-receive', previousHash: head.hash, shard: head.shard,
        timestamp: Date.now(), balance: head.balance, tokenId: unclaimed.tokenId, sourceHash: nftSendHash,
        senderPub: unclaimed.fromPub, senderName: this.accountsByPub.get(unclaimed.fromPub)?.username },
      keys.priv, h.acc,
    );
    h.chain.push(block);
    this.allBlocks.set(block.hash, block);
    this.applyNftReceive(block);
    this.emit('block:added', block);
    this.emit('block:confirmed', block);
    return { block };
  }

  /** Permanently destroy an owned NFT. */
  async createBurnNft(pub: string, tokenId: string, keys: SignerKeys): Promise<{ block?: Block; error?: string }> {
    if (this.equivocated.has(pub)) return { error: 'Account frozen' };
    if (this.nftOwner.get(tokenId) !== pub) return { error: 'You do not own this NFT' };
    const head = this.getAccountHead(pub)!;
    const h = this.held.get(pub)!;
    const block = createBlock(
      { accountId: pub, index: head.index + 1, type: 'nft-burn', previousHash: head.hash, shard: head.shard,
        timestamp: Date.now(), balance: head.balance, tokenId },
      keys.priv, h.acc,
    );
    h.chain.push(block);
    this.allBlocks.set(block.hash, block);
    this.applyNftBurn(block);
    this.emit('block:added', block);
    this.emit('block:confirmed', block);
    return { block };
  }

  // Apply helpers — shared by local create + foreign addBlock so both paths agree.
  /**
   * Record this account's latest own-chain position for a token and re-derive
   * the owner. Ignores anything at or below an index already seen for the same
   * account, so a re-delivered or out-of-order block can never rewind custody.
   */
  private recordNftCustody(tokenId: string, accountId: string, index: number, holds: boolean): void {
    let perAccount = this.nftCustody.get(tokenId);
    if (!perAccount) this.nftCustody.set(tokenId, (perAccount = new Map()));
    const prev = perAccount.get(accountId);
    if (prev && prev.index >= index) return;
    perAccount.set(accountId, { index, holds });
    this.recomputeNftOwner(tokenId);
  }

  private recomputeNftOwner(tokenId: string): void {
    if (this.burnedNfts.has(tokenId)) { this.nftOwner.delete(tokenId); return; }
    const perAccount = this.nftCustody.get(tokenId);
    if (!perAccount) return;
    const holders = [...perAccount.entries()].filter(([, v]) => v.holds).map(([id]) => id);
    if (holders.length === 1) { this.nftOwner.set(tokenId, holders[0]!); return; }
    if (holders.length === 0) { this.nftOwner.delete(tokenId); return; }
    // Two holders is only reachable MID-replay — a chain whose later send has
    // not been applied yet. Keep the incumbent if it is still among them so the
    // view doesn't flicker; the extra holder resolves as its own chain finishes.
    const current = this.nftOwner.get(tokenId);
    if (!current || !holders.includes(current)) this.nftOwner.set(tokenId, holders[holders.length - 1]!);
  }

  private applyNftMint(b: Block): void {
    if (!b.tokenId || !b.contentRef) return;
    this.nftInfo.set(b.tokenId, { minter: b.accountId, contentRef: b.contentRef, meta: b.nftMeta ?? {} });
    this.recordNftCustody(b.tokenId, b.accountId, b.index, true);
    this.emit('nft:minted', { tokenId: b.tokenId, owner: b.accountId });
  }
  private applyNftSend(b: Block): void {
    if (!b.tokenId || !b.recipient) return;
    this.recordNftCustody(b.tokenId, b.accountId, b.index, false);
    if (!this.claimedNftTransfers.has(b.hash)) {
      this.unclaimedNftTransfers.set(b.hash, { tokenId: b.tokenId, fromPub: b.accountId, toPub: b.recipient });
    }
  }
  private applyNftReceive(b: Block): void {
    if (!b.tokenId) return;
    if (b.sourceHash) { this.claimedNftTransfers.add(b.sourceHash); this.unclaimedNftTransfers.delete(b.sourceHash); }
    this.recordNftCustody(b.tokenId, b.accountId, b.index, true);
    this.emit('nft:transferred', { tokenId: b.tokenId, owner: this.nftOwner.get(b.tokenId) ?? b.accountId });
  }
  private applyNftBurn(b: Block): void {
    if (!b.tokenId) return;
    this.burnedNfts.add(b.tokenId);
    this.recordNftCustody(b.tokenId, b.accountId, b.index, false);
    this.nftOwner.delete(b.tokenId);
    this.emit('nft:burned', { tokenId: b.tokenId });
  }

  getNftOwner(tokenId: string): string | undefined { return this.nftOwner.get(tokenId); }
  getNftInfo(tokenId: string): { minter: string; contentRef: string; meta: Record<string, string> } | undefined { return this.nftInfo.get(tokenId); }
  isNftBurned(tokenId: string): boolean { return this.burnedNfts.has(tokenId); }
  /** All NFTs currently owned by `pub` (with their content + metadata). */
  getNftsOwnedBy(pub: string): { tokenId: string; contentRef: string; meta: Record<string, string>; minter: string }[] {
    const out: { tokenId: string; contentRef: string; meta: Record<string, string>; minter: string }[] = [];
    for (const [tokenId, owner] of this.nftOwner) {
      if (owner !== pub) continue;
      const info = this.nftInfo.get(tokenId);
      if (info) out.push({ tokenId, contentRef: info.contentRef, meta: info.meta, minter: info.minter });
    }
    return out;
  }
  /** Incoming NFT transfers addressed to `pub` that haven't been claimed yet. */
  getUnclaimedNftsForAccount(pub: string): { nftSendHash: string; tokenId: string; fromPub: string }[] {
    const out: { nftSendHash: string; tokenId: string; fromPub: string }[] = [];
    for (const [hash, t] of this.unclaimedNftTransfers) if (t.toPub === pub) out.push({ nftSendHash: hash, tokenId: t.tokenId, fromPub: t.fromPub });
    return out;
  }

  // ── Storage economy ──────────────────────────────────────────────────────────
  //
  // Owner-signed register / deregister / settle. The lease is observed service
  // (`CustodyLiveness`), never an on-chain renewal (growth driven by the clock).
  // Settle mints, so the rules bounding it live in `ProviderLedger.validate` /
  // `settlementOutcome`, applied identically when issuing and in `addBlock`.

  /** Declare storage capacity — registering, or revising an existing declaration. */
  async createStorageRegister(
    pub: string, capacityGB: number, keys: SignerKeys, deviceId?: string,
  ): Promise<{ block?: Block; error?: string }> {
    const head = this.getAccountHead(pub);
    if (!head) return { error: 'Account not opened' };
    if (this.equivocated.has(pub)) return { error: 'Account frozen' };
    if (!Number.isFinite(capacityGB) || capacityGB <= 0) return { error: 'capacityGB must be a positive number' };
    return this.appendStorageBlock(pub, keys, 'storage-register', head.balance, {
      capacityGB,
      ...(deviceId ? { deviceId } : {}),
    });
  }

  /** Release the lease and leave the storage ledger. */
  async createStorageDeregister(pub: string, keys: SignerKeys): Promise<{ block?: Block; error?: string }> {
    const head = this.getAccountHead(pub);
    if (!head) return { error: 'Account not opened' };
    const provider = this.providerLedger.providers.get(pub);
    if (!provider || provider.capacityGB <= 0) return { error: 'Not a registered storage provider' };
    return this.appendStorageBlock(pub, keys, 'storage-deregister', head.balance, {
      capacityGB: provider.capacityGB,
    });
  }

  /**
   * Settle reader-attested service into a minted payout. The receipts ride IN
   * the block so every peer re-derives the same figure (`settlementCredit`), and
   * the amount is computed with validation's own function, never claimed.
   */
  async createStorageSettle(
    pub: string, keys: SignerKeys, receipts: ReadonlyArray<{ receipt: unknown; signature: string }>,
    periodIndex: number,
    roots?: { publishRoot?: string; serviceRoot?: string; storedBytes?: number },
  ): Promise<{ block?: Block; error?: string }> {
    const head = this.getAccountHead(pub);
    if (!head) return { error: 'Account not opened' };
    const provider = this.providerLedger.providers.get(pub);
    if (!provider || provider.capacityGB <= 0) return { error: 'Not a registered storage provider' };
    if (receipts.length === 0) return { error: 'No receipts to settle' };

    const storage = {
      periodIndex,
      receipts: receipts as never,
      ...(roots?.publishRoot ? { publishRoot: roots.publishRoot } : {}),
      ...(roots?.serviceRoot ? { serviceRoot: roots.serviceRoot } : {}),
      // What this account stores, hence BURNS — in the block so every validator
      // subtracts the same figure. ⚠ OPEN: self-reported (SCREENING.md §11, S2).
      storedBytes: Math.max(0, Math.floor(roots?.storedBytes ?? 0)),
    } as StoragePayload;

    // The validator's own function, never caller arithmetic: their agreeing is the security argument.
    const probe = { accountId: pub, storage } as unknown as Block;
    const credit = this.providerLedger.settlementCredit(probe);
    if (credit.payableBytes <= 0) return { error: `Nothing payable: ${credit.reason}` };

    // Bytes are not currency: `settlementOutcome` converts at 1 UNIT per GB served
    // minus the burn above the free tier, in milli-UNIT (minting bytes paid ~10⁶× too much).
    const outcome = settlementOutcome({
      claim: {
        creditedBytes: credit.payableBytes,
        distinctReaders: credit.distinctReaders,
        storedBytes: storage.storedBytes ?? 0,
        periodIndex,
      },
    });
    // Burn > mint: no block is written and that period's burn is never charged —
    // there is no debt primitive (ARCHITECTURE.md §13 R10, PROPOSALS D2).
    const payable = Math.max(0, outcome.net);
    if (payable <= 0) {
      return { error: `Nothing payable: storage burn ${outcome.burned} exceeds service credit ${outcome.minted}` };
    }
    const amount = BigInt(payable);
    return this.appendStorageBlock(
      pub, keys, 'storage-settle', head.balance + amount, storage, amount,
    );
  }

    private appendStorageBlock(
    pub: string, keys: SignerKeys, type: Block['type'], balance: bigint,
    storage: StoragePayload, amount?: bigint, timestamp = Date.now(),
  ): { block?: Block; error?: string } {
    const head = this.getAccountHead(pub)!;
    const h = this.held.get(pub)!;
    const block = createBlock(
      {
        accountId: pub, index: head.index + 1, type, previousHash: head.hash, shard: head.shard,
        timestamp, balance, storage, ...(amount !== undefined ? { amount } : {}),
      },
      keys.priv,
      h.acc,
    );
    h.chain.push(block);
    this.allBlocks.set(block.hash, block);
    this.providerLedger.apply(block, timestamp);
    this.emitStorageEvent(block);
    this.emit('block:added', block);
    this.emit('block:confirmed', block);
    return { block };
  }

  /** Storage events StorageManager listens for. */
  private emitStorageEvent(block: Block): void {
    switch (block.type) {
      case 'storage-register':
        this.emit('storage:registered', { pub: block.accountId, capacityGB: block.storage?.capacityGB ?? 0 });
        break;
      case 'storage-deregister':
        this.emit('storage:deregistered', { pub: block.accountId });
        break;
      case 'storage-settle':
        this.emit('storage:settled', {
          pub: block.accountId,
          amount: Number(block.amount ?? 0n),
          periodIndex: block.storage?.periodIndex ?? 0,
          readers: block.storage?.receipts?.length ?? 0,
        });
        break;
      default:
        break;
    }
  }

  /**
   * Install the provider set learned from the archives (see
   * engine/content/provider-discovery). Kept apart from the providers whose
   * chains we hold: discovered records are verified SIGNATURES, not verified
   * chain state, so they feed selection and never settlement validation.
   */
  setDiscoveredProviders(records: readonly StorageProviderState[]): void {
    this.providerLedger.setDiscovered(records);
  }

  /** Is this provider's custody lease live right now? (Never "did it once register".) */
  isProviderLive(pub: string, now = Date.now()): boolean {
    return this.providerLedger.isLive(pub, now);
  }

  /** Providers whose lease is live — the only ones that may count toward redundancy. */
  liveStorageProviders(now = Date.now()): StorageProviderState[] {
    return this.providerLedger.liveProviders(now);
  }

  // ── Applying remote blocks (from the network) ────────────────────────────────

  /**
   * Apply a block received from a peer: full validation (content hash, signature,
   * index/previousHash linkage, accumulator root) then optimistic confirmation.
   */
  addBlock(block: Block): { success: boolean; error?: string } {
    if (computeContentHash(block) !== block.hash) return { success: false, error: 'content hash mismatch' };
    if (!verifyBlockSignature(block)) return { success: false, error: 'invalid signature' };
    // Frozen: an equivocating account's chain is rejected outright.
    if (this.equivocated.has(block.accountId)) return { success: false, error: 'account equivocated' };

    let h = this.held.get(block.accountId);
    if (block.index === 0) {
      if (block.type !== 'open' || block.previousHash !== GENESIS_PREV) return { success: false, error: 'bad genesis' };
      // Balance conservation: an open mints EXACTLY the genesis amount, no more.
      if (block.balance !== MINT) return { success: false, error: 'open must mint exactly the genesis amount' };
      if (h) {
        if (h.chain[0]?.hash === block.hash) return { success: true };
        this.flagEquivocation(h.chain[0], block);   // two different opens, same account
        this.allBlocks.set(block.hash, block);       // retain the sibling so committees can tally the fork
        return { success: false, error: 'conflicting open' };
      }
      h = { chain: [], acc: new AccountAccumulator() };
      this.held.set(block.accountId, h);
    } else {
      if (!h) return { success: false, error: 'missing prior chain' };
      const head = h.chain[h.chain.length - 1]!;
      if (block.index <= head.index) {
        const existing = h.chain[block.index];
        if (existing?.hash === block.hash) return { success: true };
        if (existing) {
          this.flagEquivocation(existing, block);   // fork at the same height = double-spend
          this.allBlocks.set(block.hash, block);     // retain the sibling so committees can tally the fork
        }
        return { success: false, error: 'stale/conflicting' };
      }
      if (block.index !== head.index + 1) return { success: false, error: 'non-sequential' };
      if (block.previousHash !== head.hash) return { success: false, error: 'previousHash mismatch' };
      // Balance conservation: a self-signed block passes hash/signature/linkage, so
      // only this arithmetic stops it minting (fraud proofs see a single valid chain).
      if (block.type === 'update' && block.balance !== head.balance) {
        return { success: false, error: 'update must preserve balance' };
      }
      if (block.type === 'send') {
        if (block.amount === undefined || block.amount <= 0n) return { success: false, error: 'send amount must be positive' };
        if (block.balance < 0n || block.balance !== head.balance - block.amount) return { success: false, error: 'send balance inconsistent' };
      }
      if (block.type === 'receive') {
        if (block.amount === undefined || block.amount <= 0n) return { success: false, error: 'receive amount must be positive' };
        if (block.balance !== head.balance + block.amount) return { success: false, error: 'receive balance inconsistent' };
        // If we hold the source send, the amount must match it; if not, the
        // self-consistent delta above still bounds the damage.
        const src = block.sourceHash ? this.allBlocks.get(block.sourceHash) : undefined;
        if (src && (src.type !== 'send' || src.recipient !== block.accountId || src.amount !== block.amount)) {
          return { success: false, error: 'receive does not match source send' };
        }
      }
      // NFT blocks never move balance, and each has its own ownership invariant.
      if (block.type === 'nft-mint') {
        if (block.balance !== head.balance) return { success: false, error: 'nft-mint must preserve balance' };
        if (!block.tokenId || !block.contentRef) return { success: false, error: 'nft-mint missing token/content' };
        // Uniqueness from `nftInfo`/`burnedNfts` (written only by mint/burn), NOT
        // nftOwner: a receive replayed first sets an owner before the mint, and
        // rejecting the genuine mint truncated the minter's chain on reload.
        if (this.nftInfo.has(block.tokenId) || this.burnedNfts.has(block.tokenId)) {
          return { success: false, error: 'nft tokenId already exists' };
        }
      }
      if (block.type === 'nft-send') {
        if (block.balance !== head.balance) return { success: false, error: 'nft-send must preserve balance' };
        if (!block.tokenId || !block.recipient) return { success: false, error: 'nft-send missing token/recipient' };
        // Owner — OR already claimed by a receive that replayed first (cross-account
        // order). A genuine non-owner forgery is neither, so it's still rejected.
        if (this.nftOwner.get(block.tokenId) !== block.accountId && !this.claimedNftTransfers.has(block.hash)) {
          return { success: false, error: 'nft-send: not the owner' };
        }
      }
      if (block.type === 'nft-receive') {
        if (block.balance !== head.balance) return { success: false, error: 'nft-receive must preserve balance' };
        if (!block.tokenId || !block.sourceHash) return { success: false, error: 'nft-receive missing token/source' };
        // Check the source nft-send when held; if absent (replay order), apply
        // optimistically — any holder of the source rejects a forgery.
        const src = this.allBlocks.get(block.sourceHash);
        if (src && (src.type !== 'nft-send' || src.recipient !== block.accountId || src.tokenId !== block.tokenId)) {
          return { success: false, error: 'nft-receive does not match source' };
        }
      }
      if (block.type === 'nft-burn') {
        if (block.balance !== head.balance) return { success: false, error: 'nft-burn must preserve balance' };
        if (!block.tokenId) return { success: false, error: 'nft-burn missing token' };
        if (this.nftOwner.get(block.tokenId) !== block.accountId) return { success: false, error: 'nft-burn: not the owner' };
      }
      // Storage: balance conservation FIRST, separately from the provider rules —
      // settle is the one minting type, and nothing else in the stack catches a
      // validly-signed settle naming any balance it likes.
      if (block.type === 'storage-register' || block.type === 'storage-deregister') {
        if (block.balance !== head.balance) return { success: false, error: `${block.type} must preserve balance` };
      }
      if (block.type === 'storage-settle') {
        // Amount must equal the balance movement, so what is validated is what is paid.
        if (block.amount === undefined || block.amount <= 0n) return { success: false, error: 'storage-settle amount must be positive' };
        if (block.balance !== head.balance + block.amount) return { success: false, error: 'storage-settle balance inconsistent' };
      }
      if (block.type.startsWith('storage-')) {
        const err = this.providerLedger.validate(block, Date.now());
        if (err) return { success: false, error: err };
      }
    }
    if (h.acc.rootWithHex(block.hash) !== block.accumulatorRoot) return { success: false, error: 'accumulator root mismatch' };
    h.acc.append(block.hash);
    h.chain.push(block);

    if (block.type === 'send' && block.recipient && block.amount !== undefined) {
      // Only offer as unclaimed if a receive hasn't already claimed it (replay order).
      if (!this.claimedSends.has(block.hash)) {
        this.unclaimedSends.set(block.hash, { fromPub: block.accountId, toPub: block.recipient, amount: Number(block.amount) });
      }
    } else if (block.type === 'receive' && block.sourceHash) {
      this.claimedSends.add(block.sourceHash);
      this.unclaimedSends.delete(block.sourceHash);
    } else if (block.type === 'update' && block.updates) {
      this.applyAccountUpdate(block.accountId, block.updates);
    } else if (block.type === 'nft-mint') {
      this.applyNftMint(block);
    } else if (block.type === 'nft-send') {
      this.applyNftSend(block);
    } else if (block.type === 'nft-receive') {
      this.applyNftReceive(block);
    } else if (block.type === 'nft-burn') {
      this.applyNftBurn(block);
    } else if (block.type.startsWith('storage-')) {
      this.providerLedger.apply(block, Date.now());
      this.emitStorageEvent(block);
    }
    this.allBlocks.set(block.hash, block);
    this.appliedAt.set(block.hash, Date.now());  // foreign block enters the challenge window
    this.emit('block:added', block);
    this.emit('block:confirmed', block);
    return { success: true };
  }

  // ── G2: counterparty proof packets (claim without holding the chain) ─────────

  /** Serve a proof packet for a transfer on a chain this node holds. */
  buildCounterpartyPacket(senderPub: string, sendHash: string): CounterpartyPacket | null {
    const h = this.held.get(senderPub);
    if (!h || h.chain.length === 0) return null;
    return buildPacketFromChain(h.chain, sendHash);
  }

  /** Serve a mint proof for a token whose MINTER's chain this node holds. */
  buildMintProof(minterPub: string, tokenId: string): MintProof | null {
    const h = this.held.get(minterPub);
    if (!h || h.chain.length === 0) return null;
    return buildMintProofFromChain(h.chain, tokenId);
  }

  /**
   * Register a token's verified mint record without holding the minter's chain
   * — the second half of an NFT claim (the transfer packet proves the send;
   * this proves what the token IS). Idempotent, and deliberately does NOT touch
   * `nftOwner`: ownership follows from the receive block, and the minter has
   * usually long since transferred the token away.
   */
  registerVerifiedMint(proof: MintProof, tokenId: string): { ok: boolean; error?: string } {
    if (this.nftInfo.has(tokenId)) return { ok: true };
    const mint = proof.mintBlock;
    if (this.equivocated.has(mint.accountId)) return { ok: false, error: 'minter equivocated' };
    if (this.burnedNfts.has(tokenId)) return { ok: false, error: 'token burned' };
    const v = verifyMintProof(proof, tokenId, this.identityPolicy);
    if (!v.ok) return { ok: false, error: v.reason };
    this.allBlocks.set(mint.hash, mint);
    this.nftInfo.set(tokenId, {
      minter: mint.accountId,
      contentRef: mint.contentRef!,
      meta: mint.nftMeta ?? {},
    });
    return { ok: true };
  }

  /**
   * Re-seat a persisted FOREIGN block from an earlier proof claim, which
   * `addBlock` rejects for want of its chain. Lose the `nft-mint` and the token
   * renders as nothing; lose the `nft-send` (the sender's give-up index) and a
   * round-tripped NFT hops back. Re-checks hash + signature (inclusion was proven
   * at claim time); never assigns ownership to us. ARCHITECTURE.md §4.3.
   */
  restoreVerifiedBlock(block: Block): boolean {
    if (computeContentHash(block) !== block.hash || !verifyBlockSignature(block)) return false;
    if (block.type === 'nft-mint') {
      if (!block.tokenId || !block.contentRef) return false;
      if (this.burnedNfts.has(block.tokenId)) return false;
      this.allBlocks.set(block.hash, block);
      if (!this.nftInfo.has(block.tokenId)) {
        this.nftInfo.set(block.tokenId, {
          minter: block.accountId, contentRef: block.contentRef, meta: block.nftMeta ?? {},
        });
      }
      return true;
    }
    if (block.type === 'nft-send') {
      if (!block.tokenId || !block.recipient) return false;
      this.allBlocks.set(block.hash, block);
      this.applyNftSend(block);   // records "sender gave it up at index N"
      return true;
    }
    if (block.type === 'send') {
      if (!block.recipient || block.amount === undefined) return false;
      this.allBlocks.set(block.hash, block);
      if (!this.claimedSends.has(block.hash) && !this.unclaimedSends.has(block.hash)) {
        this.unclaimedSends.set(block.hash, {
          fromPub: block.accountId, toPub: block.recipient, amount: Number(block.amount),
        });
      }
      return true;
    }
    return false;
  }

  /**
   * G2 receive path: verify a counterparty packet (verified-human genesis,
   * signed head, inclusion of the send) and register ONLY the send, so
   * `createReceive` can run without the sender's chain — O(log chain).
   * `nft-send` too; its claim also needs {@link registerVerifiedMint}, since the
   * mint record lives on the minter's chain.
   */
  registerVerifiedSend(packet: CounterpartyPacket, recipientPub: string): { ok: boolean; error?: string } {
    const send = packet.sendBlock;
    if (this.equivocated.has(send.accountId)) return { ok: false, error: 'sender equivocated' };
    const v = verifyPacket(packet, recipientPub, this.identityPolicy);
    if (!v.ok) return { ok: false, error: v.reason };

    if (send.type === 'nft-send') {
      if (!send.tokenId) return { ok: false, error: 'nft-send missing token' };
      if (this.claimedNftTransfers.has(send.hash)) return { ok: false, error: 'already claimed' };
      if (this.burnedNfts.has(send.tokenId)) return { ok: false, error: 'token burned' };
      // Register JUST the send (O(1)) — never the chain.
      this.allBlocks.set(send.hash, send);
      if (!this.unclaimedNftTransfers.has(send.hash)) {
        this.unclaimedNftTransfers.set(send.hash, {
          tokenId: send.tokenId,
          fromPub: send.accountId,
          toPub: recipientPub,
        });
      }
      return { ok: true };
    }

    if (this.claimedSends.has(send.hash)) return { ok: false, error: 'already claimed' };

    // Register JUST the send (O(1)) — head/open blocks are verification inputs only.
    this.allBlocks.set(send.hash, send);
    if (!this.unclaimedSends.has(send.hash)) {
      this.unclaimedSends.set(send.hash, {
        fromPub: send.accountId,
        toPub: recipientPub,
        amount: Number(send.amount ?? 0),
      });
    }
    return { ok: true };
  }

  // ── Fraud-proof conflict safety ──────────────────────────────────────────────

  /** Locally-detected fork: build self-incriminating evidence and freeze the account. */
  private flagEquivocation(a: Block, b: Block): void {
    const ev = proveDoubleSpend(a, b);
    if (ev) this.freezeEquivocator(ev);  // null if not a genuine same-height fork
  }

  /**
   * Apply double-spend evidence received from the network. Verifies the evidence
   * (both blocks valid + genuinely conflicting) before freezing — never trust a
   * peer's claim. Idempotent; returns true if this newly froze the account.
   */
  applyEvidence(ev: DoubleSpendEvidence): boolean {
    return verifyDoubleSpend(ev) && this.freezeEquivocator(ev);
  }

  /** Apply evidence from two received blocks (node receive path); verifies before freezing. */
  applyEvidenceFromBlocks(a: Block, b: Block): boolean {
    const ev = proveDoubleSpend(a, b);
    return ev ? this.applyEvidence(ev) : false;
  }

  private freezeEquivocator(ev: DoubleSpendEvidence): boolean {
    if (this.equivocated.has(ev.accountId)) return false;  // already frozen
    this.equivocated.set(ev.accountId, ev);
    // Void the account's unclaimed sends + NFT transfers so nothing can still be claimed.
    for (const [hash, s] of this.unclaimedSends) if (s.fromPub === ev.accountId) this.unclaimedSends.delete(hash);
    for (const [hash, t] of this.unclaimedNftTransfers) if (t.fromPub === ev.accountId) this.unclaimedNftTransfers.delete(hash);
    // Slashing: a double-spending validator forfeits its bond (skin in the game).
    const burned = this.validatorRegistry.slash(ev.accountId);
    if (burned > 0n) this.emit('validator:slashed', { id: ev.accountId, burned, reason: 'double-spend' });
    this.emit('account:equivocated', ev);
    return true;
  }

  isEquivocated(pub: string): boolean { return this.equivocated.has(pub); }
  getEquivocationEvidence(pub: string): DoubleSpendEvidence | undefined { return this.equivocated.get(pub); }
  allEquivocationEvidence(): DoubleSpendEvidence[] { return [...this.equivocated.values()]; }

  // ── Validator state + epochs (committee voting) ──────────────────────────────

  /**
   * Bond stake to become / strengthen a shard validator. Bonded amount is locked
   * (not spendable via {@link createSend}) and capped at the free mint. Default
   * amount bonds all currently-free balance up to the cap.
   */
  bondStake(pub: string, amount?: bigint): { ok: boolean; reason?: string } {
    const head = this.getAccountHead(pub);
    if (!head) return { ok: false, reason: 'account not opened' };
    if (this.equivocated.has(pub)) return { ok: false, reason: 'account frozen' };
    const free = head.balance - this.validatorRegistry.bondedOf(pub);
    const amt = amount ?? free;
    if (amt <= 0n) return { ok: false, reason: 'nothing to bond' };
    if (amt > free) return { ok: false, reason: 'amount exceeds free balance' };
    const r = this.validatorRegistry.bond(pub, amt);
    if (r.ok) this.emit('validator:bonded', { id: pub, amount: amt, bonded: this.validatorRegistry.bondedOf(pub) });
    return r;
  }

  isValidator(pub: string): boolean { return this.validatorRegistry.isValidator(pub); }
  isSlashed(pub: string): boolean { return this.validatorRegistry.isSlashed(pub); }
  bondedOf(pub: string): bigint { return this.validatorRegistry.bondedOf(pub); }
  /** This account's current age-weighted voting weight (0 if not a validator). */
  validatorWeight(pub: string): number { return this.validatorRegistry.weightOf(pub); }
  /** Summed validator weight — the sortition denominator (`totalWeight`). */
  totalValidatorWeight(): number { return this.validatorRegistry.totalWeight(); }
  /** All currently-eligible validators (for committee sortition over the global pool). */
  validatorSet(): Hex[] { return this.validatorRegistry.validators(); }

  get currentEpoch(): number { return this.epoch; }
  /** The seed driving sortition for the current epoch. */
  currentSeed(): Hex { return this.seeds.seedFor(this.epoch)!; }
  seedFor(epoch: number): Hex | undefined { return this.seeds.seedFor(epoch); }
  get committeeSize(): number { return DEFAULT_COMMITTEE_SIZE; }

  private makeCommittee(): CommitteeFinality {
    // Weight + seed are read live (closures) so the committee tracks the current
    // validator set even after reset() swaps the registry. Past epochs resolve
    // against the frozen snapshot; the current/genesis epoch falls back to live.
    const weights: WeightSource = {
      weightOf: (id, epoch) => {
        const snap = this.epochWeightSnapshots.get(epoch);
        return snap ? (snap.byId.get(id) ?? 0) : this.validatorRegistry.weightOf(id);
      },
      totalWeight: (epoch) => {
        const snap = this.epochWeightSnapshots.get(epoch);
        return snap ? snap.total : this.validatorRegistry.totalWeight();
      },
    };
    return new CommitteeFinality(
      { committeeSize: DEFAULT_COMMITTEE_SIZE },
      weights,
      (epoch) => this.seeds.seedFor(epoch),
    );
  }

  private snapshotWeights(): { total: number; byId: Map<string, number> } {
    const byId = new Map<string, number>();
    let total = 0;
    for (const id of this.validatorRegistry.validators()) {
      const w = this.validatorRegistry.weightOf(id);
      byId.set(id, w);
      total += w;
    }
    return { total, byId };
  }

  /**
   * Apply a committee member's vote toward finalizing a block (V5). Verifies the
   * VRF sortition proof + signature, tallies seats, and on an absolute 2/3-seat
   * quorum marks the block `final` (rejecting fork siblings). A voter that
   * equivocates (votes two siblings) is slashed via the fraud path. Idempotent;
   * returns whether the vote was counted and any finalization.
   */
  applyCommitteeVote(vote: CommitteeVote): { accepted: boolean; finalized?: string; reason?: string } {
    // Self-register the voted block on demand (bounded by committee activity, not
    // total blocks) so finality memory stays O(blocks under active voting).
    const block = this.allBlocks.get(vote.blockHash);
    if (block) this.committee.registerBlock(block);

    const r = this.committee.applyVote(vote);
    if (r.equivocation) {
      // A committee member double-voting is slashable evidence (no bond ⇒ no-op).
      const burned = this.validatorRegistry.slash(r.equivocation.voterId);
      if (burned > 0n) this.emit('validator:slashed', { id: r.equivocation.voterId, burned, reason: 'vote-equivocation' });
    }
    if (r.finalized) {
      this.emit('block:final', { hash: r.finalized });
      for (const h of r.rejected ?? []) this.emit('block:rejected', { hash: h });
    }
    return { accepted: r.accepted, finalized: r.finalized, reason: r.reason };
  }

  /** Is this block committee-finalized (the strongest status)? */
  isFinal(hash: string): boolean { return this.committee.isFinal(hash); }

  /**
   * Close the current epoch: fold this epoch's committee VRF `betas` into the seed
   * chain (→ next epoch's seed) and credit one activity-epoch to each validator that
   * participated. `activeValidators` defaults to the whole set; the vote layer (V5)
   * passes only the validators that actually voted so age stays participation-based.
   */
  advanceEpoch(betas: readonly Hex[] = [], activeValidators: Iterable<string> = this.validatorRegistry.validators()): number {
    this.seeds.commit(this.epoch, betas);
    this.epoch += 1;
    for (const id of activeValidators) this.validatorRegistry.creditActivity(id, 1);
    // Freeze the new epoch's weights so its committee is fixed (votes verify against
    // these, not later drift); prune snapshots beyond the retention window.
    this.epochWeightSnapshots.set(this.epoch, this.snapshotWeights());
    for (const e of this.epochWeightSnapshots.keys()) {
      if (e < this.epoch - EPOCH_WEIGHT_RETAIN) this.epochWeightSnapshots.delete(e);
    }
    this.committee.pruneStale(this.epoch); // bound finality memory: drop stalled fork tallies
    this.emit('epoch:advanced', { epoch: this.epoch, seed: this.seeds.seedFor(this.epoch)! });
    return this.epoch;
  }

  getUnclaimedForAccount(pub: string): { sendBlockHash: string; fromPub: string; amount: number }[] {
    const out: { sendBlockHash: string; fromPub: string; amount: number }[] = [];
    for (const [hash, s] of this.unclaimedSends) if (s.toPub === pub) out.push({ sendBlockHash: hash, fromPub: s.fromPub, amount: s.amount });
    return out;
  }

  // ── Stats / explorer ─────────────────────────────────────────────────────────

  getAllBlocks(): Block[] {
    const all: Block[] = [];
    for (const h of this.held.values()) all.push(...h.chain);
    return all.sort((a, b) => a.timestamp - b.timestamp);
  }

  /**
   * Counts over the chains this node HOLDS, by `getBlockStatus` — this node's
   * view, not the network's. O(held), which is O(own + followed).
   */
  getStats(): {
    network: string; totalAccounts: number; totalBlocks: number;
    finalBlocks: number; confirmedBlocks: number; pendingBlocks: number; rejectedBlocks: number;
    accounts: number; blocks: number;
  } {
    let blocks = 0, finalBlocks = 0, confirmedBlocks = 0, pendingBlocks = 0, rejectedBlocks = 0;
    for (const h of this.held.values()) {
      for (const b of h.chain) {
        blocks++;
        const st = this.getBlockStatus(b.hash);
        if (st === 'final') finalBlocks++;
        else if (st === 'confirmed') confirmedBlocks++;
        else if (st === 'pending') pendingBlocks++;
        else if (st === 'rejected') rejectedBlocks++;
      }
    }
    // Accounts we have any state for: registered records ∪ held chains (a remote
    // account synced via its open block lives in `held` before its record arrives).
    const totalAccounts = new Set<string>([...this.accountsByPub.keys(), ...this.held.keys()]).size;
    return {
      network: this.network,
      totalAccounts, totalBlocks: blocks, finalBlocks, confirmedBlocks, pendingBlocks, rejectedBlocks,
      accounts: totalAccounts, blocks,
    };
  }

  // ── Legacy-ledger compatibility surface ──────────────────────────────────────
  // Lets node.ts / main.ts treat this like the old ledger; contracts and fork
  // voting are inert stubs. When migrating a caller, delete its use of this.

  /** All blocks by hash, maintained as blocks are added/applied. */
  readonly allBlocks = new Map<string, Block>();
  /** Accounts by pub (iterated by publishLocalData and the UI). */
  get accounts(): Map<string, LedgerAccount> {
    return this.accountsByPub;
  }
  /**
   * Live provider profiles by pub. Exposed as the underlying map (not a copy)
   * because StorageManager writes off-chain telemetry — latency, spot-check
   * results, observed bytes — onto these objects in place.
   */
  get storageProviders(): Map<string, StorageProviderState> {
    return this.providerLedger.providers;
  }
  /** Deferred: smart contracts. */
  readonly contracts = new Map<string, LegacyContract>();
  /**
   * Inert: no fork voting (fraud proofs + committee finality instead). Every
   * block reads 'confirmed', so node.ts's conflict-vote path never reaches
   * getSiblings, which does not exist at runtime.
   */
  readonly votes: {
    registerBlock(blockHash: string, previousHash: string, accountPub: string): 'confirmed' | 'conflict';
    getStatus(blockHash: string): 'confirmed' | 'rejected' | 'pending' | 'conflict';
    getSiblings?(blockHash: string): string[];
  } = { registerBlock: () => 'confirmed' as const, getStatus: () => 'confirmed' as const };

  getAccountByPub(pub: string): LedgerAccount | undefined {
    return this.accountsByPub.get(pub);
  }
  getBlock(hash: string): Block | undefined {
    return this.allBlocks.get(hash);
  }
  getBlockStatus(hash: string): 'final' | 'confirmed' | 'rejected' | 'pending' | 'unknown' {
    const b = this.allBlocks.get(hash);
    if (!b) return 'unknown';
    if (this.equivocated.has(b.accountId)) return 'rejected';  // frozen by fraud proof
    if (this.committee.isFinal(hash)) return 'final';          // committee-finalized (V5)
    const at = this.appliedAt.get(hash);
    if (at !== undefined) {
      if (Date.now() - at < CHALLENGE_WINDOW_MS) return 'pending';  // recipient-witnessed window
      this.appliedAt.delete(hash);  // settled — free the entry (keeps the map bounded to in-window blocks)
    }
    return 'confirmed';
  }
  /**
   * Registered providers, best score first — the selection pool. NOT
   * lease-filtered (address fallback wants everything; StorageManager has a
   * warmup-aware rule). Anything counting replicas must use `liveStorageProviders()`.
   */
  getStorageProviders(): StorageProviderState[] {
    return this.providerLedger.allProviders();
  }
  getMaxAccountsPerFace(): number {
    return this.network === 'mainnet' ? 1 : 3;
  }
  getFaceAccountCount(): number {
    return 0; // dedup is by nullifier now, not faceMapHash
  }
  estimateBlockchainSizeBytes(): number {
    return this.allBlocks.size * 600;
  }
  /** Can the network take custody of this size now? Counts only LIVE leases with free space. */
  checkPublishFeasibility(fileSizeBytes: number, minCopies = 2): {
    feasible: boolean;
    providersWithCapacity: number;
    activeProviders: number;
    warning?: string;
  } {
    const live = this.providerLedger.liveProviders(Date.now());
    const withSpace = live.filter(p => this.providerLedger.freeBytes(p.pub) >= fileSizeBytes);
    const feasible = withSpace.length >= minCopies;
    return {
      feasible,
      providersWithCapacity: withSpace.length,
      activeProviders: live.length,
      warning: feasible ? undefined
        : `Only ${withSpace.length} live provider(s) have enough free space (need ≥ ${minCopies} for redundancy). Upload may not be fully replicated.`,
    };
  }
  castVote(_vote?: Vote): void {
    /* inert: fork safety is fraud proofs + committee finality */
  }
  processConflicts(): void {}
      purgeAccount(pub: string): void {
    this.held.delete(pub);
    this.providerLedger.providers.delete(pub);
    const acc = this.accountsByPub.get(pub);
    if (acc) this.usernameToPub.delete(acc.username);
    this.accountsByPub.delete(pub);
  }
  reset(): void {
    this.held.clear();
    this.accountsByPub.clear();
    this.usernameToPub.clear();
    this.unclaimedSends.clear();
    this.claimedSends.clear();
    this.claimedNftTransfers.clear();
    this.nftOwner.clear();
    this.nftCustody.clear();
    this.nftInfo.clear();
    this.unclaimedNftTransfers.clear();
    this.burnedNfts.clear();
    this.allBlocks.clear();
    this.equivocated.clear();
    this.appliedAt.clear();
    this.providerLedger.clear();
    this.validatorRegistry = new ValidatorRegistry(MINT);
    this.seeds = new EpochSeeds();
    this.epoch = 0;
    this.epochWeightSnapshots.clear();
    this.committee = this.makeCommittee();
  }

    private deferred(feature: string): { error: string } {
    return { error: `${feature} is not available in the engine slice (dApp phase)` };
  }
  // Legacy signatures; `block` is never set — the stub always returns `error`.
  createDeploy(_fromPub?: string, _name?: string, _code?: string, _keys?: unknown): { block?: Block; error: string } {
    return this.deferred('Contracts');
  }
  createCall(_fromPub?: string, _contractId?: string, _method?: string, _args?: unknown[], _keys?: unknown): { block?: Block; error: string } {
    return this.deferred('Contracts');
  }
}
