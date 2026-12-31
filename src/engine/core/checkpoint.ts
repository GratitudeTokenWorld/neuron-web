import { Reader, Writer, fail, BlockCodecError } from './block-codec.js';
import { sign, verify } from './keys.js';
import { bytesToHex, hexToBytes, hashHex, type Hex } from './hash.js';
import { MAX_ATTESTATION_TTL_MS, type QuorumPolicy } from './attestation.js';
import { balanceBase } from './chain-step.js';
import { heldTokens, tokensRoot } from './nft.js';
import { checkpointPeriodMs } from './period.js';
import { verifyBlock, type Block, type BlockContent } from './block.js';
import { drained, lockError, payPeriodOf, type Lock } from '../content/escrow.js';
import { dayOf } from '../content/checker-draw.js';
import { storedBytesOf } from '../content/storage-charge.js';
import { FREE_TIER_BYTES } from '../content/storage-price.js';

/**
 * Chain retention step 2 (DECISIONS.md 2026-12-19 / 2026-12-20): the per-account
 * checkpoint. A `checkpoint` block on the account's OWN chain carries a record
 * stating its parent's state — balance AND pending credit (D16) — cosigned by
 * k designated cosigners that each replayed the prefix under the holder rules.
 * ARCHITECTURE.md §4.6.
 *
 * Who signs: the baked attester set at the identity k (trusted-attesters.ts) —
 * the same keys that already vouch for every open, so a checkpoint adds no
 * party and no power that set does not already hold. A cosignature is an
 * accountable, re-checkable statement, not a proof: any holder of the prefix
 * and its sources recomputes the same fields (`pending` is D16's least
 * fixpoint, order-independent), but an understated `pending` cannot be proven
 * false from the record (non-existence of a source) — k colluding cosigners
 * can certify forged credit, exactly as they can attest a Sybil open (§13 S34).
 *
 * The record is hashed and signed over this BINARY form (the decided
 * recommendation): one encoding per record, versioned, and a decoder that
 * refuses anything else — a second encoding of one statement would be a second
 * block hash for one checkpoint.
 *
 *   statement = u8 version (5) | str network | accountId 33 | genesis 32 | uv seq | prev 32
 *             | uv throughIndex | throughHash 32 | throughRoot 32 | ubig balance | ubig pending
 *             | uv nPending | nPending × uv index (strictly ascending)
 *             | uv nTokens | tokensRoot 32 (only if nTokens > 0) | uv keptSeq | keptPrev 32
 *             | uv ubiThrough | ubig ubi | uv reserved | ubig left | ubig locked | uv paidThrough | ubig paid | uv nPooled | nPooled × (sendHash 32 | ubig amount) (hashes strictly ascending)
 *             | stateHash 32
 *
 * v3 (D27, DECISIONS 2026-12-24): `pendingReceives` lists, by chain index, the
 * receives through `throughIndex` whose source was not shown. A covered receive
 * NOT listed is credited for good (pending-credits.ts → isBaked). `throughHash`
 * commits the chain, so an index names one block at 1–3 B instead of 32.
 * `tokens`/`tokensRoot` commit the NFTs held with their custody shown (nft.ts),
 * and `keptSeq`/`keptPrev` link to the last permanent checkpoint before this one.
 * v4 (pruning prerequisites, 2026-12-24): `genesis` names the chain's open. The
 * accumulator restarts at a permanent checkpoint, so a head no longer commits
 * the open; the checkpoint it descends from does. `stateHash` commits what else
 * of the prefix a holder needs to go on from here without it (anchor-state.ts):
 * v3 said how much was held and pending, not which sends the chain had already
 * claimed nor which older blocks still matter, so a server could withhold either.
 * Each pooled send carries its amount, so the pot is summed from checkpoints
 * alone once the sends are gone (ubi.ts → PotTable).
 * D21's fields (DECISIONS 2026-12-20 evening): `pooled` names the account's own
 * sends that went to the UBI pot at this checkpoint (unclaimed and unrecalled
 * for `poolAfterMs`), and `ubi`/`ubiThrough` credit the account's share of the
 * pot for the global periods up to `ubiThrough` (engine/core/ubi.ts).
 * v5 (DECISIONS 2026-12-29): the storer's fee in escrow and what holders are paid
 * are fields here, so neither costs a block of its own. `left` is what the
 * days since the previous checkpoint left of its lock, `locked` what is in it
 * after this one, `reserved` the bytes it pays for; `paid` collects the closed
 * periods up to `paidThrough` (content/escrow.ts).
 *   record    = statement | uv n (1..8) | n × (signer 33 | uv issuedAt | uv expiresAt | sig 64),
 *               signers strictly ascending
 *   signed    = str DOMAIN | uv len | statement | uv issuedAt | uv expiresAt | signer 33
 */

export const CHECKPOINT_VERSION = 5;
const DOMAIN = 'neuron-checkpoint-v1';
/** Cosignatures one record may carry; each costs a verify, so refused before any is checked. */
export const MAX_COSIGS = 8;
/** Network names are short constants ('testnet', 'mainnet'). */
const MAX_NETWORK_BYTES = 32;
/** Sends one checkpoint may pool; more wait for the next (an honest writer checkpoints again). */
export const MAX_POOLED = 64;
/**
 * Unshown receives one statement may list. Only the account itself writes its
 * receives, and an honest client writes none of an unshown send, so this caps a
 * forger's record (≤ ~4 KB); past it the cosigners refuse and light claims wait.
 */
export const MAX_PENDING_LISTED = 1024;

export interface CheckpointStatement {
  network: string;
  accountId: Hex;
  /** Hash of the chain's genesis (open or sub-open): which chain of this key was replayed. */
  genesis: Hex;
  /** 1 for the account's first checkpoint; the open is the 0th anchor. */
  seq: number;
  /** Hash of the previous checkpoint block, or of the open block when seq = 1. */
  prev: Hex;
  /** The checkpoint block's parent: the cut this statement describes. */
  throughIndex: number;
  throughHash: Hex;
  /** The parent's own root: when this checkpoint is permanent, the root of the segment it closes (accumulator.ts). */
  throughRoot: Hex;
  /** The parent's WRITTEN balance (pending included) — never a spendable view. */
  balance: bigint;
  /** D16 credit of the chain through `throughIndex` whose source was not shown to the cosigner. */
  pending: bigint;
  /** Chain indices of those receives (`receive`, `nft-receive`, a `sub-revoke` sweep), strictly ascending. */
  pendingReceives: number[];
  /** NFTs held with their custody shown, and the RFC-6962 root over their ascending ids (absent when none). */
  tokens: number;
  tokensRoot?: Hex;
  /** Permanent checkpoints (first of their period) before this one, and the latest one's hash — the open's when none. */
  keptSeq: number;
  keptPrev: Hex;
  /** The last global UBI period this account's share is credited through (0: never). Monotone along the chain. */
  ubiThrough: number;
  /** milli-UNIT credited by this checkpoint: the account's share for the periods after the previous `ubiThrough`. */
  ubi: bigint;
  /** Bytes the lock pays for from the day after this checkpoint; at least what is stored, or 0 within the free gigabyte. */
  reserved: number;
  /** milli-UNIT the days up to this checkpoint's left of the previous lock. Stated, so a light verifier can check the balance. */
  left: bigint;
  /** milli-UNIT in escrow after this checkpoint; what it is above or below `left` moves from or to the balance. */
  locked: bigint;
  /** The last closed pay period collected (0: never), and milli-UNIT collected here. Monotone, like the UBI's. */
  paidThrough: number;
  paid: bigint;
  /** This account's own sends pooled here (D21): never claimed nor recalled within `poolAfterMs`. Strictly ascending. */
  pooled: Hex[];
  /** milli-UNIT of each send in `pooled`, in the same order. */
  pooledAmounts: bigint[];
  /** Hash of the rest of the prefix's state (anchor-state.ts). */
  stateHash: Hex;
}

/** A statement's storage fields for an account that stores and earns nothing. */
export const NO_STORAGE = { reserved: 0, left: 0n, locked: 0n, paidThrough: 0, paid: 0n } as const;

/** The balance a checkpoint leaves: from the statement alone, so a light verifier finds the same as a holder. */
export const balanceAfter = (s: Pick<CheckpointStatement, 'balance' | 'ubi' | 'paid' | 'left' | 'locked'>): bigint =>
  s.balance + s.ubi + s.paid + s.left - s.locked;

export interface Cosignature {
  signer: Hex;
  /** The cosigner's clock; the checkpoint block's timestamp must lie in [issuedAt, expiresAt] (T6). */
  issuedAt: number;
  expiresAt: number;
  sig: Hex;
}

export interface Checkpoint {
  statement: CheckpointStatement;
  cosigs: Cosignature[];
}

// ── Retention clock (parameterised; DECISIONS 2026-12-19) ───────────────────

/**
 * An honest client checkpoints before a send once its chain is this far past
 * its anchor (network/node/checkpoints.ts): what bounds a G2 packet's history
 * in practice. ASSUMED: 256 sends ≈ 66 KB of packet (MEASURED 258 B each), a
 * quarter of MAX_PACKET_HISTORY, for one ~620 B block per 256 (0.9 % growth).
 */
export const CHECKPOINT_SOFT_BLOCKS = 256;

/** Payment history kept, in checkpoint periods (decided: 10 years). */
export const PAYMENT_RETENTION_PERIODS = 10;

export { checkpointPeriodMs, periodOf } from './period.js';

// ── Codec ───────────────────────────────────────────────────────────────────

function writeStatement(w: Writer, s: CheckpointStatement) {
  w.u8(CHECKPOINT_VERSION);
  if (typeof s.network !== 'string' || new TextEncoder().encode(s.network).length > MAX_NETWORK_BYTES) {
    fail('checkpoint.network must be a short string');
  }
  w.str(s.network, 'checkpoint.network');
  w.hex(s.accountId, 33, 'checkpoint.accountId');
  w.hex(s.genesis, 32, 'checkpoint.genesis');
  if (!Number.isSafeInteger(s.seq) || s.seq < 1) fail('checkpoint.seq must be ≥ 1');
  w.uv(s.seq, 'checkpoint.seq');
  w.hex(s.prev, 32, 'checkpoint.prev');
  w.uv(s.throughIndex, 'checkpoint.throughIndex');
  w.hex(s.throughHash, 32, 'checkpoint.throughHash');
  w.hex(s.throughRoot, 32, 'checkpoint.throughRoot');
  w.ubig(s.balance, 'checkpoint.balance');
  w.ubig(s.pending, 'checkpoint.pending');
  if (!Array.isArray(s.pendingReceives) || s.pendingReceives.length > MAX_PENDING_LISTED) fail(`checkpoint lists at most ${MAX_PENDING_LISTED} pending receives`);
  w.uv(s.pendingReceives.length, 'checkpoint.pendingReceives');
  let last = -1;
  for (const i of s.pendingReceives) {
    if (!(i > last)) fail('checkpoint.pendingReceives must be strictly ascending');
    last = i;
    w.uv(i, 'checkpoint.pendingReceives');
  }
  w.uv(s.tokens, 'checkpoint.tokens');
  if ((s.tokens > 0) !== (s.tokensRoot !== undefined)) fail('checkpoint.tokensRoot is carried exactly when tokens are held');
  if (s.tokensRoot !== undefined) w.hex(s.tokensRoot, 32, 'checkpoint.tokensRoot');
  w.uv(s.keptSeq, 'checkpoint.keptSeq');
  w.hex(s.keptPrev, 32, 'checkpoint.keptPrev');
  w.uv(s.ubiThrough, 'checkpoint.ubiThrough');
  w.ubig(s.ubi, 'checkpoint.ubi');
  w.uv(s.reserved, 'checkpoint.reserved');
  w.ubig(s.left, 'checkpoint.left');
  w.ubig(s.locked, 'checkpoint.locked');
  w.uv(s.paidThrough, 'checkpoint.paidThrough');
  w.ubig(s.paid, 'checkpoint.paid');
  if (!Array.isArray(s.pooled) || s.pooled.length > MAX_POOLED) fail(`checkpoint pools at most ${MAX_POOLED} sends`);
  if (!Array.isArray(s.pooledAmounts) || s.pooledAmounts.length !== s.pooled.length) fail('checkpoint.pooledAmounts must name one amount per pooled send');
  w.uv(s.pooled.length, 'checkpoint.pooled');
  let prev: string | undefined;
  for (const [i, h] of s.pooled.entries()) {
    if (prev !== undefined && !(prev < h)) fail('checkpoint.pooled must be strictly ascending');
    prev = h;
    w.hex(h, 32, 'checkpoint.pooled');
    w.ubig(s.pooledAmounts[i]!, 'checkpoint.pooledAmounts');
  }
  w.hex(s.stateHash, 32, 'checkpoint.stateHash');
}

function readStatement(r: Reader): CheckpointStatement {
  const version = r.u8('checkpoint.version');
  if (version !== CHECKPOINT_VERSION) fail(`unknown checkpoint version ${version}`);
  const network = r.str('checkpoint.network');
  if (new TextEncoder().encode(network).length > MAX_NETWORK_BYTES) fail('checkpoint.network too long');
  const accountId = r.hex(33, 'checkpoint.accountId');
  const genesis = r.hex(32, 'checkpoint.genesis');
  const seq = r.uv('checkpoint.seq');
  if (seq < 1) fail('checkpoint.seq must be ≥ 1');
  const core = {
    network, accountId, genesis, seq,
    prev: r.hex(32, 'checkpoint.prev'),
    throughIndex: r.uv('checkpoint.throughIndex'),
    throughHash: r.hex(32, 'checkpoint.throughHash'),
    throughRoot: r.hex(32, 'checkpoint.throughRoot'),
    balance: r.ubig('checkpoint.balance'),
    pending: r.ubig('checkpoint.pending'),
  };
  const nPending = r.uv('checkpoint.pendingReceives');
  if (nPending > MAX_PENDING_LISTED) fail(`checkpoint lists at most ${MAX_PENDING_LISTED} pending receives`);
  const pendingReceives: number[] = [];
  for (let i = 0; i < nPending; i++) {
    const at = r.uv('checkpoint.pendingReceives');
    if (i > 0 && !(at > pendingReceives[i - 1]!)) fail('checkpoint.pendingReceives must be strictly ascending');
    pendingReceives.push(at);
  }
  const tokens = r.uv('checkpoint.tokens');
  const head = {
    ...core, pendingReceives, tokens,
    ...(tokens > 0 ? { tokensRoot: r.hex(32, 'checkpoint.tokensRoot') } : {}),
    keptSeq: r.uv('checkpoint.keptSeq'),
    keptPrev: r.hex(32, 'checkpoint.keptPrev'),
    ubiThrough: r.uv('checkpoint.ubiThrough'),
    ubi: r.ubig('checkpoint.ubi'),
    reserved: r.uv('checkpoint.reserved'),
    left: r.ubig('checkpoint.left'),
    locked: r.ubig('checkpoint.locked'),
    paidThrough: r.uv('checkpoint.paidThrough'),
    paid: r.ubig('checkpoint.paid'),
  };
  const n = r.uv('checkpoint.pooled');
  if (n > MAX_POOLED) fail(`checkpoint pools at most ${MAX_POOLED} sends`);
  const pooled: Hex[] = [], pooledAmounts: bigint[] = [];
  for (let i = 0; i < n; i++) {
    const h = r.hex(32, 'checkpoint.pooled');
    if (i > 0 && !(pooled[i - 1]! < h)) fail('checkpoint.pooled must be strictly ascending');
    pooled.push(h);
    pooledAmounts.push(r.ubig('checkpoint.pooledAmounts'));
  }
  return { ...head, pooled, pooledAmounts, stateHash: r.hex(32, 'checkpoint.stateHash') };
}

/** The statement's bytes — what every cosigner signs (inside {@link cosignMessage}). */
export function encodeStatement(s: CheckpointStatement): Uint8Array {
  const w = new Writer();
  writeStatement(w, s);
  return w.done();
}

/** Parse a statement alone (a cosigner's answer), as strictly as a record. */
export function decodeStatement(bytes: Uint8Array): CheckpointStatement {
  const r = new Reader(bytes);
  const s = readStatement(r);
  if (r.pos !== bytes.length) fail(`checkpoint statement: ${bytes.length - r.pos} trailing byte(s)`);
  return s;
}

/** The whole record. Cosignatures are written sorted by signer, so one record has one encoding. */
export function encodeCheckpoint(c: Checkpoint): Uint8Array {
  const w = new Writer();
  writeStatement(w, c.statement);
  writeCosigs(w, c.cosigs, 'checkpoint');
  return w.done();
}

/** Cosignatures as every cosigned record carries them: count 1..8, strictly ascending by signer. */
export function writeCosigs(w: Writer, cosigs: readonly Cosignature[], what: string): void {
  if (!Array.isArray(cosigs) || cosigs.length < 1 || cosigs.length > MAX_COSIGS) {
    fail(`a ${what} carries 1..${MAX_COSIGS} cosignatures`);
  }
  const sorted = [...cosigs].sort((a, b) => (a.signer < b.signer ? -1 : a.signer > b.signer ? 1 : 0));
  w.uv(sorted.length, `${what}.cosigs`);
  let prev: string | undefined;
  for (const cs of sorted) {
    if (prev !== undefined && !(prev < cs.signer)) fail(`${what}: a signer cosigns twice`);
    prev = cs.signer;
    w.hex(cs.signer, 33, 'cosig.signer');
    w.uv(cs.issuedAt, 'cosig.issuedAt');
    w.uv(cs.expiresAt, 'cosig.expiresAt');
    w.hex(cs.sig, 64, 'cosig.sig');
  }
}

/** Strict reader of {@link writeCosigs}: one encoding per set. */
export function readCosigs(r: Reader, what: string): Cosignature[] {
  const n = r.uv(`${what}.cosigs`);
  if (n < 1 || n > MAX_COSIGS) fail(`a ${what} carries 1..${MAX_COSIGS} cosignatures, not ${n}`);
  const cosigs: Cosignature[] = [];
  let prev: string | undefined;
  for (let i = 0; i < n; i++) {
    const signer = r.hex(33, 'cosig.signer');
    if (prev !== undefined && !(prev < signer)) fail(`${what}: cosignatures not strictly ascending by signer`);
    prev = signer;
    cosigs.push({ signer, issuedAt: r.uv('cosig.issuedAt'), expiresAt: r.uv('cosig.expiresAt'), sig: r.hex(64, 'cosig.sig') });
  }
  return cosigs;
}

/**
 * Parse a record — a TRUST BOUNDARY and, since the record is hashed and signed
 * as bytes, consensus-critical: exactly the bytes {@link encodeCheckpoint}
 * writes are accepted. Refuses an unknown version, non-minimal varints (the
 * Reader), unsorted or repeated signers, a count outside 1..8, truncation and
 * trailing bytes.
 */
export function decodeCheckpoint(bytes: Uint8Array): Checkpoint {
  const r = new Reader(bytes);
  const statement = readStatement(r);
  const cosigs = readCosigs(r, 'checkpoint');
  if (r.pos !== bytes.length) fail(`checkpoint: ${bytes.length - r.pos} trailing byte(s)`);
  return { statement, cosigs };
}

/** Decode the hex a `checkpoint` block carries; throws a BlockCodecError on anything malformed. */
export function checkpointFromHex(hex: unknown): Checkpoint {
  if (typeof hex !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(hex)) throw new BlockCodecError('checkpoint must be lowercase hex');
  return decodeCheckpoint(hexToBytes(hex));
}

export function checkpointToHex(c: Checkpoint): Hex {
  return bytesToHex(encodeCheckpoint(c));
}

/** The record's id: SHA-256 of its binary form. */
export function checkpointHash(c: Checkpoint): Hex {
  return hashHex(encodeCheckpoint(c));
}

// ── Cosigning ───────────────────────────────────────────────────────────────

/** What a cosigner signs: domain-separated, the window and its own key bound in. */
export function cosignMessage(statement: Uint8Array, issuedAt: number, expiresAt: number, signer: Hex, domain = DOMAIN): Uint8Array {
  const w = new Writer();
  w.str(domain, 'domain');
  w.uv(statement.length, 'statement');
  w.bytes(statement);
  w.uv(issuedAt, 'issuedAt');
  w.uv(expiresAt, 'expiresAt');
  w.hex(signer, 33, 'signer');
  return w.done();
}

export function cosign(
  statement: CheckpointStatement, signer: { pub: Hex; priv: Hex }, issuedAt: number,
  expiresAt = issuedAt + MAX_ATTESTATION_TTL_MS,
): Cosignature {
  const msg = cosignMessage(encodeStatement(statement), issuedAt, expiresAt, signer.pub);
  return { signer: signer.pub, issuedAt, expiresAt, sig: sign(msg, signer.priv) };
}

/** What an account signs to have its head cosigned: relays remember what they sign about its lock (relay/unseen-locks.ts), so nobody else may ask. */
export interface CheckpointAsk {
  network: string; pub: Hex; through: number; hash: Hex;
  /** What the lock should be; without them it stays as its days left it. */
  reserved?: number; locked?: bigint;
  /** Which device asks: two that write at once would fork the chain. */
  from: string; ts: number;
}
export const checkpointAskPayload = (a: CheckpointAsk): string =>
  ['checkpoint-ask-v1', a.network, a.pub, a.through, a.hash, a.reserved ?? '', a.locked ?? '', a.from, a.ts].join('|');

/**
 * Who may cosign on a network, and how many must: the identity policy's set
 * and k. The same keys referee D21 (claim vs recall vs pool), so the policy
 * also carries D21's clocks — static, so every node agrees.
 */
export interface CheckpointPolicy {
  network: string;
  cosigners: ReadonlySet<Hex>;
  k: number;
  /** D21: a send may be recalled by its sender this long after it, by the sender's own timestamps (T3). */
  recallAfterMs: number;
  /** D21: a send neither claimed nor recalled this long after it goes to the UBI pot at the sender's next checkpoint. */
  poolAfterMs: number;
  /** D21: the UBI pot's period (global: `floor(timestamp / ubiPeriodMs)` of cosigner-dated records). */
  ubiPeriodMs: number;
  /** D21: a closed period's share can be claimed for this many periods; then its remainder rolls over. */
  ubiWindow: number;
  /** One checkpoint period: the first checkpoint of each is kept forever (D20) and dates payments (stale-source.ts). */
  periodMs: number;
  /** Payment history kept, in periods: past it a source is stale and a resolved payment may be dropped. */
  retentionPeriods: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** D21 as decided: recall after 360 days, pool after 10 years (PAYMENT_RETENTION_PERIODS), a yearly pot. */
export const D21_DEFAULTS = {
  recallAfterMs: 360 * DAY_MS,
  poolAfterMs: PAYMENT_RETENTION_PERIODS * 365 * DAY_MS,
  ubiPeriodMs: 365 * DAY_MS,
  ubiWindow: PAYMENT_RETENTION_PERIODS,
} as const;

/** One source of truth: the attesters that vouch for opens, at the identity quorum's k. */
export function checkpointPolicyFrom(
  identity: QuorumPolicy, clocks: Partial<typeof D21_DEFAULTS & Pick<CheckpointPolicy, 'periodMs' | 'retentionPeriods'>> = {},
): CheckpointPolicy {
  const k = Object.values(identity.require).reduce((n, r) => n + r.min, 0);
  return {
    network: identity.network, cosigners: identity.trustedAttesters, k,
    periodMs: checkpointPeriodMs(), retentionPeriods: PAYMENT_RETENTION_PERIODS, ...D21_DEFAULTS, ...clocks,
  };
}

/**
 * D21's exclusivity: each referee signs at most one outcome per send, and an
 * outcome needs k of n — two outcomes can both reach k only if 2k ≤ n. Today
 * k = 2 of n = 3. A policy that fails this refereees nothing: recalls and pools are
 * refused under it (stated, not assumed — ARCHITECTURE §4.6).
 */
export function refereeQuorumError(policy: CheckpointPolicy): string | undefined {
  return 2 * policy.k > policy.cosigners.size ? undefined
    : `referee quorum k=${policy.k} of n=${policy.cosigners.size} cannot make an outcome exclusive (needs 2k > n)`;
}

/** The global UBI period a cosigner-dated timestamp falls in. */
export function ubiPeriodOf(ts: number, policy: Pick<CheckpointPolicy, 'ubiPeriodMs'>): number {
  return Math.floor(ts / policy.ubiPeriodMs);
}

/**
 * k distinct designated cosigners, each over this exact statement, each with a
 * window ≤ 15 min holding `at` (T6 — the checkpoint block's timestamp). An
 * undesignated signer, a repeated one (the codec already refuses), a bad
 * signature or a window that misses `at` simply does not count.
 */
export function cosignaturesError(c: Checkpoint, at: number, policy: CheckpointPolicy): string | undefined {
  const stmt = encodeStatement(c.statement);
  return quorumError(c.cosigs, at, policy, cs => cosignMessage(stmt, cs.issuedAt, cs.expiresAt, cs.signer), 'checkpoint');
}

/** k distinct designated signers, each in a ≤ 15-min window holding `at`, each valid over its own message. */
export function quorumError(
  cosigs: readonly Cosignature[], at: number, policy: CheckpointPolicy, messageOf: (cs: Cosignature) => Uint8Array, what: string,
): string | undefined {
  if (!(policy.k >= 1)) return `${what} policy requires nothing`;
  const seen = new Set<string>();
  let valid = 0;
  for (const cs of cosigs) {
    if (!policy.cosigners.has(cs.signer) || seen.has(cs.signer)) continue;
    const ttl = cs.expiresAt - cs.issuedAt;
    if (!(ttl > 0 && ttl <= MAX_ATTESTATION_TTL_MS && cs.issuedAt <= at && at <= cs.expiresAt)) continue;
    if (!verify(cs.sig, messageOf(cs), cs.signer)) continue;
    seen.add(cs.signer);
    valid++;
  }
  return valid >= policy.k ? undefined : `${what} cosigned by ${valid}/${policy.k} designated signers in window`;
}

/**
 * What k designated cosigners stated in checkpoint block `b` of `accountId`,
 * for a verifier that holds nothing else: signed by the account, about exactly
 * the block's parent, k signatures in window. A string says why not. Its
 * `genesis` and `throughRoot` are then facts about a chain k cosigners replayed.
 */
export function cosignedStatement(b: Block, accountId: Hex, policy: CheckpointPolicy): CheckpointStatement | string {
  if (b?.type !== 'checkpoint' || b.accountId !== accountId) return 'not a checkpoint of this account';
  let cp: Checkpoint;
  try {
    if (!verifyBlock(b)) return 'checkpoint failed signature/hash check';
    cp = checkpointFromHex(b.checkpoint);
  } catch (e) { return `checkpoint: ${(e as Error).message}`; }
  const s = cp.statement;
  if (s.network !== policy.network || s.accountId !== accountId) return 'checkpoint is for another account or network';
  if (s.throughHash !== b.previousHash || s.throughIndex !== b.index - 1) return 'checkpoint does not describe its parent';
  return cosignaturesError(cp, b.timestamp, policy) ?? s;
}

// ── The block rule ──────────────────────────────────────────────────────────

/** The previous anchor of a chain: its latest checkpoint block, or the open (seq 0, nothing claimed). */
export interface CheckpointAnchor {
  hash: Hex; seq: number; ubiThrough: number;
  /** What it covered (−1: the open covers nothing) and which receives it left pending: every other one it covered is final (D27). */
  through: number; pendingReceives: readonly number[];
  /** The storage lock it left, and the last pay period collected. */
  lock: Lock; paidThrough: number;
}
/** The chain's latest permanent checkpoint (stale-source.ts) — or its open — and how many there are. */
export interface KeptAnchor { hash: Hex; seq: number }

/** What a checkpoint's pooled list is checked against: the account's OWN held chain (none for a light verifier). */
export interface OwnChainView {
  /** This account's own block with `hash`, if the held chain has it. */
  ownBlock(hash: Hex): BlockContent | undefined;
  /** This account's own block at `index`, if the held chain has it. */
  ownAt(index: number): BlockContent | undefined;
  /** The held chain, genesis first. */
  chain: readonly BlockContent[];
  /** The genesis block's hash. */
  genesis: Hex;
  /** Its latest permanent checkpoint, or its open. */
  kept: KeptAnchor;
  /** Already recalled or pooled earlier on this chain. */
  resolvedOnChain(sendHash: Hex): boolean;
  /** The chain is a sub-account's (no UBI share: one human, one share). */
  isSubAccount: boolean;
  /** The chain's genesis type (`open` for a main/root account, `sub-open` for a sub). */
  genesisType: BlockContent['type'] | undefined;
  /** This chain already revoked `child`. */
  subRevoked(child: Hex): boolean;
  /** The hash of this chain's state through `through` when `pending` lists its unshown receives (anchor-state.ts). */
  stateHash(through: number, pending: readonly number[]): Hex;
}

/**
 * Is `block` a valid checkpoint over `parent`? Deterministic in the block, its
 * parent, the chain's previous anchor and a STATIC policy — never a node's own
 * D16 view, which differs by node and replay order (CLAUDE.md). `anchor`
 * undefined = the light verifier, who does not hold the chain before the
 * parent: the seq/prev link is then covered by the cosignatures alone.
 */
export function checkpointBlockError(
  block: BlockContent, parent: BlockContent & { hash: Hex; accumulatorRoot: Hex },
  anchor: CheckpointAnchor | undefined, policy: CheckpointPolicy, own?: OwnChainView,
): string | undefined {
  if (block.type !== 'checkpoint') return 'not a checkpoint block';
  let cp: Checkpoint;
  try { cp = checkpointFromHex(block.checkpoint); } catch (e) { return `checkpoint: ${(e as Error).message}`; }
  const s = cp.statement;
  if (s.network !== policy.network) return 'checkpoint is for another network';
  if (s.accountId !== block.accountId) return 'checkpoint is for another account';
  if (s.throughIndex !== parent.index || s.throughHash !== parent.hash || s.throughHash !== block.previousHash
    || s.throughIndex !== block.index - 1) {
    return 'checkpoint does not describe its parent';
  }
  if (s.throughRoot !== parent.accumulatorRoot) return 'checkpoint root is not its parent\'s';
  // The WRITTEN balance: a statement of the spendable view (pending omitted) is refused.
  if (s.balance !== parent.balance) return 'checkpoint balance is not its parent\'s written balance';
  // The balance moves by exactly the cosigned UBI share, what is collected, and what goes into or comes out of the lock.
  if (balanceBase(block, parent) !== s.balance || block.balance !== balanceAfter(s)) return 'checkpoint balance is not what its statement leaves';
  const storage = storageFieldsError(s, block, anchor, own);
  if (storage) return storage;
  if (anchor && (s.seq !== anchor.seq + 1 || s.prev !== anchor.hash)) return 'checkpoint does not follow the chain\'s previous checkpoint';
  // A share is for a CLOSED period, each period once: monotone along the chain (seq/prev linked).
  if (s.ubiThrough >= ubiPeriodOf(block.timestamp, policy) && s.ubiThrough !== 0) return 'checkpoint claims UBI for a period not yet closed';
  if (anchor && s.ubiThrough < anchor.ubiThrough) return 'checkpoint UBI period runs backwards';
  if (s.ubi > 0n && anchor && s.ubiThrough === anchor.ubiThrough) return 'checkpoint credits UBI for no new period';
  if (s.ubi > 0n && s.ubiThrough === 0) return 'checkpoint credits UBI for no period';
  if (own?.isSubAccount && (s.ubi !== 0n || s.ubiThrough !== 0)) return 'a sub-account has no UBI share (its human claims once)';
  if (own && s.genesis !== own.genesis) return 'checkpoint names another genesis';
  if (anchor && own) {
    const err = pendingListError(s, anchor, own);
    if (err) return err;
  }
  if (s.pooled.length) {
    const ref = refereeQuorumError(policy);
    if (ref) return `checkpoint pools sends: ${ref}`;
    if (own) {
      for (const [i, h] of s.pooled.entries()) {
        const send = own.ownBlock(h);
        if (!send || send.type !== 'send' || send.accountId !== block.accountId || send.index > s.throughIndex) return 'checkpoint pools a send that is not its own';
        if (s.pooledAmounts[i] !== send.amount) return 'checkpoint pools a send at another amount';
        if (block.timestamp < send.timestamp + policy.poolAfterMs) return 'checkpoint pools a send before its pool horizon';
        if (own.resolvedOnChain(h)) return 'checkpoint pools a send already recalled or pooled';
      }
    }
  }
  return cosignaturesError(cp, block.timestamp, policy);
}

/**
 * The storage part (content/escrow.ts), from the block and the previous checkpoint alone. What was collected is the cosigners' word, as the
 * UBI share is: the rows it is read from are signed and archived by them.
 */
function storageFieldsError(s: CheckpointStatement, block: BlockContent, anchor: CheckpointAnchor | undefined, own?: OwnChainView): string | undefined {
  const next: Lock = { locked: s.locked, bytes: s.reserved, day: dayOf(block.timestamp) }, stored = storedBytesOf(block);
  if (stored > Math.max(s.reserved, FREE_TIER_BYTES)) return 'checkpoint reserves less than is stored';
  // Without the previous checkpoint: as if it was written today, which leaves `left` whole, and had reserved as much. That it had not is for the cosigners to say:
  // one whose lock ran dry reserves what it did before, with nothing in the lock.
  const before = anchor?.lock ?? { locked: s.left, bytes: s.reserved, day: next.day };
  if (s.left !== before.locked - drained(before, next.day)) return 'checkpoint does not state what its lock has left';
  // What it collects may go into the lock at once: one block instead of two, and as good as the cosigners' word for it.
  const err = lockError(before, next, s.balance - s.pending + s.paid, stored);
  if (err) return `checkpoint ${err}`;
  if (s.paidThrough !== 0 && s.paidThrough >= payPeriodOf(next.day)) return 'checkpoint collects a period not yet closed';
  if (anchor && s.paidThrough < anchor.paidThrough) return 'checkpoint pay period runs backwards';
  if (s.paid > 0n && (s.paidThrough === 0 || s.paidThrough === anchor?.paidThrough)) return 'checkpoint collects for no new period';
  if (own?.isSubAccount && (s.paid !== 0n || s.paidThrough !== 0)) return 'a sub-account collects nothing (its human does)';
  return undefined;
}

/**
 * D27's part of the block rule, on the account's own chain alone: the listed
 * receives are this chain's, their amounts are exactly `pending`, nothing an
 * earlier checkpoint made final is listed again, and the token root is what the
 * chain and the list give. That an UNLISTED receive's source was really shown
 * is what the k cosigners vouch for: no single chain can prove it.
 */
function pendingListError(s: CheckpointStatement, anchor: CheckpointAnchor, own: OwnChainView): string | undefined {
  const before = new Set(anchor.pendingReceives);
  let sum = 0n;
  for (const i of s.pendingReceives) {
    const r = i <= s.throughIndex ? own.ownAt(i) : undefined;
    if (!r || (r.type !== 'receive' && r.type !== 'nft-receive' && r.type !== 'sub-revoke')) return 'checkpoint lists a pending receive that is not one of its chain';
    if (i <= anchor.through && !before.has(i)) return 'checkpoint un-credits a receive an earlier checkpoint made final';
    if (r.type !== 'nft-receive') sum += r.amount ?? 0n;
  }
  if (sum !== s.pending) return 'checkpoint pending is not the sum of the receives it lists';
  const tokens = heldTokens(own.chain, s.throughIndex, s.pendingReceives);
  if (s.tokens !== tokens.length || s.tokensRoot !== tokensRoot(tokens)) return 'checkpoint tokens are not what its chain holds';
  if (s.keptSeq !== own.kept.seq || s.keptPrev !== own.kept.hash) return 'checkpoint does not follow the chain\'s last permanent checkpoint';
  if (s.stateHash !== own.stateHash(s.throughIndex, s.pendingReceives)) return 'checkpoint state is not what its chain leaves behind';
  return undefined;
}

/** The latest anchor strictly before `beforeIndex` in a held chain (chain[0] is the open; one held from a checkpoint has gaps below it). */
export function anchorBefore(chain: readonly Block[], beforeIndex: number): CheckpointAnchor | undefined {
  for (let i = chain.length - 1; i >= 0; i--) {
    const b = chain[i]!;
    if (b.index >= beforeIndex) continue;
    if (b.type === 'open' || b.type === 'sub-open') return { hash: b.hash, seq: 0, ubiThrough: 0, through: -1, pendingReceives: [], lock: { locked: 0n, bytes: 0, day: dayOf(b.timestamp) }, paidThrough: 0 };
    if (b.type === 'checkpoint') {
      try {
        const s = checkpointFromHex(b.checkpoint).statement;
        return {
          hash: b.hash, seq: s.seq, ubiThrough: s.ubiThrough, through: s.throughIndex, pendingReceives: s.pendingReceives,
          lock: { locked: s.locked, bytes: s.reserved, day: dayOf(b.timestamp) }, paidThrough: s.paidThrough,
        };
      } catch { return undefined; }
    }
  }
  return undefined;
}

/** What a step adds to the balance: to one that cannot see its source, unshown. */
export function riseOf(step: BlockContent, before: BlockContent): bigint {
  const rise = step.balance - balanceBase(step, before);
  return rise > 0n ? rise : 0n;
}

/**
 * D19 (S34) on a light claim: is `send` covered by credit a cosigned anchor
 * vouched for? From the anchor (P = its pending; an open's is 0) every step
 * that RAISES the balance — a receive, collected pay, anything — counts as unshown,
 * since a light verifier cannot see its source. So the send is backed iff its
 * balance after still covers P plus every rise since the anchor: what D16's
 * `isBacked` asks of a holder, with less evidence, so never more permissive.
 * `steps` = [anchor, …, send], each linked and step-checked by the caller.
 */
export function lightBackingError(steps: readonly BlockContent[], anchorPending: bigint): string | undefined {
  let unshown = anchorPending;
  for (let i = 1; i < steps.length; i++) unshown += riseOf(steps[i]!, steps[i - 1]!);
  const send = steps[steps.length - 1]!;
  return send.balance >= unshown ? undefined
    : `send not backed: ${unshown - send.balance} milli-UNIT of its funding is unshown since the last checkpoint`;
}
