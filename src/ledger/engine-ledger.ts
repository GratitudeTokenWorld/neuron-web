import { milliUnits } from '../core/amount.js';
import { EventEmitter } from '../core/events.js';
import {
  createOpenBlock,
  createBlock,
  GENESIS_PREV,
  computeContentHash,
  verifyBlockSignature,
  type Block,
  type BlockContent,
  type StoragePayload,
} from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { createSubOpenFromDelegation, subAccountName } from '../engine/core/sub-accounts.js';
import { acceptJoinAnswer, answerJoinRequest, encodeJoinRequest, newJoinRequest, type JoinRequest } from '../engine/core/join-request.js';
import { publicKeyFromPrivate, type KeyPair } from '../engine/core/keys.js';
import { authorTimestamp } from '../engine/core/timestamps.js';
import {
  buildPacketFromChain, verifyPacket, buildMintProofFromChain, verifyMintProof,
  type CounterpartyPacket, type MintProof,
} from '../engine/core/counterparty-proof.js';
import type { QuorumPolicy } from '../engine/core/attestation.js';
import { authorOpenIdentity, checkOpenBlock } from '../engine/core/open-identity.js';
import { BAKED_ATTESTERS, identityPolicy as makeIdentityPolicy } from '../engine/core/trusted-attesters.js';
import { InMemoryIdentityRegistry, deriveCommitment } from '../engine/core/identity.js';
import { getShard, DEFAULT_NUM_SHARDS } from '../engine/core/partition.js';
import { proveDoubleSpend, verifyDoubleSpend, type DoubleSpendEvidence } from '../engine/consensus/fraud.js';
import { ValidatorRegistry } from '../engine/consensus/validators.js';
import { EpochSeeds } from '../engine/consensus/seed.js';
import { CommitteeFinality, type CommitteeVote } from '../engine/consensus/finality.js';
import type { Hex } from '../engine/core/hash.js';
import {
  ProviderLedger,
  type StorageProviderState,
} from '../engine/content/provider-ledger.js';
import {
  MINT, DEFAULT_COMMITTEE_SIZE, CHALLENGE_WINDOW_MS, EPOCH_WEIGHT_RETAIN, REQUIRED_ATTESTERS, DEV_ATTESTERS, DEV_RECALL_AFTER_MS,
  blockAt, type Held, type LedgerAccount, type OpenIdentity, type SignerKeys, type BlockStatus,
} from './engine/types.js';
import { NftState, nftTokenId, type PendingNft } from './engine/nft-state.js';
import { checkGenesis, checkLinkedBlock, type RuleContext } from './engine/block-rules.js';
import { PendingCredits } from './engine/pending-credits.js';
import { storageEventFor, publishFeasibility } from './engine/storage-blocks.js';
import {
  chargeableBytes, storageChargePeriodMs, storedBytesOf,
  STORAGE_CHARGE_MILLI_PER_GB_PERIOD,
} from '../engine/content/storage-charge.js';
import { FREE_TIER_BYTES } from '../engine/content/storage-price.js';
import type { PublishCommitment } from '../engine/content/publish-commitment.js';
import { EpochWeights, snapshotWeights } from './engine/epoch-weights.js';
import { classifyBlockStatus, countBlockStatuses } from './engine/status.js';
import {
  anchorBefore, balanceAfter, checkpointFromHex, checkpointPolicyFrom, checkpointToHex, cosignaturesError, refereeQuorumError,
  type CheckpointPolicy, type CheckpointStatement, type Cosignature, type OwnChainView,
} from '../engine/core/checkpoint.js';
import { coveredUntil, lockLeft, storageLockOf, whenFree, type LockWish } from '../engine/core/storage-lock.js';
import { raiseFee } from '../engine/content/escrow.js';
import { dayOf } from '../engine/content/checker-draw.js';
import { paysFor } from '../engine/content/escrow.js';
import { anchorStateHash, anchorStateOf, encodeAnchorState } from '../engine/core/anchor-state.js';
import { buildCheckpointStart, earlierBlockError, verifyCheckpointStart, type CheckpointStart, type EarlierBlock } from './engine/checkpoint-start.js';
import { heldTokens, mintsItsToken, tokensRoot } from '../engine/core/nft.js';
import { subCutToHex, type SubCutRecord } from '../engine/core/sub-cut.js';
import { outcomeAnswerValid, outcomeToHex, type OutcomeRecord } from '../engine/core/send-outcome.js';
import { MAX_ATTESTATION_TTL_MS } from '../engine/core/attestation.js';
import {
  anchorsAround, isPermanentCheckpoint, sourceDatedOut, SOURCE_DATE_SLACK_MS, type PermanentCheckpoint,
} from '../engine/core/stale-source.js';

export {
  CHALLENGE_WINDOW_MS, REQUIRED_ATTESTERS,
  type SignerKeys, type LedgerAccount, type OpenIdentity,
} from './engine/types.js';

/**
 * S42's clock margin: a receive counts as seen "young" only this far before
 * its source's recall horizon. ASSUMED = the cosigner-window bound: a node
 * whose clock is further off cannot open an account or checkpoint either.
 */
export const CLAIM_EVIDENCE_MARGIN_MS = MAX_ATTESTATION_TTL_MS;

/**
 * EngineLedger — the app-facing ledger on the engine: identity-attested,
 * nullifier-deduped accounts, payments, native NFTs, the storage economy, fraud
 * proofs and committee finality, over shard-tagged account-chain blocks.
 * Balances are bigint internally, exposed as `number` milli-UNIT.
 * Pure rules live in ./engine/ (block-rules, nft-state, storage-blocks, …).
 */
export class EngineLedger extends EventEmitter {
  private readonly held = new Map<string, Held>();
  private readonly accountsByPub = new Map<string, LedgerAccount>();
  private readonly usernameToPub = new Map<string, string>();
  private readonly identity = new InMemoryIdentityRegistry();
  /** sendBlockHash → unclaimed send. */
  readonly unclaimedSends = new Map<string, { fromPub: string; toPub: string; amount: number }>();
  /**
   * sourceHash → claimant chain → that chain's FIRST receive of it (the only
   * one that can credit — S33 as a credit rule). Replay order is not causal: a
   * receive applied before its send would otherwise let the send re-offer
   * itself and be claimed twice. Per CHAIN, never one global flag: a
   * stranger's receive naming someone else's send costs a signature, and must
   * neither refuse the true recipient's receive (truncating their chain) nor
   * count as the send's claim (SCREENING §28). Removed with the chain (purge).
   */
  private readonly claims = new Map<string, Map<string, string>>();
  /** accountId → its held chain's permanent checkpoints, ascending (stale-source.ts). Leaves with the chain (purge, reset). */
  readonly #permanent = new Map<string, PermanentCheckpoint[]>();
  /**
   * D27: accountId → what its latest held checkpoint made final: every receive
   * through `through` except those it lists. A later checkpoint may only list
   * fewer (checkpoint.ts), so finality never retreats. Leaves with the chain
   * (purge, reset); one entry per held chain.
   */
  readonly #baked = new Map<string, { through: number; pending: ReadonlySet<number> }>();
  /** D16: receive credit not yet shown to be real, and held sends that spend it. */
  private readonly credits = new PendingCredits({
    getBlock: (hash) => this.allBlocks.get(hash),
    isHeld: (b) => blockAt(this.held.get(b.accountId), b.index)?.hash === b.hash,
    isFrozen: (pub) => this.equivocated.has(pub),
    isVoided: (hash) => this.isSendVoided(hash),
    subParentOf: (pub) => this.subParentOf(pub),
    cutOff: (pub) => this.cutOffOf(pub),
    firstClaim: (sendHash, recipient) => this.claims.get(sendHash)?.get(recipient),
    datedOut: (recipient, index, send) => this.receiveDatedOut(recipient, index, send) !== undefined,
    needsClaimEvidence: (receiveHash, send) => this.claimEvidenceRequired && this.seenLate(receiveHash, send),
    claimShown: (hash) => this.#claimShown.has(hash),
    isBaked: (pub, index) => this.isBaked(pub, index),
  }, (send) => this.offerSend(send));
  /**
   * S42 (ARCHITECTURE §13): a receive that reached this node when its source
   * was already past the recall horizon releases only on k referees' signed
   * `claim` answers — a recall may exist that has not reached us. On by
   * default; only a referee turns it off, since its own commitment table
   * already voids what it recalled or pooled (relay/checkpoints.ts).
   */
  claimEvidenceRequired = true;
  /**
   * receive hash → this node's clock at first sight, kept only until its source
   * is known and the receive is judged young or late. Leaves on that
   * judgement, purge and reset; bounded by receives whose source is unknown.
   */
  readonly #firstSeen = new Map<string, number>();
  /** Receives judged late (first seen past their source's recall horizon). Leaves on purge and reset. */
  readonly #late = new Set<string>();
  /** Sends k referees answered `claim` for. Leaves on purge of the claiming chain and reset. */
  readonly #claimShown = new Set<string>();
  /** Sub-account revocations on held MAIN chains: sub → each revoker's cut (stratum 1; only the sub's own parent's counts). */
  private readonly subRevokes = new Map<string, Array<{ main: string; cutIndex: number; cutHash: string; hash: string }>>();
  /** main → its sub-accounts whose genesis is held here. Entries leave with their chain (purge, reset). */
  private readonly subsByParent = new Map<string, Set<string>>();
  /**
   * D21 stratum 1: sends recalled or pooled by a block of a HELD chain (a
   * `recall`, or a checkpoint's `pooled` list) — static facts of validly
   * cosigned records, so the set is a function of the held blocks alone.
   * Stratum 2 is D16's fixpoint with these sources never shown. Entries leave
   * with their chain (purge, reset).
   */
  private readonly resolvedSends = new Map<string, { kind: 'recall' | 'pool'; accountId: string }>();
  /** Outcomes a referee committed to before its records are archived (relay/send-outcomes.ts); none on a client. */
  #voidOverlay: (sendHash: string) => boolean = () => false;
  /**
   * Sends proven by a G2 packet: what a D16 recompute re-notes (the credit
   * tracker drops a proof once a receive consumes it). Bounded by this node's
   * own claims; entries leave with purge and reset.
   */
  private readonly provenSends = new Map<string, Block>();
  /** Transfer → when its proof was registered here. An entry goes once its challenge window is over, at the next registration or question. */
  readonly #provenAt = new Map<string, number>();
  /** Native NFTs: per-token custody, mint records, transfers (engine/nft-state.ts). */
  private readonly nfts = new NftState({
    getBlock: (hash) => this.allBlocks.get(hash),
    isHeld: (b) => blockAt(this.held.get(b.accountId), b.index)?.hash === b.hash,
    isFrozen: (pub) => this.equivocated.has(pub),
    isBaked: (pub, index) => this.isBaked(pub, index),
    subParentOf: (pub) => this.subParentOf(pub),
    cutOff: (pub) => this.cutOffOf(pub),
  }, (tokenId, owner) => this.emit('nft:transferred', { tokenId, owner }), (tokenId) => this.emit('nft:burned', { tokenId }));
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
  /** Per-epoch weight snapshots; epoch 0 uses live weights; pruned past EPOCH_WEIGHT_RETAIN. */
  private readonly epochWeights = new EpochWeights(EPOCH_WEIGHT_RETAIN);
  /** Committee finality (V5): fast `final` status above optimistic `confirmed`. */
  private committee = this.makeCommittee();
  /**
   * Storage economy: registrations, lease liveness (observed service);
   * the ledger adds signing and balance conservation. Public so the network
   * layer can feed observations.
   */
  readonly providerLedger = new ProviderLedger();

  private readonly ruleCtx: RuleContext = {
    nftAcquired: (pub, tokenId) => this.nfts.lastAcquired(pub, tokenId),
    validateStorage: (block) => this.providerLedger.validate(block),
    checkpointAnchor: (pub, beforeIndex) => anchorBefore(this.held.get(pub)?.chain ?? [], beforeIndex),
    checkpointPolicy: () => this.checkpointPolicy,
    ownChain: (pub) => this.ownChainView(pub),
  };

  /** The account's own held chain, as D21's chain-local rules read it. */
  private ownChainView(pub: string): OwnChainView {
    const h = this.held.get(pub), chain = h?.chain;
    return {
      ownBlock: (hash) => {
        const b = this.allBlocks.get(hash);
        return b && b.accountId === pub && blockAt(h, b.index)?.hash === hash ? b : undefined;
      },
      ownAt: (index) => blockAt(h, index),
      chain: chain ?? [],
      genesis: chain?.[0]?.hash ?? '',
      kept: this.keptAnchor(pub),
      resolvedOnChain: (hash) => this.resolvedSends.get(hash)?.accountId === pub,
      isSubAccount: chain?.[0]?.type === 'sub-open',
      genesisType: chain?.[0]?.type,
      subRevoked: (child) => this.subRevokes.get(child)?.some(r => r.main === pub) ?? false,
      stateHash: (through, pending) => this.stateHashOf(h, through, pending),
    };
  }

  /** The held chain's latest permanent checkpoint — or its open — and how many it has (D27's kept links). */
  private keptAnchor(pub: string): { hash: string; seq: number } {
    const kept = this.#permanent.get(pub) ?? [];
    return { hash: kept[kept.length - 1]?.hash ?? this.held.get(pub)?.chain[0]?.hash ?? '', seq: kept.length };
  }

  /** What a checkpoint over `through` commits beside its balance (anchor-state.ts). */
  private stateHashOf(h: Held | undefined, through: number, pending: readonly number[]): Hex {
    return anchorStateHash(encodeAnchorState(anchorStateOf(h?.chain ?? [], through, pending, this.checkpointPolicy, h?.start)));
  }

  /** D27: did a cosigned checkpoint of `pub`'s held chain make its receive at `index` final? */
  isBaked(pub: string, index: number): boolean {
    const b = this.#baked.get(pub);
    return !!b && index <= b.through && !b.pending.has(index);
  }

  // ── Sub-accounts (engine/core/sub-accounts.ts) ──────────────────────────────

  /** The main key a held sub-account genesis delegates from; undefined for a main account or an unheld chain. */
  subParentOf(pub: string): string | undefined {
    const g = this.held.get(pub)?.chain[0];
    return g?.type === 'sub-open' ? g.parent : undefined;
  }

  /** The human behind a key: its main for a sub-account, itself otherwise. Every human count collapses through this. */
  rootOf(pub: string): string {
    // A sub of a sub is never created by an honest main (depth one), but a key can sign any delegation:
    // follow up to the first non-sub, so it still collapses to ONE human (bounded, cycle-safe).
    let id = pub;
    for (let i = 0; i < 4; i++) {
      const p = this.subParentOf(id);
      if (!p || p === pub) break;
      id = p;
    }
    return id;
  }

  isSubAccount(pub: string): boolean { return this.subParentOf(pub) !== undefined; }

  /**
   * Where the sub's own parent cut it off, if it did (a revoker that is not the
   * parent cuts nothing) — or where this referee signed a cut not published yet.
   */
  cutOffOf(pub: string): { index: number; hash: string } | undefined {
    const parent = this.subParentOf(pub);
    const r = parent ? this.subRevokes.get(pub)?.find(x => x.main === parent) : undefined;
    return r ? { index: r.cutIndex, hash: r.cutHash } : parent ? this.#cutOverlay(pub) : undefined;
  }
  /** Has `main` revoked `sub` on a main chain held here? Needs neither the sub's chain nor a time (storage holders, §8.2). */
  revokedBy(sub: string, main: string): boolean {
    return this.subRevokes.get(sub)?.some(r => r.main === main) ?? false;
  }
  /** Cuts a referee signed before their `sub-revoke` is archived (relay/sub-cuts.ts); none on a client. */
  #cutOverlay: (sub: string) => { index: number; hash: string } | undefined = () => undefined;
  setCutOverlay(fn: (sub: string) => { index: number; hash: string } | undefined): void { this.#cutOverlay = fn; }

  /** A main's sub-accounts held here: name, balance, and whether (and where) it was revoked. */
  subAccountsOf(main: string): Array<{ pub: string; label: string; balance: number; cutIndex?: number }> {
    return [...(this.subsByParent.get(main) ?? [])].map(pub => {
      const chain = this.held.get(pub)!.chain;
      const cut = this.cutOffOf(pub);
      return { pub, label: chain[0]!.label ?? '', balance: Number(chain[chain.length - 1]!.balance), ...(cut ? { cutIndex: cut.index } : {}) };
    });
  }

  /**
   * Open a sub-account of `mainPub` under `childKeys` (this device's new key):
   * the main key signs the delegation, the child key its genesis. No mint.
   */
  createSubAccount(mainPub: string, mainKeys: SignerKeys, childKeys: SignerKeys, label: string, now = Date.now()): { block?: Block; error?: string } {
    // The join below with both ends on this device: one path, whether the device key is here or on a server.
    let request: JoinRequest;
    try { request = newJoinRequest(this.network, childKeys.pub, label); } catch (e) { return { error: (e as Error).message }; }
    const a = this.answerJoinRequest(mainPub, mainKeys, encodeJoinRequest(request));
    return a.answer ? this.openFromJoinAnswer(childKeys, request, a.answer, now) : { error: a.error };
  }

  /** The owner's side of a join (join-request.ts): `mainPub`'s delegation of the device a pasted request names. */
  answerJoinRequest(mainPub: string, mainKeys: SignerKeys, requestText: string): { answer?: string; request?: JoinRequest; error?: string } {
    const main = this.held.get(mainPub)?.chain[0];
    if (!main) return { error: 'Account not opened' };
    if (main.type !== 'open') return { error: 'only a main account creates sub-accounts (depth one)' };
    return answerJoinRequest(requestText, {
      network: this.network, parent: { pub: mainPub, priv: mainKeys.priv }, devices: this.subAccountsOf(mainPub),
    });
  }

  /** The device's side: its own `sub-open` from the owner's answer to `request`, added here. */
  openFromJoinAnswer(childKeys: SignerKeys, request: JoinRequest, answerText: string, now = Date.now()): { block?: Block; error?: string } {
    if (childKeys.pub !== request.child) return { error: 'the request is for another device key' };
    const d = acceptJoinAnswer(answerText, request);
    if (!d.delegation) return { error: d.error };
    let block: Block;
    try {
      block = createSubOpenFromDelegation({
        network: this.network, child: childKeys as KeyPair, parent: d.parent!, label: request.label, delegation: d.delegation,
        timestamp: now, numShards: this.numShards,
      }, new AccountAccumulator(this.checkpointPolicy.periodMs));
    } catch (e) { return { error: (e as Error).message }; }
    const r = this.addBlock(block);
    return r.success ? { block } : { error: r.error };
  }

  /**
   * Revoke our sub-account: cut its chain where `cut`'s k referees signed
   * (D25; later writes — a thief's — back nothing) and sweep its balance there
   * to the main. The sweep credit is shown once the sub's chain through the cut
   * is (pending-credits.ts). Written by the MAIN key on the main's chain, dated
   * inside every cosigner's window.
   */
  createSubRevoke(mainPub: string, keys: SignerKeys, record: SubCutRecord, now = Date.now()): { block?: Block; error?: string } {
    const head = this.getAccountHead(mainPub);
    if (!head) return { error: 'Account not opened' };
    if (this.equivocated.has(mainPub)) return { error: 'Account frozen' };
    const child = record.statement.sub;
    if (this.subParentOf(child) !== mainPub) return { error: 'not a sub-account of this account (or its chain is not held here)' };
    const cut = blockAt(this.held.get(child), record.statement.cutIndex);
    if (!cut || cut.hash !== record.statement.cutHash) return { error: 'the cut block is not the one held here' };
    if (record.cosigs.length === 0) return { error: 'no cosignatures' };
    const from = Math.max(head.timestamp, ...record.cosigs.map(c => c.issuedAt));
    const to = Math.min(...record.cosigs.map(c => c.expiresAt));
    if (from > to) return { error: 'cosignature windows share no instant after our head' };
    let outcome: string;
    try { outcome = subCutToHex(record); } catch (e) { return { error: (e as Error).message }; }
    const h = this.held.get(mainPub)!;
    const { fields, base } = this.linkedFields(head, Math.min(Math.max(now, from), to));
    const content: BlockContent = {
      ...fields, type: 'sub-revoke', balance: base + cut.balance,
      recipient: child, sourceHash: cut.hash, cutIndex: cut.index, amount: cut.balance, outcome,
    };
    const err = checkLinkedBlock(content as Block, head, this.ruleCtx);
    if (err) return { error: err };
    const block = this.signOwn(content, keys.priv, h.acc);
    this.commitLocal(h, block, () => this.applySubRevoke(block));
    return { block };
  }

  private applySubRevoke(block: Block): void {
    const child = block.recipient!;
    const list = this.subRevokes.get(child) ?? [];
    if (!list.some(r => r.main === block.accountId)) {
      list.push({ main: block.accountId, cutIndex: block.cutIndex!, cutHash: block.sourceHash!, hash: block.hash });
      this.subRevokes.set(child, list);
    }
    if (block.amount! > 0n) this.credits.noteReceive(block);
    // Anything past the cut may already have been offered or released: re-derive (rare).
    // So may what a referee's own lower cut held back until this one was published.
    const head = this.getAccountHead(child);
    if (head && this.subParentOf(child) === block.accountId && (head.index > block.cutIndex! || this.#cutOverlay(child))) {
      this.recomputeCredits();
      this.recomputeNfts();
    }
  }

  constructor(
    readonly network: 'mainnet' | 'testnet' = 'testnet',
    private readonly numShards: number = DEFAULT_NUM_SHARDS,
    /**
     * Who may vouch for an open (D0): the network's baked set at k =
     * REQUIRED_ATTESTERS — 2 in every build; a dev server may lower k and add the
     * local relay's key (vite.config.ts, both `serve`-guarded). Tests inject one.
     */
    readonly identityPolicy: QuorumPolicy = makeIdentityPolicy(
      // A LOCAL_ONLY dev stack trusts its one relay ONLY: the baked boxes are unreachable there, and
      // counted they would make n = 3 at k = 1, which referees nothing (D21: 2k > n).
      network, DEV_ATTESTERS.length ? [...DEV_ATTESTERS] : [...(BAKED_ATTESTERS[network] ?? [])], REQUIRED_ATTESTERS),
  ) {
    super();
  }

  #checkpointPolicy?: CheckpointPolicy;
  /** Who may cosign a checkpoint here: the identity policy's attesters at its k (static, so every node agrees). */
  get checkpointPolicy(): CheckpointPolicy {
    return this.#checkpointPolicy ??= checkpointPolicyFrom(this.identityPolicy, DEV_RECALL_AFTER_MS !== undefined ? { recallAfterMs: DEV_RECALL_AFTER_MS } : {});
  }

  /**
   * S42: did `receiveHash` first reach this node at or past its source's
   * recall horizon? Judged once, from the persisted first sight, so replay
   * order and reloads cannot change it. The margin is the clock agreement a
   * cosigner window already assumes (≤ 15 min), capped at half the horizon so
   * a dev horizon of minutes still leaves a young window.
   */
  private seenLate(receiveHash: string, send: Block): boolean {
    const seen = this.#firstSeen.get(receiveHash);
    if (seen === undefined) return this.#late.has(receiveHash);
    const horizon = this.checkpointPolicy.recallAfterMs;
    const late = seen >= send.timestamp + horizon - Math.min(CLAIM_EVIDENCE_MARGIN_MS, horizon / 2);
    this.#firstSeen.delete(receiveHash);
    if (late) this.#late.add(receiveHash);
    return late;
  }

  /**
   * S42: note k distinct referees' signed `claim` answers for `sendHash`
   * (`GET /outcome`). With 2k > n no recall or pool of it can then reach k, so
   * a receive of it may release. Verified here; returns whether it counted.
   */
  noteClaimEvidence(sendHash: string, answers: readonly unknown[]): boolean {
    const policy = this.checkpointPolicy;
    if (refereeQuorumError(policy)) return false;
    const signers = new Set<string>();
    for (const a of answers) {
      if (outcomeAnswerValid(a, this.network, sendHash, policy.cosigners) && a.kind === 'claim') signers.add(a.signer);
    }
    if (signers.size < policy.k) return false;
    this.restoreClaimShown(sendHash);
    return true;
  }

  /** Re-seat claim evidence this node verified in an earlier session (its own store; like a restored proven send). */
  restoreClaimShown(sendHash: string): void {
    if (this.#claimShown.has(sendHash)) return;
    this.#claimShown.add(sendHash);
    this.credits.recheck(sendHash);
  }

  /**
   * Receives held back for want of claim evidence (S42), at most `limit`: what
   * the node asks the referees about — one bounded query per such send, never
   * a chain pull.
   */
  receivesAwaitingClaimEvidence(limit = 16, skip?: (sendHash: string) => boolean): Array<{ receive: Block; sendHash: string }> {
    const out: Array<{ receive: Block; sendHash: string }> = [];
    if (!this.claimEvidenceRequired) return out;
    for (const p of this.credits.pendingReceives()) {
      if (out.length >= limit) break;
      if (skip?.(p.sourceHash)) continue;
      const src = this.allBlocks.get(p.sourceHash);
      const receive = this.allBlocks.get(p.hash);
      if (!src || !receive || src.type !== 'send' || src.recipient !== p.accountId) continue;
      // A repeat or a dated-out source never releases: no referee's answer would change it.
      if (this.claims.get(src.hash)?.get(p.accountId) !== p.hash || this.receiveDatedOut(p.accountId, receive.index, src)) continue;
      if (this.#claimShown.has(src.hash) || this.isSendVoided(src.hash)) continue;
      if (this.seenLate(p.hash, src)) out.push({ receive, sendHash: src.hash });
    }
    return out;
  }

  /** Override D21's clocks (tests; the relay's dev stack). Call before any block is applied. */
  setCheckpointPolicy(p: CheckpointPolicy): void { this.#checkpointPolicy = p; }

  /** A referee's own commitments, consulted as recalled/pooled before their records exist (relay only). */
  setVoidOverlay(fn: (sendHash: string) => boolean): void { this.#voidOverlay = fn; }

  /** D21: recalled or pooled — its receive's credit is never released. */
  isSendVoided(sendHash: string): boolean {
    return this.resolvedSends.has(sendHash) || this.#voidOverlay(sendHash);
  }

  /** How a send was resolved on its sender's chain, if it was (recall, pool). */
  sendResolution(sendHash: string): 'recall' | 'pool' | undefined {
    return this.resolvedSends.get(sendHash)?.kind;
  }

  /** Has its RECIPIENT's receive of this send been seen here? (claimed — its credit may still be pending) */
  isSendClaimed(sendHash: string): boolean {
    return this.recipientClaim(sendHash) !== undefined;
  }

  /** Claimed, and its recipient's own cosigned checkpoint made the credit final (D27): nothing about it can change any more. */
  isClaimFinal(sendHash: string): boolean {
    const r = this.allBlocks.get(this.recipientClaim(sendHash) ?? '');
    return !!r && this.isBaked(r.accountId, r.index);
  }

  /** The recipient's first receive of this send, if this node holds both. */
  private recipientClaim(sendHash: string): string | undefined {
    const to = this.allBlocks.get(sendHash)?.recipient;
    return to ? this.claims.get(sendHash)?.get(to) : undefined;
  }

  /**
   * Why `send` can never credit a receive at `index` of `recipient`'s held
   * chain, if it cannot: dated a whole retention before that chain's previous
   * permanent checkpoint, or after its next one (engine/core/stale-source.ts).
   */
  receiveDatedOut(recipient: string, index: number, send: Block): 'stale' | 'acausal' | undefined {
    return sourceDatedOut(send.timestamp, anchorsAround(this.#permanent.get(recipient) ?? [], index), this.checkpointPolicy);
  }

  /**
   * A checkpoint joined a held chain: file it if it is permanent. True when it
   * dates a receive ALREADY released as written before its source — the dating
   * rule's one non-monotone arrival (the receive and its send were here before
   * the checkpoint that convicts them), settled by a full recompute.
   */
  private notePermanent(block: Block): boolean {
    const chain = this.held.get(block.accountId)?.chain;
    if (!chain) return false;
    let list = this.#permanent.get(block.accountId);
    const last = list?.[list.length - 1];
    if (!isPermanentCheckpoint(block.timestamp, chain[0]!.timestamp, last, this.checkpointPolicy.periodMs)) return false;
    if (!list) this.#permanent.set(block.accountId, list = []);
    list.push({ index: block.index, timestamp: block.timestamp, hash: block.hash });
    for (let i = (last?.index ?? 0) + 1; i < block.index; i++) {
      const r = blockAt(this.held.get(block.accountId), i)!;   // everything after a permanent checkpoint is held
      if (r.type !== 'receive' || !r.sourceHash || this.credits.isPending(r.hash) || this.isBaked(block.accountId, i)) continue;
      const s = this.allBlocks.get(r.sourceHash);
      if (s && block.timestamp < s.timestamp - SOURCE_DATE_SLACK_MS) return true;
    }
    return false;
  }

  /**
   * Record D21 resolutions a held block makes, then re-derive D16 if a receive
   * of one was already released here — the one non-monotone step, done as a
   * full recompute so the result is the least fixpoint of the held set
   * whatever order it arrived in (credit goes released → pending).
   */
  private noteResolutions(block: Block): void {
    if (block.type === 'checkpoint') this.noteBaked(block);
    const hashes: Array<[string, 'recall' | 'pool']> = [];
    if (block.type === 'recall' && block.sourceHash) hashes.push([block.sourceHash, 'recall']);
    if (block.type === 'checkpoint') {
      try { for (const h of checkpointFromHex(block.checkpoint).statement.pooled) hashes.push([h, 'pool']); } catch { /* validated already */ }
    }
    const convicts = block.type === 'checkpoint' && this.notePermanent(block);
    if (this.resolveSends(block.accountId, hashes) || convicts) this.recomputeCredits();
  }

  /** File sends of `accountId` as recalled or pooled; true when a receive of one was already released here. */
  private resolveSends(accountId: string, sends: Iterable<readonly [string, 'recall' | 'pool']>): boolean {
    let released = false;
    for (const [h, kind] of sends) {
      if (this.resolvedSends.has(h)) continue;
      this.resolvedSends.set(h, { kind, accountId });
      this.unclaimedSends.delete(h);
      const claim = this.recipientClaim(h);
      if (claim && !this.credits.isPending(claim)) released = true;
    }
    return released;
  }

  /** D27: what a held checkpoint covers and does not list is final from here on, before any of its other effects is judged. */
  private noteBaked(block: Block): void {
    const s = checkpointFromHex(block.checkpoint).statement;   // the block rule decoded it already
    this.#baked.set(block.accountId, { through: s.throughIndex, pending: new Set(s.pendingReceives) });
    this.credits.recheckAccount(block.accountId);
    this.nfts.recheckAccount(block.accountId);
  }

  /**
   * D16 from scratch over every held chain and proven send: what a node that
   * had known every resolution from the start would hold. O(held), and only
   * when a resolution arrives after a release (rare).
   */
  recomputeCredits(): void {
    this.unclaimedSends.clear();
    const held = [...this.held.values()].flatMap(h => h.chain);
    this.credits.rebuild(held, this.provenSends.values());
    for (const s of this.provenSends.values()) this.offerSend(s);
  }

  /** NFT custody from scratch: a device's cut undoes what it did past it. O(held), and only then. */
  private recomputeNfts(): void {
    this.nfts.rebuild([...this.held.values()].flatMap(h => h.chain));
  }

  // ── Accounts / lookup ───────────────────────────────────────────────────────

  /** `named`: the relays were asked for the name itself and said this key. Otherwise a name another key has here stays with it: anybody can sign a record with any name. */
  registerAccount(account: LedgerAccount, named = false): void {
    const { pub, username } = account, known = this.accountsByPub.get(pub), holder = username ? this.usernameToPub.get(username) : undefined;
    if (!known) this.accountsByPub.set(pub, account);
    if (username && (named || !known) && (named || !holder)) {
      if (holder && holder !== pub) this.accountsByPub.get(holder)!.username = '';
      if (known && known.username !== username) { this.dropName(known); known.username = username; }
      this.usernameToPub.set(username, pub);
    }
    if (!known) this.emit('account:created', account);
  }

  private dropName(acc: LedgerAccount): void { if (this.usernameToPub.get(acc.username) === acc.pub) this.usernameToPub.delete(acc.username); }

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
      this.dropName(acc);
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

  /**
   * The balance this node can vouch for, spendable now: the chain's balance
   * minus credit still pending (D16) — a receive whose source is neither held
   * and backed nor proven counts for nothing yet. What is locked for storage has
   * left it already (checkpoint.ts). Floored at 0 (a chain that spent pending credit is overdrawn by it).
   */
  getAccountBalance(pub: string): number {
    if (this.equivocated.has(pub)) return 0;  // frozen: balance void
    const v = this.verifiedBalance(pub);
    return v > 0n ? Number(v) : 0;
  }

  /**
   * The account's storage, as its own chain states it: what it committed, what
   * that costs, what is in escrow for it and until when that lasts
   * (storage-lock.ts). `coveredUntil` null = within the free tier,
   * never charged; a time in the past = lapsed (custody follows coverage:
   * only the free prefix is kept at full redundancy).
   */
  /** What is free for an account, as the relays say (content/gives.ts); `soon`: what will be, in time to pay for the rest. Set by the app; the chain itself knows only the first 10 GB. */
  freeBytesOf: (pub: string, soon?: boolean) => number = () => FREE_TIER_BYTES;

  storageStatus(pub: string, now = Date.now()): {
    storedBytes: number; freeBytes: number; chargeableBytes: number;
    milliPerGBPeriod: number; periodMs: number; reservedBytes: number; lockedMilli: bigint;
    coveredUntil: number | null; lapsed: boolean;
    /** What is still kept in full once lapsed: what is free, and what the lock pays for. */
    stillKeptBytes: number;
  } | null {
    const s = storageLockOf(this.getAccountChain(pub)), free = this.freeBytesOf(pub);
    if (!s) return null;
    const stored = s.stored, until = this.equivocated.has(pub) && stored > free ? 0 : coveredUntil(whenFree(s, free));
    return {
      storedBytes: stored, freeBytes: free, chargeableBytes: chargeableBytes(stored, free),
      milliPerGBPeriod: STORAGE_CHARGE_MILLI_PER_GB_PERIOD, periodMs: storageChargePeriodMs(),
      stillKeptBytes: free + (this.equivocated.has(pub) ? 0 : Math.max(0, paysFor(s.lock, dayOf(now)) - FREE_TIER_BYTES)),
      reservedBytes: s.lock.bytes > FREE_TIER_BYTES ? s.lock.bytes - FREE_TIER_BYTES + free : s.lock.bytes, lockedMilli: lockLeft(s.lock, dayOf(now)), coveredUntil: until, lapsed: until !== null && now >= until,
    };
  }

  /** The linked-block fields every author writes: T1 time and the storage state carried from the head. `base`: what the block's own arithmetic starts from. */
  private linkedFields(head: Block, now = Date.now()): {
    fields: Pick<BlockContent, 'accountId' | 'index' | 'previousHash' | 'shard' | 'timestamp' | 'storedBytes'>;
    base: bigint;
  } {
    const timestamp = authorTimestamp(head.timestamp, now);
    const stored = storedBytesOf(head);
    return {
      fields: {
        accountId: head.accountId, index: head.index + 1, previousHash: head.hash, shard: head.shard, timestamp,
        ...(stored > 0 ? { storedBytes: stored } : {}),
      },
      base: head.balance,
    };
  }

  /** Credit on `pub`'s chain whose source is not yet shown (D16); not spendable. */
  getPendingCredit(pub: string): number {
    return Number(this.credits.pendingOf(pub));
  }

  private verifiedBalance(pub: string): bigint {
    const head = this.getAccountHead(pub);
    return head ? head.balance - this.credits.pendingOf(pub) : 0n;
  }

  /** Every account whose chain is held here; `accounts` has only those with a profile. */
  heldAccounts(): IterableIterator<string> { return this.held.keys(); }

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
    // The rule every peer applies (checkOpenBlock), checked BEFORE minting: an
    // open peers refuse would strand this account.
    const authored = authorOpenIdentity(identity.attestations, pub, commitment, this.identityPolicy, Date.now());
    const content = {
      accountId: pub, index: 0, type: 'open' as const, previousHash: GENESIS_PREV, shard: 0,
      timestamp: authored?.timestamp ?? Date.now(), balance: MINT,
      identityCommitment: commitment, attestations: authored?.attestations ?? [],
    };
    const err = checkOpenBlock(content, this.identityPolicy);
    if (err) throw new Error(`Identity quorum failed: ${err}`);

    const reg = this.identity.register(identity.nullifier, commitment, pub);
    if (!reg.ok) throw new Error(reg.reason ?? 'Identity already used');

    const acc = new AccountAccumulator(this.checkpointPolicy.periodMs);
    const block = createOpenBlock(
      {
        accountId: pub,
        identityCommitment: commitment,
        attestations: content.attestations,
        timestamp: content.timestamp,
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

  /** createBlock with the account's own key: under another one the block would be in this chain and refused by every other node, and all after it (S78). */
  private signOwn(content: BlockContent, priv: string, acc: AccountAccumulator): Block {
    if (publicKeyFromPrivate(priv) !== content.accountId) throw new Error('This key does not belong to this account');
    return createBlock(content, priv, acc);
  }

  /** Append an owner-signed block to a held chain: index it, apply its effect, emit. */
  private commitLocal(h: Held, block: Block, apply?: () => void): void {
    h.chain.push(block);
    this.allBlocks.set(block.hash, block);
    if (block.type === 'receive') this.#firstSeen.set(block.hash, Date.now());
    apply?.();
    this.emit('block:added', block);
    this.emit('block:confirmed', block);
  }

  async createSend(senderPub: string, recipientIdentifier: string, amount: number | bigint, keys: SignerKeys): Promise<{ block?: Block; error?: string }> {
    const recipientPub = this.resolveToPublicKey(recipientIdentifier);
    if (!recipientPub) return { error: 'Recipient not found' };
    const head = this.getAccountHead(senderPub);
    if (!head) return { error: 'Account not opened' };
    const amt = milliUnits(amount);
    if (amt === undefined) return { error: 'Amount must be a whole, positive number of milli-UNIT' };
    const { fields, base } = this.linkedFields(head);
    // Bonded stake is locked and pending credit unproven (D16): neither is spendable.
    const available = this.verifiedBalance(senderPub) - this.validatorRegistry.bondedOf(senderPub);
    if (available < amt) return { error: 'Insufficient balance' };

    const h = this.held.get(senderPub)!;
    const block = this.signOwn(
      {
        ...fields,
        type: 'send',
        balance: base - amt,
        recipient: recipientPub,
        amount: amt,
        recipientName: this.accountsByPub.get(recipientPub)?.username,
      },
      keys.priv,
      h.acc,
    );
    this.commitLocal(h, block, () => this.credits.noteSend(block));
    return { block };
  }

  // ── Checkpoints (chain retention step 2, ARCHITECTURE §4.6) ─────────────────

  /**
   * What this node would cosign about `pub`'s chain through `throughIndex`
   * (default: the head): the written balance and the D16 credit still pending
   * through that index — which receives, by index (D27): every other one it
   * covers is final once cosigned — linked to the chain's previous checkpoint.
   * `at` (a cosigner's clock) also lists a receive whose source is dated so far
   * past it that this checkpoint would convict it (stale-source.ts, acausal).
   * Null when this node cannot vouch: chain not held that far, or frozen.
   */
  checkpointStatement(
    pub: string, throughIndex?: number, d21?: Pick<CheckpointStatement, 'ubiThrough' | 'ubi' | 'pooled'>, at?: number,
    storage: { wish?: LockWish; paid?: Pick<CheckpointStatement, 'paid' | 'paidThrough'> } = {},
  ): CheckpointStatement | null {
    const h = this.held.get(pub), chain = h?.chain;
    if (!chain?.length || this.equivocated.has(pub)) return null;
    const i = throughIndex ?? chain[chain.length - 1]!.index;
    const through = blockAt(h, i);
    if (!through || !Number.isSafeInteger(i) || i < (h!.start?.index ?? 0)) return null;
    const anchor = anchorBefore(chain, i + 1);
    if (!anchor) return null;
    const listed = new Set([...this.credits.pendingIndices(pub, i), ...this.nfts.pendingIndices(pub, i)]);
    if (at !== undefined) for (let j = anchor.through + 1; j <= i; j++) {
      const r = blockAt(h, j);   // absent below a start: its checkpoint covers j already
      const s = r?.type === 'receive' || r?.type === 'nft-receive' ? this.allBlocks.get(r.sourceHash!) : undefined;
      if (s && s.timestamp > at + SOURCE_DATE_SLACK_MS) listed.add(j);
    }
    const pendingReceives = [...listed].sort((a, b) => a - b);
    const tokens = heldTokens(chain, i, pendingReceives);
    const root = tokensRoot(tokens);
    // Unasked, the lock stays as its days left it.
    const left = lockLeft(anchor.lock, dayOf(Math.max(at ?? Date.now(), through.timestamp))), stored = storedBytesOf(through);
    // The last permanent checkpoint at or below `i` (a statement is normally over the head, so simply the last).
    const kept = (this.#permanent.get(pub) ?? []).filter(k => k.index <= i);
    return {
      network: this.network, accountId: pub, genesis: chain[0]!.hash, seq: anchor.seq + 1, prev: anchor.hash,
      throughIndex: i, throughHash: through.hash, throughRoot: through.accumulatorRoot,
      balance: through.balance, pending: pendingReceives.reduce((sum, j) => { const r = blockAt(h, j)!; return sum + (r.type === 'nft-receive' ? 0n : r.amount ?? 0n); }, 0n),
      pendingReceives, tokens: tokens.length, ...(root ? { tokensRoot: root } : {}),
      keptSeq: kept.length, keptPrev: kept[kept.length - 1]?.hash ?? chain[0]!.hash,
      // D21: what the cosigner adds (relay/checkpoints.ts); a statement without it claims and pools nothing.
      ubiThrough: d21?.ubiThrough ?? anchor.ubiThrough, ubi: d21?.ubi ?? 0n, pooled: d21?.pooled ?? [],
      reserved: storage.wish?.reserved ?? Math.max(anchor.lock.bytes, stored > FREE_TIER_BYTES ? stored : 0), left, locked: storage.wish?.locked ?? left,
      paidThrough: storage.paid?.paidThrough ?? anchor.paidThrough, paid: storage.paid?.paid ?? 0n,
      pooledAmounts: (d21?.pooled ?? []).map(p => this.allBlocks.get(p)?.amount ?? 0n),   // the block rule checks each against the send
      stateHash: this.stateHashOf(h, i, pendingReceives),
    };
  }

  /**
   * D21: append a recall of our own unclaimed send `sendHash`, from the
   * referees' k-cosigned outcome. Dated inside every cosignature's window and
   * never before the recall horizon; the full rule runs BEFORE signing.
   */
  createRecall(pub: string, sendHash: string, keys: SignerKeys, outcome: OutcomeRecord, now = Date.now()): { block?: Block; error?: string } {
    const head = this.getAccountHead(pub);
    if (!head) return { error: 'Account not opened' };
    if (this.equivocated.has(pub)) return { error: 'Account frozen' };
    const send = this.ownChainView(pub).ownBlock(sendHash);
    if (!send || send.type !== 'send' || send.amount === undefined) return { error: 'not a send of this account' };
    if (outcome.cosigs.length === 0) return { error: 'no cosignatures' };
    const from = Math.max(head.timestamp, send.timestamp + this.checkpointPolicy.recallAfterMs, ...outcome.cosigs.map(c => c.issuedAt));
    const to = Math.min(...outcome.cosigs.map(c => c.expiresAt));
    if (from > to) return { error: 'recall cosignature windows share no instant after the recall horizon' };
    const ts = Math.min(Math.max(now, from), to);
    let hex: string;
    try { hex = outcomeToHex(outcome); } catch (e) { return { error: (e as Error).message }; }
    const h = this.held.get(pub)!;
    const { fields, base } = this.linkedFields(head, ts);
    const content: BlockContent = { ...fields, type: 'recall', balance: base + send.amount, sourceHash: sendHash, amount: send.amount, outcome: hex };
    const err = checkLinkedBlock(content as Block, head, this.ruleCtx);
    if (err) return { error: err };
    const block = this.signOwn(content, keys.priv, h.acc);
    this.commitLocal(h, block, () => this.noteResolutions(block));
    return { block };
  }

  /** Accounts whose chains this node holds (the cosigner's pot scan). */
  heldAccountIds(): string[] { return [...this.held.keys()]; }

  /** Own sends whose recipient's receive a relay showed (network/node.ts → lookForTaken). For display only: no rule reads it. At most one for each own send, for as long as the page is open. */
  readonly shownTaken = new Set<string>();
  /** Our own sends nobody has claimed, as far as this node knows (D21's recall list), oldest first. */
  ownUnclaimedSends(pub: string): Block[] {
    return (this.held.get(pub)?.chain ?? []).filter(b =>
      b.type === 'send' && b.amount !== undefined && !this.isSendClaimed(b.hash) && !this.resolvedSends.has(b.hash) && !this.shownTaken.has(b.hash));
  }

  /**
   * Append a checkpoint over our head from cosignatures gathered on `statement`.
   * Dated inside every cosigner's window (T6) and never before the head (T1);
   * the full rule every peer applies runs BEFORE signing, so a bad cosignature
   * set costs a refusal, never a stranded chain. Written only as a prelude to
   * this device's own block (a second automatic writer would fork the chain).
   */
  createCheckpoint(
    pub: string, keys: SignerKeys, statement: CheckpointStatement, cosigs: readonly Cosignature[], now = Date.now(),
  ): { block?: Block; error?: string } {
    const head = this.getAccountHead(pub);
    if (!head) return { error: 'Account not opened' };
    if (this.equivocated.has(pub)) return { error: 'Account frozen' };
    if (statement.throughHash !== head.hash) return { error: 'checkpoint is not over our head' };
    if (cosigs.length === 0) return { error: 'no cosignatures' };
    const from = Math.max(head.timestamp, ...cosigs.map(c => c.issuedAt));
    const to = Math.min(...cosigs.map(c => c.expiresAt));
    const ts = Math.min(Math.max(now, from), to);
    if (from > to) return { error: 'cosignature windows share no instant after our head' };
    let checkpoint: string;
    try { checkpoint = checkpointToHex({ statement, cosigs: [...cosigs] }); } catch (e) { return { error: (e as Error).message }; }
    const h = this.held.get(pub)!;
    const { fields } = this.linkedFields(head, ts);
    const content: BlockContent = { ...fields, type: 'checkpoint', balance: balanceAfter(statement), checkpoint };
    const err = checkLinkedBlock(content as Block, head, this.ruleCtx);
    if (err) return { error: err };
    const block = this.signOwn(content, keys.priv, h.acc);
    this.commitLocal(h, block, () => this.noteResolutions(block));
    return { block };
  }

  /** Does a cosignature set satisfy this network's policy for a block dated `at`? (the client's pre-check) */
  checkpointCosignaturesError(statement: CheckpointStatement, cosigs: readonly Cosignature[], at: number): string | undefined {
    return cosignaturesError({ statement, cosigs: [...cosigs] }, at, this.checkpointPolicy);
  }

  async createReceive(recipientPub: string, sendBlockHash: string, keys: SignerKeys): Promise<{ block?: Block; error?: string }> {
    if (this.isSendVoided(sendBlockHash)) return { error: 'This payment was recalled by its sender or pooled (D21)' };
    const unclaimed = this.unclaimedSends.get(sendBlockHash);
    if (!unclaimed) return { error: 'Send block not found or already claimed' };
    if (unclaimed.toPub !== recipientPub) return { error: 'This send is not addressed to you' };
    const head = this.getAccountHead(recipientPub);
    if (!head) return { error: 'Account not opened' };
    // Never write a receive that can never credit: the referees would count it as the claim and the sender could not recall.
    const source = this.allBlocks.get(sendBlockHash);
    if (source && this.receiveDatedOut(recipientPub, head.index + 1, source) === 'stale') {
      return { error: 'This payment is older than the claim window — its sender can recall it' };
    }

    const h = this.held.get(recipientPub)!;
    const { fields, base } = this.linkedFields(head);
    const block = this.signOwn(
      {
        ...fields,
        type: 'receive',
        balance: base + BigInt(Math.round(unclaimed.amount)),
        sourceHash: sendBlockHash,
        amount: BigInt(Math.round(unclaimed.amount)),
        senderPub: unclaimed.fromPub,
        senderName: this.accountsByPub.get(unclaimed.fromPub)?.username,
      },
      keys.priv,
      h.acc,
    );
    this.commitLocal(h, block, () => this.applyReceive(block));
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
    const { fields, base } = this.linkedFields(head);
    const block = this.signOwn(
      {
        ...fields,
        type: 'update',
        balance: base, // an update moves nothing but the storage charge
        updates,
      },
      keys.priv,
      h.acc,
    );
    this.commitLocal(h, block, () => this.applyAccountUpdate(pub, updates));
    return { block };
  }

  /** Apply a metadata patch to the local account record (username re-indexed). */
  private applyAccountUpdate(pub: string, updates: Record<string, string>): void {
    const acc = this.accountsByPub.get(pub);
    if (acc && typeof updates.username === 'string' && updates.username && updates.username !== acc.username) {
      this.dropName(acc);
      acc.username = updates.username;
      this.usernameToPub.set(updates.username, pub);
    }
    this.emit('account:updated', { pub, updates });
  }

  // ── Native NFTs ──────────────────────────────────────────────────────────────

  /** Mint a new NFT bound to `contentRef` (a content CID) + metadata; owner = minter. */
  async createMintNft(pub: string, contentRef: string, meta: Record<string, string>, keys: SignerKeys): Promise<{ block?: Block; tokenId?: string; error?: string }> {
    const head = this.getAccountHead(pub);
    if (!head) return { error: 'Account not opened' };
    if (this.equivocated.has(pub)) return { error: 'Account frozen' };
    if (!contentRef) return { error: 'contentRef required' };
    const h = this.held.get(pub)!;
    const { fields, base } = this.linkedFields(head);
    const tokenId = nftTokenId(pub, fields.index, contentRef);
    const block = this.signOwn(
      { ...fields, type: 'nft-mint', balance: base, tokenId, contentRef, nftMeta: meta },
      keys.priv, h.acc,
    );
    this.commitLocal(h, block, () => this.applyNftMint(block));
    return { block, tokenId };
  }

  /** Transfer an owned NFT to a recipient — claimable by them via {@link createReceiveNft}. */
  async createTransferNft(pub: string, tokenId: string, recipientIdentifier: string, keys: SignerKeys): Promise<{ block?: Block; error?: string }> {
    const recipientPub = this.resolveToPublicKey(recipientIdentifier);
    if (!recipientPub) return { error: 'Recipient not found' };
    if (this.equivocated.has(pub)) return { error: 'Account frozen' };
    if (this.cutOffOf(pub)) return { error: 'This device was revoked: its main account collects its NFTs' };
    if (!this.nfts.holds(pub, tokenId)) return { error: this.notHeldError(pub, tokenId) };
    const head = this.getAccountHead(pub)!;
    const h = this.held.get(pub)!;
    const { fields, base } = this.linkedFields(head);
    const block = this.signOwn(
      { ...fields, type: 'nft-send', balance: base, tokenId, recipient: recipientPub,
        recipientName: this.accountsByPub.get(recipientPub)?.username },
      keys.priv, h.acc,
    );
    this.commitLocal(h, block, () => this.nfts.applyDeparture(block));
    return { block };
  }

  /**
   * Claim an incoming NFT transfer — the recipient becomes the owner. With our
   * own `sub-revoke` as the source, collect `tokenId` from that revoked device.
   */
  async createReceiveNft(recipientPub: string, nftSendHash: string, keys: SignerKeys, tokenId?: string): Promise<{ block?: Block; error?: string }> {
    // Every other mutating entry point refuses on a frozen account; this one did
    // not, so a claim could still append to an equivocated chain.
    if (this.equivocated.has(recipientPub)) return { error: 'Account frozen' };
    const left = this.leftOnRevoked(recipientPub).find(u => u.nftSendHash === nftSendHash && u.tokenId === tokenId);
    const unclaimed = left ? { ...left, toPub: recipientPub } : this.nfts.unclaimed.get(nftSendHash);
    if (!unclaimed) return { error: 'NFT transfer not found or already claimed' };
    if (unclaimed.toPub !== recipientPub) return { error: 'This NFT is not addressed to you' };
    const head = this.getAccountHead(recipientPub);
    if (!head) return { error: 'Account not opened' };
    const h = this.held.get(recipientPub)!;
    const { fields, base } = this.linkedFields(head);
    const block = this.signOwn(
      { ...fields, type: 'nft-receive', balance: base, tokenId: unclaimed.tokenId, sourceHash: nftSendHash,
        senderPub: unclaimed.fromPub, senderName: this.accountsByPub.get(unclaimed.fromPub)?.username },
      keys.priv, h.acc,
    );
    this.commitLocal(h, block, () => this.nfts.applyReceive(block));
    return { block };
  }

  /** Permanently destroy an owned NFT. */
  async createBurnNft(pub: string, tokenId: string, keys: SignerKeys): Promise<{ block?: Block; error?: string }> {
    if (this.equivocated.has(pub)) return { error: 'Account frozen' };
    if (this.cutOffOf(pub)) return { error: 'This device was revoked: its main account collects its NFTs' };
    if (!this.nfts.holds(pub, tokenId)) return { error: this.notHeldError(pub, tokenId) };
    const head = this.getAccountHead(pub)!;
    const h = this.held.get(pub)!;
    const { fields, base } = this.linkedFields(head);
    const block = this.signOwn(
      { ...fields, type: 'nft-burn', balance: base, tokenId },
      keys.priv, h.acc,
    );
    this.commitLocal(h, block, () => this.nfts.applyDeparture(block));
    return { block };
  }

  // Apply helpers — shared by local create + foreign addBlock so both paths agree.
  private applyNftMint(b: Block): void {
    this.nfts.applyMint(b);
    this.emit('nft:minted', { tokenId: b.tokenId, owner: b.accountId });
  }
  private notHeldError(pub: string, tokenId: string): string {
    return this.nfts.pendingFor(pub).some(p => p.tokenId === tokenId)
      ? 'This NFT\'s transfer to you is not shown yet — it cannot be sent or burned until its sender\'s transfer is'
      : 'You do not own this NFT';
  }

  /** Who holds the token as far as this node can show; undefined when burned or not known here. */
  getNftOwner(tokenId: string): string | undefined { return this.nfts.owner.get(tokenId); }
  getNftInfo(tokenId: string): { minter: string; contentRef: string; meta: Record<string, string> } | undefined { return this.nfts.info.get(tokenId); }
  isNftBurned(tokenId: string): boolean { return this.nfts.burned.has(tokenId); }
  /** All NFTs currently owned by `pub` (with their content + metadata). */
  getNftsOwnedBy(pub: string): { tokenId: string; contentRef: string; meta: Record<string, string>; minter: string }[] {
    return this.nfts.ownedBy(pub);
  }
  /** Tokens `pub` received whose transfer is not shown here yet (D24): not owned until it is. */
  getPendingNftsForAccount(pub: string): PendingNft[] { return this.nfts.pendingFor(pub); }
  /** Is this nft-receive still waiting for its transfer to be shown (D24)? */
  isNftReceivePending(receiveHash: string): boolean { return this.nfts.isPending(receiveHash); }
  /** Incoming NFT transfers addressed to `pub` that haven't been claimed yet. */
  getUnclaimedNftsForAccount(pub: string): { nftSendHash: string; tokenId: string; fromPub: string }[] {
    return [...this.nfts.unclaimedFor(pub), ...this.leftOnRevoked(pub)];
  }
  /** What our revoked devices held at their cut, each collected by an nft-receive of the `sub-revoke`. */
  private leftOnRevoked(main: string): { nftSendHash: string; tokenId: string; fromPub: string }[] {
    return [...this.subsByParent.get(main) ?? []].flatMap(device => {
      const r = this.subRevokes.get(device)?.find(x => x.main === main);
      // Never offered before the cut block is held: a later block up to it may have sent the token on.
      if (!r || blockAt(this.held.get(device), r.cutIndex)?.hash !== r.cutHash) return [];
      return this.nfts.leftAtCut(device).map(tokenId => ({ nftSendHash: r.hash, tokenId, fromPub: device }));
    });
  }

  // ── Storage economy ──────────────────────────────────────────────────────────
  //
  // Owner-signed register / deregister / commit. The lease is observed service
  // (`CustodyLiveness`), never an on-chain renewal (growth driven by the clock).

  /** Declare storage capacity — registering, or revising an existing declaration. */
  async createStorageRegister(
    pub: string, capacityGB: number, keys: SignerKeys, deviceId?: string,
  ): Promise<{ block?: Block; error?: string }> {
    const head = this.getAccountHead(pub);
    if (!head) return { error: 'Account not opened' };
    if (this.equivocated.has(pub)) return { error: 'Account frozen' };
    if (!Number.isFinite(capacityGB) || capacityGB <= 0) return { error: 'capacityGB must be a positive number' };
    return this.appendStorageBlock(pub, keys, 'storage-register', {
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
    return this.appendStorageBlock(pub, keys, 'storage-deregister', {
      capacityGB: provider.capacityGB,
    });
  }

  /**
   * Declare what this account asks the network to keep (D2): the publish
   * record's Merkle-sum root and total. What it adds costs three days at once
   * (escrow.ts `raiseFee`), burned; the fee itself is locked by a checkpoint. Written by the
   * device that changed the record, as a user action is (a second writer forks
   * the chain).
   */
  async createStorageCommit(pub: string, keys: SignerKeys, c: PublishCommitment): Promise<{ block?: Block; error?: string }> {
    const head = this.getAccountHead(pub);
    if (!head) return { error: 'Account not opened' };
    if (this.equivocated.has(pub)) return { error: 'Account frozen' };
    const fee = raiseFee(storedBytesOf(head), c.storedBytes);
    // Pending credit (D16) pays for nothing: a send after it would be kept back, not offered.
    if (fee > this.verifiedBalance(pub)) return { error: 'Not enough UNIT for the added storage' };
    return this.appendStorageBlock(pub, keys, 'storage-commit',
      { publishRoot: c.publishRoot, fileCount: c.fileCount }, { storedBytes: c.storedBytes, fee });
  }

  private appendStorageBlock(
    pub: string, keys: SignerKeys, type: Block['type'],
    storage: StoragePayload, opts: { storedBytes?: number; fee?: bigint } = {},
  ): { block?: Block; error?: string } {
    const head = this.getAccountHead(pub)!;
    const h = this.held.get(pub)!;
    const { fields, base } = this.linkedFields(head);
    const content: BlockContent = {
      ...fields, type, balance: base - (opts.fee ?? 0n), storage,
      ...(opts.fee ? { storageCharge: opts.fee } : {}),
      ...(opts.storedBytes !== undefined ? { storedBytes: opts.storedBytes } : {}),
    };
    // The rules every peer applies in addBlock (the provider rules among them),
    // checked BEFORE signing: a local commit skips addBlock, and a block peers
    // refuse strands our chain behind it.
    const stepErr = checkLinkedBlock(content as Block, head, this.ruleCtx);
    if (stepErr) return { error: stepErr };
    const block = this.signOwn(content, keys.priv, h.acc);
    this.commitLocal(h, block, () => {
      this.providerLedger.apply(block);
      this.emitStorageEvent(block);
    });
    return { block };
  }

  /** Storage events StorageManager listens for. */
  private emitStorageEvent(block: Block): void {
    const ev = storageEventFor(block);
    if (ev) this.emit(ev[0], ev[1]);
  }

  /**
   * Install the provider set learned from the archives (see
   * engine/content/provider-discovery). Kept apart from the providers whose
   * chains we hold: discovered records are verified SIGNATURES, not verified
   * chain state, so they feed selection and nothing else.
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
   * Per-type rules: engine/block-rules.ts.
   */
  addBlock(block: Block, seenAt = Date.now()): { success: boolean; error?: string; needs?: string[] } {
    if (computeContentHash(block) !== block.hash) return { success: false, error: 'content hash mismatch' };
    if (!verifyBlockSignature(block)) return { success: false, error: 'invalid signature' };
    // Frozen: an equivocating account's chain is rejected outright.
    if (this.equivocated.has(block.accountId)) return { success: false, error: 'account equivocated' };

    let h = this.held.get(block.accountId);
    if (block.index === 0) {
      const err = checkGenesis(block, this.identityPolicy);
      if (err) return { success: false, error: err };
      if (h) {
        if (h.chain[0]?.hash === block.hash) return { success: true };
        // Two different opens, same account. The sibling is kept (committees tally
        // the fork; the node persists it so a restart re-freezes) only as evidence.
        if (this.flagEquivocation(h.chain[0]!, block)) this.allBlocks.set(block.hash, block);
        return { success: false, error: 'conflicting open' };
      }
      h = { chain: [], acc: new AccountAccumulator(this.checkpointPolicy.periodMs) };
      this.held.set(block.accountId, h);
    } else {
      if (!h) return { success: false, error: 'missing prior chain' };
      const head = h.chain[h.chain.length - 1]!;
      if (block.index <= head.index) {
        const existing = blockAt(h, block.index);
        if (existing?.hash === block.hash) return { success: true };
        // Fork at the same (index, previousHash) = double-spend: keep the sibling,
        // as above. Any other stale block is not evidence and is not kept — kept,
        // the publish loop wrote it and a restart re-seated it (ARCHITECTURE §13 S28).
        if (existing && this.flagEquivocation(existing, block)) this.allBlocks.set(block.hash, block);
        return { success: false, error: 'stale/conflicting' };
      }
      if (block.index !== head.index + 1) return { success: false, error: 'non-sequential' };
      if (block.previousHash !== head.hash) return { success: false, error: 'previousHash mismatch' };
      const err = checkLinkedBlock(block, head, this.ruleCtx);
      if (err) {
        // Held from a checkpoint, this chain may name a send we were never shown: late evidence, not a bad block.
        const needs = h.start ? this.unshownNames(block) : [];
        return needs.length ? { success: false, error: 'names a block from before this chain\'s start here', needs } : { success: false, error: err };
      }
    }
    if (h.acc.rootWith(block) !== block.accumulatorRoot) return { success: false, error: 'accumulator root mismatch' };
    h.acc.append(block);
    h.chain.push(block);
    // Indexed before its effect: a send's effect releases a receive that looks it up (D16).
    this.allBlocks.set(block.hash, block);
    this.applyEffect(block, seenAt);
    this.credits.noteHeld(block);   // a sweep may wait on this block as its cut
    this.nfts.noteHeld(block);
    this.appliedAt.set(block.hash, Date.now());  // foreign block enters the challenge window
    this.emit('block:added', block);
    this.emit('block:confirmed', block);
    return { success: true };
  }

  /** What a block that joined a held chain does beyond extending it: the one path for a replayed and a started chain. */
  private applyEffect(block: Block, seenAt: number): void {
    if (block.type === 'send' && block.recipient && block.amount !== undefined) {
      this.credits.noteSend(block);   // offered once backed (D16)
    } else if (block.type === 'receive' && block.sourceHash) {
      this.#firstSeen.set(block.hash, seenAt);   // S42: judged against its source's horizon once that is known
      this.applyReceive(block);
    } else if (block.type === 'update' && block.updates) {
      this.applyAccountUpdate(block.accountId, block.updates);
    } else if (block.type === 'nft-mint') {
      this.applyNftMint(block);
    } else if (block.type === 'nft-send') {
      this.nfts.applyDeparture(block);
    } else if (block.type === 'nft-receive') {
      this.nfts.applyReceive(block);
    } else if (block.type === 'nft-burn') {
      this.nfts.applyDeparture(block);
    } else if (block.type.startsWith('storage-')) {
      this.providerLedger.apply(block);
      this.emitStorageEvent(block);
    } else if (block.type === 'recall' || block.type === 'checkpoint') {
      this.noteResolutions(block);
    } else if (block.type === 'sub-revoke') {
      this.applySubRevoke(block);
    } else if (block.type === 'sub-open' && block.parent) {
      const set = this.subsByParent.get(block.parent) ?? new Set();
      set.add(block.accountId);
      this.subsByParent.set(block.parent, set);
      // Its cut was here first, and so was a transfer of its own, taken on a proof while nobody could tell it was cut.
      if (this.cutOffOf(block.accountId) && this.nfts.hasProvenFrom(block.accountId)) this.recomputeNfts();
      // Addressable by key; named `label.main` (subdomain order) when the main's name is known here.
      const mainName = this.accountsByPub.get(block.parent)?.username;
      this.registerAccount({ pub: block.accountId, username: (mainName && subAccountName(mainName, block.label ?? '')) || '' });
    }
  }

  // ── Starting from a checkpoint (engine/checkpoint-start.ts, §4.6) ───────────

  /** What another node needs to start `pub`'s chain at its permanent checkpoint `index` (default: the latest). */
  checkpointStart(pub: string, index = this.#permanent.get(pub)?.at(-1)?.index): CheckpointStart | null {
    const h = this.held.get(pub);
    return h && index !== undefined && !this.equivocated.has(pub) ? buildCheckpointStart(h.chain, index, this.checkpointPolicy, h.start) : null;
  }

  /**
   * Hold a chain from a permanent checkpoint on, without the blocks before it.
   * `addBlock` then takes its suffix, and the ledger reaches what a full replay
   * reaches in any arrival order — except what rests on a send from before the
   * start, which stays pending or unoffered until that send is proven (G2) or
   * shown ({@link showEarlierBlock}). Never replaces a chain already held.
   */
  startFromCheckpoint(start: CheckpointStart, seenAt = Date.now()): { success: boolean; error?: string } {
    const v = verifyCheckpointStart(start, this.identityPolicy, this.checkpointPolicy);
    if (typeof v === 'string') return { success: false, error: v };
    const { state, statement } = v;
    const { genesis, checkpoint: cp, parent, refs } = start;
    const pub = cp.accountId;
    if (this.equivocated.has(pub)) return { success: false, error: 'account equivocated' };
    if (this.held.has(pub)) return { success: false, error: 'chain already held' };
    const kept = [genesis, ...refs];
    const chain = kept[kept.length - 1]!.index === parent.index ? [...kept, cp] : [...kept, parent, cp];
    this.held.set(pub, {
      chain, acc: AccountAccumulator.from(cp, genesis.timestamp, this.checkpointPolicy.periodMs), start: { index: cp.index, state },
    });
    for (const b of chain) this.allBlocks.set(b.hash, b);
    // Everything that dates or settles a receive is filed before any receive is judged (SCREENING §32).
    this.#permanent.set(pub, [...state.permanents, { index: cp.index, timestamp: cp.timestamp, hash: cp.hash }]);
    this.#baked.set(pub, { through: statement.throughIndex, pending: new Set(statement.pendingReceives) });
    const claimed = state.claimed.map(c => ({ index: c.index, source: c.source, by: `${cp.hash}#${c.index}` }));   // final, and its block is not here
    for (const b of refs) if (b.type === 'receive') claimed.push({ index: b.index, source: b.sourceHash!, by: b.hash });
    for (const c of claimed.sort((a, b) => a.index - b.index)) this.noteClaim(c.source, pub, c.by);
    const recompute = this.resolveSends(pub, state.pooled.map(h => [h, 'pool'] as const));
    this.nfts.batch(() => {
      for (const b of [genesis, ...refs, cp]) this.applyEffect(b, seenAt);
      if (chain[chain.length - 2] === parent && parent.type === 'send') this.applyEffect(parent, seenAt);
    });
    for (const b of chain) this.credits.noteHeld(b);
    if (recompute) this.recomputeCredits();
    return { success: true };
  }

  /** Add one block from before a started chain's checkpoint, proven by the checkpoint that closed its segment. */
  showEarlierBlock(e: EarlierBlock): { success: boolean; error?: string } {
    const pub = e?.block?.accountId;
    const h = this.held.get(pub);
    if (!h?.start || !(e.block.index < h.start.index)) return { success: false, error: 'not from before the start of a chain held here' };
    if (this.equivocated.has(pub)) return { success: false, error: 'account equivocated' };
    const err = earlierBlockError(e, pub, this.#permanent.get(pub)!.filter(p => p.index <= h.start!.index));
    if (err) return { success: false, error: err };
    if (blockAt(h, e.block.index)) return { success: true };
    h.chain.splice(h.chain.findIndex(b => b.index > e.block.index), 0, e.block);
    this.allBlocks.set(e.block.hash, e.block);
    // The state already carries every other type's effect.
    if (e.block.type === 'send') this.applyEffect(e.block, 0);
    this.credits.noteHeld(e.block);
    return { success: true };
  }

  /** Is this block the start of a chain held from a checkpoint, or from before it — not for a peer, who could not link it? */
  inStartedPrefix(block: Block): boolean {
    const start = this.held.get(block.accountId)?.start;
    return !!start && block.index <= start.index;
  }

  /** Sends of `pub` taken on a proof before its chain was started past them: a restart needs them shown on that chain. */
  provenBeforeStart(pub: string): string[] {
    const h = this.held.get(pub);
    if (!h?.start) return [];
    const out: string[] = [];
    for (const s of this.provenSends.values()) if (s.accountId === pub && s.index < h.start.index && !blockAt(h, s.index)) out.push(s.hash);
    return out;
  }

  /** Own sends a recall or a pooled list names that this node, holding the chain from a checkpoint, was never shown. */
  private unshownNames(block: Block): string[] {
    let named: string[] = [];
    if (block.type === 'recall' && block.sourceHash) named = [block.sourceHash];
    else if (block.type === 'checkpoint') try { named = checkpointFromHex(block.checkpoint).statement.pooled; } catch { /* the rule's refusal stands */ }
    const own = this.ownChainView(block.accountId);
    return named.filter(h => !own.ownBlock(h) && !own.resolvedOnChain(h));
  }

  /** How many sends this node knows a claim of (tests: what a refusal or a purge must leave at zero). */
  claimedSourcesHeld(): number { return this.claims.size; }

  /** `by` = the claimant's receive; only a chain's first counts (S33). */
  private noteClaim(source: string, pub: string, by: string): void {
    let claims = this.claims.get(source);
    if (!claims) this.claims.set(source, claims = new Map());
    if (!claims.has(pub)) claims.set(pub, by);
    // Only its recipient's receive takes a send off offer; an unknown send is not on offer yet.
    if (this.unclaimedSends.get(source)?.toPub === pub) this.unclaimedSends.delete(source);
  }

  /** A receive's effect, shared by local create and foreign addBlock: claim the source; credit pending until shown. */
  private applyReceive(block: Block): void {
    this.noteClaim(block.sourceHash!, block.accountId, block.hash);
    this.credits.noteReceive(block);
  }

  /** Offer a shown send to its recipient — unless a receive (replayed first) already claimed it, or it was recalled/pooled (D21). */
  private offerSend(send: Block): void {
    if (!send.recipient || send.amount === undefined) return;
    if (this.claims.get(send.hash)?.has(send.recipient) || this.equivocated.has(send.accountId) || this.isSendVoided(send.hash)) return;
    if (!this.unclaimedSends.has(send.hash)) {
      this.unclaimedSends.set(send.hash, { fromPub: send.accountId, toPub: send.recipient, amount: Number(send.amount) });
    }
  }

  /** Is this receive's credit still pending (D16)? */
  isCreditPending(receiveHash: string): boolean {
    return this.credits.isPending(receiveHash);
  }

  /**
   * Has this transfer nothing left for a proof to settle here — claimed with
   * its credit released, or on offer? A HELD send can be neither (it spends
   * pending credit), and a receive synced to a recovered device waits for its
   * source: a G2 proof releases both, so "do we hold it" is the wrong question.
   */
  transferSettled(hash: string): boolean {
    const b = this.allBlocks.get(hash);
    // Source not held: only a receive a checkpoint made final (D27) is released without it, and no proof adds to that.
    if (!b) {
      return [...this.claims.get(hash)?.values() ?? []].some(r => !this.credits.isPending(r))
        || this.nfts.claimants(hash).some(r => !this.nfts.isPending(r));
    }
    if (b.type === 'nft-send') {
      const got = this.nfts.claimOf(hash, b.recipient!);
      return (!!got && !this.nfts.isPending(got)) || this.nfts.unclaimed.has(hash);
    }
    const claim = this.recipientClaim(hash);
    return (!!claim && !this.credits.isPending(claim)) || this.unclaimedSends.has(hash);
  }

  /** The sends whose claims on `pub`'s own chain are still not shown here: those of a recovered device, until each one's proof has come. */
  unshownClaims(pub: string): string[] {
    return this.getAccountChain(pub).flatMap(b => {
      if ((b.type !== 'receive' && b.type !== 'nft-receive') || !b.sourceHash) return [];
      const src = this.allBlocks.get(b.sourceHash)?.type;
      return (src === undefined || src === 'send' || src === 'nft-send') && !this.transferSettled(b.sourceHash) ? [b.sourceHash] : [];
    });
  }

  // ── G2: counterparty proof packets (claim without holding the chain) ─────────

  /** Serve a proof packet for a transfer on a chain this node holds. */
  buildCounterpartyPacket(senderPub: string, sendHash: string): CounterpartyPacket | null {
    const h = this.held.get(senderPub);
    if (!h || h.chain.length === 0) return null;
    return buildPacketFromChain(h.chain, sendHash, this.checkpointPolicy.periodMs);
  }

  /** Serve a mint proof for a token whose MINTER's chain this node holds. */
  buildMintProof(minterPub: string, tokenId: string): MintProof | null {
    const h = this.held.get(minterPub);
    if (!h || h.chain.length === 0) return null;
    return buildMintProofFromChain(h.chain, tokenId, this.checkpointPolicy.periodMs);
  }

  /**
   * Register a token's verified mint record without holding the minter's chain
   * — the second half of an NFT claim (the transfer packet proves the send;
   * this proves what the token IS). Idempotent, and deliberately does NOT touch
   * ownership: that follows from the receive block, and the minter has
   * usually long since transferred the token away.
   */
  registerVerifiedMint(proof: MintProof, tokenId: string): { ok: boolean; error?: string } {
    if (this.nfts.info.has(tokenId)) return { ok: true };
    const mint = proof.mintBlock;
    if (this.equivocated.has(mint.accountId)) return { ok: false, error: 'minter equivocated' };
    if (this.nfts.burned.has(tokenId)) return { ok: false, error: 'token burned' };
    const v = verifyMintProof(proof, tokenId, this.identityPolicy);
    if (!v.ok) return { ok: false, error: v.reason };
    this.allBlocks.set(mint.hash, mint);
    this.nfts.info.set(tokenId, {
      minter: mint.accountId,
      contentRef: mint.contentRef!,
      meta: mint.nftMeta ?? {},
    });
    return { ok: true };
  }

  /**
   * Start-up replay of persisted blocks: chains via `addBlock`, proof-claimed
   * foreign blocks via {@link restoreVerifiedBlock} — interleaved to a fixpoint,
   * so an honest chain is never cut for want of evidence that is in the set.
   *
   * Why a fixpoint and not one pass: a proof-claimed block can be what resolves
   * a later check on ANOTHER account's chain. Round trip alice → bob → alice,
   * with bob's return nft-send held only as a verified block: replaying bob's
   * chain first leaves two holders, the two-holder rule keeps bob, and alice's
   * next nft-burn/nft-send is "not the owner" — truncating her chain before the
   * single pass ever reaches bob's send. Here, chains extend until stuck, then
   * the DISCONNECTED blocks are re-seated, then the stuck chains retry.
   *
   * Live validation is untouched (no replay mode in `addBlock`): a block only
   * lands once the ordinary ownership rule accepts it, so this cannot admit a
   * double-spend the live path would refuse.
   *
   * "Disconnected" = its account's chain is not stuck. A chain is stuck when
   * the block at head+1 is in the set and failed; its later blocks are behind
   * that one, not proof-claimed, and re-seating them early would record
   * custody ahead of the chain (and could itself make the retry fail).
   * Whatever is still unresolved at the end — a stuck chain's failed block and
   * everything behind it — is NOT restored: that seated what `addBlock` refused
   * (a send behind a refused open became claimable; research 2026-12-19 d0-d14
   * §2.3). A restore is only for a block no held chain contradicts.
   * Cost: one pass per round, rounds bounded by progress.
   *
   * `restore: false` for a store that never held proof-claimed blocks — a
   * relay's archive keeps any verified block, so there a block no chain reaches
   * proves nothing (ARCHITECTURE §13 S45).
   */
  replayPersisted(
    blocks: Iterable<Block>, meta?: (hash: string) => { seenAt?: number; claimShown?: boolean } | undefined,
    opts: { restore?: boolean } = {},
  ): { applied: number; restored: number; failed: number } {
    let pending = [...blocks];
    let applied = 0;
    let restored = 0;
    // S42: claim evidence verified in an earlier session, before the receives that wait on it are re-noted.
    if (meta) for (const b of pending) if (b.type === 'receive' && b.sourceHash && meta(b.hash)?.claimShown) this.#claimShown.add(b.sourceHash);
    for (;;) {
      // 1. Extend chains until nothing more links.
      for (;;) {
        const next: Block[] = [];
        for (const b of pending) {
          // A row without a first sight is judged as seen now: late for an old source, never young by default.
          if (this.addBlock(b, meta?.(b.hash)?.seenAt).success) applied++;
          else next.push(b);
        }
        const progressed = next.length < pending.length;
        pending = next;
        if (!progressed || pending.length === 0) break;
      }
      if (pending.length === 0 || opts.restore === false) break;
      // 2. Re-seat blocks that no held chain is waiting on.
      const stuck = new Set<string>();
      for (const b of pending) {
        const head = this.getAccountHead(b.accountId);
        if (b.index === (head ? head.index + 1 : 0)) stuck.add(b.accountId);
      }
      const next: Block[] = [];
      for (const b of pending) {
        if (!stuck.has(b.accountId) && this.restoreVerifiedBlock(b)) restored++;
        else next.push(b);
      }
      const progressed = next.length < pending.length;
      pending = next;
      if (!progressed) break;   // 3. no new evidence: chains still stuck are genuinely invalid
    }
    return { applied, restored, failed: pending.length };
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
    // Same refusals as the claim paths (registerVerifiedSend / registerVerifiedMint):
    // a frozen account's sends are void, so a restore must not re-offer them.
    // ⚠ Freezes are memory-only — evidence seen after this restore voids the
    // offer through freezeEquivocator; evidence from a previous session is gone.
    if (this.equivocated.has(block.accountId)) return false;
    // A held chain that already has a different block at this index contradicts
    // it: addBlock refused it, so a restore must not seat it (ARCHITECTURE §13 S28).
    const h = this.held.get(block.accountId);
    if (h && block.index <= h.chain[h.chain.length - 1]!.index && blockAt(h, block.index)?.hash !== block.hash) return false;
    if (block.type === 'nft-mint') {
      if (!mintsItsToken(block)) return false;
      this.allBlocks.set(block.hash, block);
      this.nfts.setInfoIfAbsent(block.tokenId!, {
        minter: block.accountId, contentRef: block.contentRef!, meta: block.nftMeta ?? {},
      });
      return true;
    }
    if (block.type === 'nft-send') {
      if (!block.tokenId || !block.recipient) return false;
      if (this.nfts.burned.has(block.tokenId)) return false;   // nothing left to claim
      this.allBlocks.set(block.hash, block);
      this.nfts.noteProven(block);   // persisted only after its proof passed; records "sender gave it up at index N"
      return true;
    }
    if (block.type === 'send') {
      if (!block.recipient || block.amount === undefined) return false;
      this.allBlocks.set(block.hash, block);
      this.provenSends.set(block.hash, block);
      this.offerSend(block);
      this.credits.noteProven(block);   // persisted only after its proof passed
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
    if (this.isSendVoided(send.hash)) return { ok: false, error: 'send recalled or pooled (D21)' };
    const v = verifyPacket(packet, recipientPub, this.identityPolicy);
    if (!v.ok) return { ok: false, error: v.reason };
    const other = this.otherBranch([packet.openBlock, ...packet.history, send, packet.headBlock]);
    if (other) return { ok: false, error: other };

    if (send.type === 'nft-send') {
      if (!send.tokenId) return { ok: false, error: 'nft-send missing token' };
      const got = this.nfts.claimOf(send.hash, recipientPub);
      if (got && !this.nfts.isPending(got)) return { ok: false, error: 'already claimed' };
      if (this.nfts.burned.has(send.tokenId)) return { ok: false, error: 'token burned' };
      // Register JUST the send (O(1)) — never the chain.
      this.allBlocks.set(send.hash, send);
      this.noteProvenAt(send.hash);
      this.nfts.noteProven(send);   // on offer, or releases the receive that was here first
      return { ok: true };
    }

    const claim = this.claims.get(send.hash)?.get(recipientPub);
    if (claim) {
      // A receive replayed first holds this credit pending: the proof releases it
      // (ok, so the caller persists the send that a reload needs to re-release).
      if (!this.credits.isPending(claim)) return { ok: false, error: 'already claimed' };
      this.allBlocks.set(send.hash, send);
      this.provenSends.set(send.hash, send);
      this.credits.noteProven(send);
      return { ok: true };
    }

    // Register JUST the send (O(1)) — head/open/parent are verification inputs only.
    this.allBlocks.set(send.hash, send);
    this.provenSends.set(send.hash, send);
    this.noteProvenAt(send.hash);
    this.offerSend(send);
    this.credits.noteProven(send);
    return { ok: true };
  }

  /**
   * Why a verified packet's blocks (lowest first) cannot stand beside the chain held here: another block where we have one. What we
   * do not hold (past our head, or below a checkpoint start) says nothing against the sender. The packet ties its history to the
   * sender by hash alone, so only a pair whose signatures both verify freezes it.
   */
  private otherBranch(blocks: readonly Block[]): string | undefined {
    const h = this.held.get(blocks[0]!.accountId);
    for (const b of blocks) {
      const ours = blockAt(h, b.index);
      if (!ours || ours.hash === b.hash) continue;
      if (!this.applyEvidenceFromBlocks(ours, b)) return 'contradicts the chain held here';
      this.allBlocks.set(b.hash, b);   // the pair is what freezes it again after a restart, as in addBlock
      return 'sender equivocated';
    }
    return undefined;
  }

  private noteProvenAt(hash: string, now = Date.now()): void {
    for (const h of this.#provenAt.keys()) if (this.inChallengeWindow(h, now)) break;   // oldest first
    if (!this.#provenAt.has(hash)) this.#provenAt.set(hash, now);
  }

  /** Was this transfer proven so lately that evidence against its sender may still be on its way? Not yet to be claimed then. */
  inChallengeWindow(hash: string, now = Date.now()): boolean {
    const at = this.#provenAt.get(hash);
    if (at === undefined) return false;
    // A clock set back must not hold a payment.
    if (now >= at && now - at < CHALLENGE_WINDOW_MS) return true;
    this.#provenAt.delete(hash);
    return false;
  }

  // ── Fraud-proof conflict safety ──────────────────────────────────────────────

  /** Locally-detected fork: build self-incriminating evidence and freeze the account. Whether it was a fork. */
  private flagEquivocation(a: Block, b: Block): boolean {
    const ev = proveDoubleSpend(a, b);
    if (!ev) return false;  // not a genuine same-(index, previousHash) fork
    this.freezeEquivocator(ev);
    return true;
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
    this.credits.dropUnbacked(ev.accountId);
    this.nfts.voidFrom(ev.accountId);
    // Slashing: a double-spending validator forfeits its bond (skin in the game).
    const burned = this.validatorRegistry.slash(ev.accountId);
    if (burned > 0n) this.emit('validator:slashed', { id: ev.accountId, burned, reason: 'double-spend' });
    this.emit('account:equivocated', ev);
    return true;
  }

  isEquivocated(pub: string): boolean { return this.equivocated.has(pub); }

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
    const free = this.verifiedBalance(pub) - this.validatorRegistry.bondedOf(pub);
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

  get currentEpoch(): number { return this.epoch; }
  /** The seed driving sortition for the current epoch. */
  currentSeed(): Hex { return this.seeds.seedFor(this.epoch)!; }
  seedFor(epoch: number): Hex | undefined { return this.seeds.seedFor(epoch); }
  get committeeSize(): number { return DEFAULT_COMMITTEE_SIZE; }

  private makeCommittee(): CommitteeFinality {
    // Weight + seed are read live (closures) so the committee tracks the current
    // validator set even after reset() swaps the registry. Past epochs resolve
    // against the frozen snapshot; the current/genesis epoch falls back to live.
    return new CommitteeFinality(
      { committeeSize: DEFAULT_COMMITTEE_SIZE },
      this.epochWeights.source(() => this.validatorRegistry),
      (epoch) => this.seeds.seedFor(epoch),
    );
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
    this.epochWeights.record(this.epoch, snapshotWeights(this.validatorRegistry));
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

  /** Held blocks NEWEST first. Lists that said "recent" sliced the oldest-first array and showed the oldest. */
  getRecentBlocks(limit = Infinity): Block[] {
    const all = this.getAllBlocks().reverse();
    return Number.isFinite(limit) ? all.slice(0, Math.max(0, limit)) : all;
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
    const c = countBlockStatuses([...this.held.values()].map(h => h.chain), hash => this.getBlockStatus(hash));
    // Accounts we have any state for: registered records ∪ held chains (a remote
    // account synced via its open block lives in `held` before its record arrives).
    const totalAccounts = new Set<string>([...this.accountsByPub.keys(), ...this.held.keys()]).size;
    return {
      network: this.network,
      totalAccounts, totalBlocks: c.blocks, finalBlocks: c.finalBlocks, confirmedBlocks: c.confirmedBlocks,
      pendingBlocks: c.pendingBlocks, rejectedBlocks: c.rejectedBlocks,
      accounts: totalAccounts, blocks: c.blocks,
    };
  }

  // ── Legacy-ledger compatibility surface ──────────────────────────────────────
  // Lets node.ts and src/ui/ treat this like the old ledger. When migrating a
  // caller, delete its use of this.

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
  getAccountByPub(pub: string): LedgerAccount | undefined {
    return this.accountsByPub.get(pub);
  }
  getBlock(hash: string): Block | undefined {
    return this.allBlocks.get(hash);
  }
  getBlockStatus(hash: string): BlockStatus {
    const b = this.allBlocks.get(hash);
    if (!b) return 'unknown';
    const { status, settled } = classifyBlockStatus({
      frozen: this.equivocated.has(b.accountId),
      final: this.committee.isFinal(hash),
      appliedAt: this.appliedAt.get(hash),
      now: Date.now(),
    });
    if (settled) this.appliedAt.delete(hash);
    return status;
  }
  /**
   * Registered providers, best score first — the selection pool. NOT
   * lease-filtered (address fallback wants everything; StorageManager has a
   * warmup-aware rule). Anything counting replicas must use `liveStorageProviders()`.
   */
  getStorageProviders(): StorageProviderState[] {
    return this.providerLedger.allProviders();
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
    return publishFeasibility(
      this.providerLedger.liveProviders(Date.now()), pub => this.providerLedger.freeBytes(pub), fileSizeBytes, minCopies,
    );
  }
  purgeAccount(pub: string): void {
    const h = this.held.get(pub);
    const sources = h?.start?.state.claimed.map(c => c.source) ?? [];
    for (const b of h?.chain ?? []) {
      if (b.type !== 'receive') continue;
      this.#firstSeen.delete(b.hash); this.#late.delete(b.hash);
      if (b.sourceHash) sources.push(b.sourceHash);
    }
    for (const s of sources) {
      this.#claimShown.delete(s);
      const by = this.claims.get(s);
      if (by?.delete(pub) && by.size === 0) this.claims.delete(s);
    }
    this.#permanent.delete(pub);
    this.#baked.delete(pub);
    this.held.delete(pub);
    this.credits.forgetAccount(pub);
    this.nfts.forgetAccount(pub);
    for (const [h, r] of this.resolvedSends) if (r.accountId === pub) this.resolvedSends.delete(h);
    for (const [c, list] of this.subRevokes) {
      const keep = list.filter(r => r.main !== pub);
      if (keep.length) this.subRevokes.set(c, keep); else this.subRevokes.delete(c);
    }
    this.subsByParent.delete(pub);
    for (const set of this.subsByParent.values()) set.delete(pub);
    this.providerLedger.providers.delete(pub);
    const acc = this.accountsByPub.get(pub);
    if (acc) this.dropName(acc);
    this.accountsByPub.delete(pub);
  }
  reset(): void {
    this.held.clear();
    this.accountsByPub.clear();
    this.usernameToPub.clear();
    this.unclaimedSends.clear();
    this.claims.clear();
    this.#permanent.clear();
    this.#baked.clear();
    this.credits.clear();
    this.resolvedSends.clear();
    this.provenSends.clear();
    this.#provenAt.clear();
    this.#firstSeen.clear(); this.#late.clear(); this.#claimShown.clear();
    this.subRevokes.clear();
    this.subsByParent.clear();
    this.nfts.clear();
    this.allBlocks.clear();
    this.equivocated.clear();
    this.appliedAt.clear();
    this.providerLedger.clear();
    this.validatorRegistry = new ValidatorRegistry(MINT);
    this.seeds = new EpochSeeds();
    this.epoch = 0;
    this.epochWeights.clear();
    this.committee = this.makeCommittee();
  }
}
