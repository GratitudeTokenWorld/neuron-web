import { Reader, Writer, fail, BlockCodecError } from './block-codec.js';
import { sign, verify } from './keys.js';
import { bytesToHex, hexToBytes, hashHex, type Hex } from './hash.js';
import { MAX_ATTESTATION_TTL_MS, type QuorumPolicy } from './attestation.js';
import { balanceBase } from './chain-step.js';
import { STORAGE_EPOCH_MS, storageTiming } from '../content/provider-ledger.js';
import type { Block, BlockContent } from './block.js';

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
 *   statement = u8 version (2) | str network | accountId 33 | uv seq | prev 32
 *             | uv throughIndex | throughHash 32 | throughRoot 32 | ubig balance | ubig pending
 *             | uv ubiThrough | ubig ubi | uv nPooled | nPooled × sendHash 32 (strictly ascending)
 *
 * v2 (D21, DECISIONS 2026-12-20 evening): `pooled` names the account's own
 * sends that went to the UBI pot at this checkpoint (unclaimed and unrecalled
 * for `poolAfterMs`), and `ubi`/`ubiThrough` credit the account's share of the
 * pot for the global periods up to `ubiThrough` (engine/core/ubi.ts).
 *   record    = statement | uv n (1..8) | n × (signer 33 | uv issuedAt | uv expiresAt | sig 64),
 *               signers strictly ascending
 *   signed    = str DOMAIN | uv len | statement | uv issuedAt | uv expiresAt | signer 33
 */

export const CHECKPOINT_VERSION = 2;
const DOMAIN = 'neuron-checkpoint-v1';
/** Cosignatures one record may carry; each costs a verify, so refused before any is checked. */
export const MAX_COSIGS = 8;
/** Network names are short constants ('testnet', 'mainnet'). */
const MAX_NETWORK_BYTES = 32;
/** Sends one checkpoint may pool; more wait for the next (an honest writer checkpoints again). */
export const MAX_POOLED = 64;

export interface CheckpointStatement {
  network: string;
  accountId: Hex;
  /** 1 for the account's first checkpoint; the open is the 0th anchor. */
  seq: number;
  /** Hash of the previous checkpoint block, or of the open block when seq = 1. */
  prev: Hex;
  /** The checkpoint block's parent: the cut this statement describes. */
  throughIndex: number;
  throughHash: Hex;
  throughRoot: Hex;
  /** The parent's WRITTEN balance (pending included) — never a spendable view. */
  balance: bigint;
  /** D16 credit of the chain through `throughIndex` whose source was not shown to the cosigner. */
  pending: bigint;
  /** The last global UBI period this account's share is credited through (0: never). Monotone along the chain. */
  ubiThrough: number;
  /** milli-UNIT credited by this checkpoint: the account's share for the periods after the previous `ubiThrough`. */
  ubi: bigint;
  /** This account's own sends pooled here (D21): never claimed nor recalled within `poolAfterMs`. Strictly ascending. */
  pooled: Hex[];
}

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
 * quarter of MAX_PACKET_HISTORY, for one ~583 B block per 256 (0.9 % growth).
 */
export const CHECKPOINT_SOFT_BLOCKS = 256;

/** Payment history kept, in checkpoint periods (decided: 10 years). */
export const PAYMENT_RETENTION_PERIODS = 10;

/**
 * One checkpoint period: a year (365 storage epochs = 365 days) in production,
 * one hour under `STORAGE_TIMING=fast` so a dev run can cross a boundary.
 * Measured on the account's OWN timestamps from its open (T3: a period orders
 * only its signer's records), which also spreads checkpoints over the year
 * instead of every account at one calendar instant.
 */
export function checkpointPeriodMs(): number {
  return storageTiming().name === 'fast' ? 60 * 60 * 1000 : 365 * STORAGE_EPOCH_MS;
}

/** The period a timestamp falls in, counted from the account's open. */
export function periodOf(ts: number, openTs: number, periodMs = checkpointPeriodMs()): number {
  return Math.floor(Math.max(0, ts - openTs) / periodMs);
}

// ── Codec ───────────────────────────────────────────────────────────────────

function writeStatement(w: Writer, s: CheckpointStatement) {
  w.u8(CHECKPOINT_VERSION);
  if (typeof s.network !== 'string' || new TextEncoder().encode(s.network).length > MAX_NETWORK_BYTES) {
    fail('checkpoint.network must be a short string');
  }
  w.str(s.network, 'checkpoint.network');
  w.hex(s.accountId, 33, 'checkpoint.accountId');
  if (!Number.isSafeInteger(s.seq) || s.seq < 1) fail('checkpoint.seq must be ≥ 1');
  w.uv(s.seq, 'checkpoint.seq');
  w.hex(s.prev, 32, 'checkpoint.prev');
  w.uv(s.throughIndex, 'checkpoint.throughIndex');
  w.hex(s.throughHash, 32, 'checkpoint.throughHash');
  w.hex(s.throughRoot, 32, 'checkpoint.throughRoot');
  w.ubig(s.balance, 'checkpoint.balance');
  w.ubig(s.pending, 'checkpoint.pending');
  w.uv(s.ubiThrough, 'checkpoint.ubiThrough');
  w.ubig(s.ubi, 'checkpoint.ubi');
  if (!Array.isArray(s.pooled) || s.pooled.length > MAX_POOLED) fail(`checkpoint pools at most ${MAX_POOLED} sends`);
  w.uv(s.pooled.length, 'checkpoint.pooled');
  let prev: string | undefined;
  for (const h of s.pooled) {
    if (prev !== undefined && !(prev < h)) fail('checkpoint.pooled must be strictly ascending');
    prev = h;
    w.hex(h, 32, 'checkpoint.pooled');
  }
}

function readStatement(r: Reader): CheckpointStatement {
  const version = r.u8('checkpoint.version');
  if (version !== CHECKPOINT_VERSION) fail(`unknown checkpoint version ${version}`);
  const network = r.str('checkpoint.network');
  if (new TextEncoder().encode(network).length > MAX_NETWORK_BYTES) fail('checkpoint.network too long');
  const accountId = r.hex(33, 'checkpoint.accountId');
  const seq = r.uv('checkpoint.seq');
  if (seq < 1) fail('checkpoint.seq must be ≥ 1');
  const head = {
    network, accountId, seq,
    prev: r.hex(32, 'checkpoint.prev'),
    throughIndex: r.uv('checkpoint.throughIndex'),
    throughHash: r.hex(32, 'checkpoint.throughHash'),
    throughRoot: r.hex(32, 'checkpoint.throughRoot'),
    balance: r.ubig('checkpoint.balance'),
    pending: r.ubig('checkpoint.pending'),
    ubiThrough: r.uv('checkpoint.ubiThrough'),
    ubi: r.ubig('checkpoint.ubi'),
  };
  const n = r.uv('checkpoint.pooled');
  if (n > MAX_POOLED) fail(`checkpoint pools at most ${MAX_POOLED} sends`);
  const pooled: Hex[] = [];
  for (let i = 0; i < n; i++) {
    const h = r.hex(32, 'checkpoint.pooled');
    if (i > 0 && !(pooled[i - 1]! < h)) fail('checkpoint.pooled must be strictly ascending');
    pooled.push(h);
  }
  return { ...head, pooled };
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
  if (!Array.isArray(c.cosigs) || c.cosigs.length < 1 || c.cosigs.length > MAX_COSIGS) {
    fail(`a checkpoint carries 1..${MAX_COSIGS} cosignatures`);
  }
  const sorted = [...c.cosigs].sort((a, b) => (a.signer < b.signer ? -1 : a.signer > b.signer ? 1 : 0));
  w.uv(sorted.length, 'checkpoint.cosigs');
  let prev: string | undefined;
  for (const cs of sorted) {
    if (prev !== undefined && !(prev < cs.signer)) fail('checkpoint: a signer cosigns twice');
    prev = cs.signer;
    w.hex(cs.signer, 33, 'cosig.signer');
    w.uv(cs.issuedAt, 'cosig.issuedAt');
    w.uv(cs.expiresAt, 'cosig.expiresAt');
    w.hex(cs.sig, 64, 'cosig.sig');
  }
  return w.done();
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
  const n = r.uv('checkpoint.cosigs');
  if (n < 1 || n > MAX_COSIGS) fail(`a checkpoint carries 1..${MAX_COSIGS} cosignatures, not ${n}`);
  const cosigs: Cosignature[] = [];
  let prev: string | undefined;
  for (let i = 0; i < n; i++) {
    const signer = r.hex(33, 'cosig.signer');
    if (prev !== undefined && !(prev < signer)) fail('checkpoint: cosignatures not strictly ascending by signer');
    prev = signer;
    cosigs.push({ signer, issuedAt: r.uv('cosig.issuedAt'), expiresAt: r.uv('cosig.expiresAt'), sig: r.hex(64, 'cosig.sig') });
  }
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
export function cosignMessage(statement: Uint8Array, issuedAt: number, expiresAt: number, signer: Hex): Uint8Array {
  const w = new Writer();
  w.str(DOMAIN, 'domain');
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
 * k = n = 2. A policy that fails this refereees nothing: recalls and pools are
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

// ── The block rule ──────────────────────────────────────────────────────────

/** The previous anchor of a chain: its latest checkpoint block, or the open (seq 0, nothing claimed). */
export interface CheckpointAnchor { hash: Hex; seq: number; ubiThrough: number }

/** What a checkpoint's pooled list is checked against: the account's OWN held chain (none for a light verifier). */
export interface OwnChainView {
  /** This account's own block with `hash`, if the held chain has it. */
  ownBlock(hash: Hex): BlockContent | undefined;
  /** Already recalled or pooled earlier on this chain. */
  resolvedOnChain(sendHash: Hex): boolean;
  /** The chain is a sub-account's (no UBI share: one human, one share). */
  isSubAccount: boolean;
  /** The chain's genesis type (`open` for a main/root account, `sub-open` for a sub). */
  genesisType: BlockContent['type'] | undefined;
  /** This chain already revoked `child`. */
  subRevoked(child: Hex): boolean;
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
  // D21: the balance rises by exactly the cosigned UBI share and nothing else.
  if (block.balance !== balanceBase(block, parent) + s.ubi) return 'checkpoint balance must be its parent\'s plus its UBI share';
  if (anchor && (s.seq !== anchor.seq + 1 || s.prev !== anchor.hash)) return 'checkpoint does not follow the chain\'s previous checkpoint';
  // A share is for a CLOSED period, each period once: monotone along the chain (seq/prev linked).
  if (s.ubiThrough >= ubiPeriodOf(block.timestamp, policy) && s.ubiThrough !== 0) return 'checkpoint claims UBI for a period not yet closed';
  if (anchor && s.ubiThrough < anchor.ubiThrough) return 'checkpoint UBI period runs backwards';
  if (s.ubi > 0n && anchor && s.ubiThrough === anchor.ubiThrough) return 'checkpoint credits UBI for no new period';
  if (s.ubi > 0n && s.ubiThrough === 0) return 'checkpoint credits UBI for no period';
  if (own?.isSubAccount && (s.ubi !== 0n || s.ubiThrough !== 0)) return 'a sub-account has no UBI share (its human claims once)';
  if (s.pooled.length) {
    const ref = refereeQuorumError(policy);
    if (ref) return `checkpoint pools sends: ${ref}`;
    if (own) {
      for (const h of s.pooled) {
        const send = own.ownBlock(h);
        if (!send || send.type !== 'send' || send.accountId !== block.accountId || send.index > s.throughIndex) return 'checkpoint pools a send that is not its own';
        if (block.timestamp < send.timestamp + policy.poolAfterMs) return 'checkpoint pools a send before its pool horizon';
        if (own.resolvedOnChain(h)) return 'checkpoint pools a send already recalled or pooled';
      }
    }
  }
  return cosignaturesError(cp, block.timestamp, policy);
}

/** The latest anchor strictly before `beforeIndex` in a held chain (chain[0] is the open). */
export function anchorBefore(chain: readonly Block[], beforeIndex: number): CheckpointAnchor | undefined {
  for (let i = Math.min(beforeIndex, chain.length) - 1; i >= 0; i--) {
    const b = chain[i]!;
    if (b.type === 'open' || b.type === 'sub-open') return { hash: b.hash, seq: 0, ubiThrough: 0 };
    if (b.type === 'checkpoint') {
      try {
        const s = checkpointFromHex(b.checkpoint).statement;
        return { hash: b.hash, seq: s.seq, ubiThrough: s.ubiThrough };
      } catch { return undefined; }
    }
  }
  return undefined;
}

/**
 * D19 (S34) on a light claim: is `send` covered by credit a cosigned anchor
 * vouched for? From the anchor (P = its pending; an open's is 0) every step
 * that RAISES the balance — a receive, a settle, anything — counts as unshown,
 * since a light verifier cannot see its source. So the send is backed iff its
 * balance after still covers P plus every rise since the anchor: what D16's
 * `isBacked` asks of a holder, with less evidence, so never more permissive.
 * `steps` = [anchor, …, send], each linked and step-checked by the caller.
 */
export function lightBackingError(steps: readonly BlockContent[], anchorPending: bigint): string | undefined {
  let unshown = anchorPending;
  for (let i = 1; i < steps.length; i++) {
    const rise = steps[i]!.balance - balanceBase(steps[i]!, steps[i - 1]!);
    if (rise > 0n) unshown += rise;
  }
  const send = steps[steps.length - 1]!;
  return send.balance >= unshown ? undefined
    : `send not backed: ${unshown - send.balance} milli-UNIT of its funding is unshown since the last checkpoint`;
}
