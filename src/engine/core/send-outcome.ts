import { Reader, Writer, fail, BlockCodecError } from './block-codec.js';
import { sign, verify } from './keys.js';
import { bytesToHex, hexToBytes, type Hex } from './hash.js';
import { MAX_ATTESTATION_TTL_MS } from './attestation.js';
import { balanceBase } from './chain-step.js';
import { MAX_COSIGS, quorumError, refereeQuorumError, type CheckpointPolicy, type Cosignature, type OwnChainView } from './checkpoint.js';
import type { BlockContent } from './block.js';

/**
 * D21 (DECISIONS 2026-12-20 evening): a send waits until it is claimed; its
 * sender may RECALL it once `recallAfterMs` (360 days) has passed. A send is
 * claimed on the recipient's chain and recalled on the sender's, so nothing
 * in either chain alone can make the two exclusive: the checkpoint cosigners
 * referee it. Each signs at most one outcome per send (relay/send-outcomes.ts,
 * persisted before the signature leaves), and an outcome needs k of n with
 * 2k > n, so two outcomes can never both be signed (`refereeQuorumError`).
 *
 * The recall is a `recall` block on the SENDER's chain naming its own send
 * (`sourceHash`), crediting `amount` back, and carrying the referees' record:
 *
 *   statement = u8 version (1) | str network | sendHash 32 | u8 kind (1 = recall)
 *   record    = statement | uv n (1..8) | n × (signer 33 | uv issuedAt | uv expiresAt | sig 64), ascending
 *   signed    = str "neuron-outcome-v1" | uv len | statement | uv issuedAt | uv expiresAt | signer 33
 *
 * Its rule is deterministic in the sender's own chain and the static policy
 * (CLAUDE.md: never a node's D16 view): the send is on this chain before it,
 * not already recalled or pooled here, the amount matches, and the recall is
 * dated ≥ the send's timestamp + recallAfterMs — both the SENDER's timestamps
 * (T3) — inside every referee's window. A referee additionally signs only once
 * its OWN clock is that far past the send's first sight here, so a send
 * back-dated by its author cannot shorten the wait (relay/send-outcomes.ts).
 *
 * A receive of a recalled (or pooled) send is never refused — mid-chain that
 * would truncate the recipient — but its credit stays pending forever (D16;
 * ledger/engine/pending-credits.ts).
 */

export const OUTCOME_VERSION = 1;
const DOMAIN = 'neuron-outcome-v1';
const MAX_NETWORK_BYTES = 32;
export const OUTCOME_RECALL = 1;

export interface OutcomeStatement { network: string; sendHash: Hex; kind: typeof OUTCOME_RECALL }
export interface OutcomeRecord { statement: OutcomeStatement; cosigs: Cosignature[] }

function writeStatement(w: Writer, s: OutcomeStatement) {
  w.u8(OUTCOME_VERSION);
  if (typeof s.network !== 'string' || new TextEncoder().encode(s.network).length > MAX_NETWORK_BYTES) fail('outcome.network must be a short string');
  w.str(s.network, 'outcome.network');
  w.hex(s.sendHash, 32, 'outcome.sendHash');
  if (s.kind !== OUTCOME_RECALL) fail('outcome.kind must be recall');
  w.u8(s.kind);
}

function readStatement(r: Reader): OutcomeStatement {
  const v = r.u8('outcome.version');
  if (v !== OUTCOME_VERSION) fail(`unknown outcome version ${v}`);
  const network = r.str('outcome.network');
  if (new TextEncoder().encode(network).length > MAX_NETWORK_BYTES) fail('outcome.network too long');
  const sendHash = r.hex(32, 'outcome.sendHash');
  const kind = r.u8('outcome.kind');
  if (kind !== OUTCOME_RECALL) fail(`unknown outcome kind ${kind}`);
  return { network, sendHash, kind };
}

export function encodeOutcomeStatement(s: OutcomeStatement): Uint8Array {
  const w = new Writer();
  writeStatement(w, s);
  return w.done();
}

export function decodeOutcomeStatement(bytes: Uint8Array): OutcomeStatement {
  const r = new Reader(bytes);
  const s = readStatement(r);
  if (r.pos !== bytes.length) fail('outcome statement: trailing bytes');
  return s;
}

export function encodeOutcome(o: OutcomeRecord): Uint8Array {
  const w = new Writer();
  writeStatement(w, o.statement);
  if (!Array.isArray(o.cosigs) || o.cosigs.length < 1 || o.cosigs.length > MAX_COSIGS) fail(`an outcome carries 1..${MAX_COSIGS} cosignatures`);
  const sorted = [...o.cosigs].sort((a, b) => (a.signer < b.signer ? -1 : a.signer > b.signer ? 1 : 0));
  w.uv(sorted.length, 'outcome.cosigs');
  let prev: string | undefined;
  for (const cs of sorted) {
    if (prev !== undefined && !(prev < cs.signer)) fail('outcome: a signer cosigns twice');
    prev = cs.signer;
    w.hex(cs.signer, 33, 'cosig.signer');
    w.uv(cs.issuedAt, 'cosig.issuedAt');
    w.uv(cs.expiresAt, 'cosig.expiresAt');
    w.hex(cs.sig, 64, 'cosig.sig');
  }
  return w.done();
}

/** Strict: exactly what {@link encodeOutcome} writes (the record is hashed into the recall block). */
export function decodeOutcome(bytes: Uint8Array): OutcomeRecord {
  const r = new Reader(bytes);
  const statement = readStatement(r);
  const n = r.uv('outcome.cosigs');
  if (n < 1 || n > MAX_COSIGS) fail(`an outcome carries 1..${MAX_COSIGS} cosignatures, not ${n}`);
  const cosigs: Cosignature[] = [];
  let prev: string | undefined;
  for (let i = 0; i < n; i++) {
    const signer = r.hex(33, 'cosig.signer');
    if (prev !== undefined && !(prev < signer)) fail('outcome: cosignatures not strictly ascending by signer');
    prev = signer;
    cosigs.push({ signer, issuedAt: r.uv('cosig.issuedAt'), expiresAt: r.uv('cosig.expiresAt'), sig: r.hex(64, 'cosig.sig') });
  }
  if (r.pos !== bytes.length) fail(`outcome: ${bytes.length - r.pos} trailing byte(s)`);
  return { statement, cosigs };
}

export function outcomeFromHex(hex: unknown): OutcomeRecord {
  if (typeof hex !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(hex)) throw new BlockCodecError('outcome must be lowercase hex');
  return decodeOutcome(hexToBytes(hex));
}

export function outcomeToHex(o: OutcomeRecord): Hex { return bytesToHex(encodeOutcome(o)); }

export function outcomeMessage(statement: Uint8Array, issuedAt: number, expiresAt: number, signer: Hex): Uint8Array {
  const w = new Writer();
  w.str(DOMAIN, 'domain');
  w.uv(statement.length, 'statement');
  w.bytes(statement);
  w.uv(issuedAt, 'issuedAt');
  w.uv(expiresAt, 'expiresAt');
  w.hex(signer, 33, 'signer');
  return w.done();
}

export function cosignOutcome(s: OutcomeStatement, signer: { pub: Hex; priv: Hex }, issuedAt: number, expiresAt = issuedAt + MAX_ATTESTATION_TTL_MS): Cosignature {
  return { signer: signer.pub, issuedAt, expiresAt, sig: sign(outcomeMessage(encodeOutcomeStatement(s), issuedAt, expiresAt, signer.pub), signer.priv) };
}

/** k distinct referees over this outcome, in window at `at`, under a policy whose k makes outcomes exclusive. */
export function outcomeQuorumError(o: OutcomeRecord, at: number, policy: CheckpointPolicy): string | undefined {
  const ref = refereeQuorumError(policy);
  if (ref) return ref;
  const stmt = encodeOutcomeStatement(o.statement);
  return quorumError(o.cosigs, at, policy, cs => outcomeMessage(stmt, cs.issuedAt, cs.expiresAt, cs.signer), 'recall');
}

/**
 * Is `block` a valid recall over `parent`, given the account's OWN chain?
 * Deterministic in the chain and the static policy.
 */
export function recallBlockError(block: BlockContent, parent: BlockContent, own: OwnChainView, policy: CheckpointPolicy): string | undefined {
  if (block.type !== 'recall') return 'not a recall block';
  if (typeof block.amount !== 'bigint' || block.amount <= 0n || !block.sourceHash) return 'recall needs its send and amount';
  const send = own.ownBlock(block.sourceHash);
  if (!send || send.type !== 'send' || send.accountId !== block.accountId || send.index >= block.index) return 'recall names no earlier send of this chain';
  if (send.amount !== block.amount) return 'recall amount is not the send\'s';
  if (block.balance !== balanceBase(block, parent) + block.amount) return 'recall balance inconsistent';
  if (block.timestamp < send.timestamp + policy.recallAfterMs) return 'recall before the send\'s recall horizon';
  if (own.resolvedOnChain(block.sourceHash)) return 'send already recalled or pooled';
  let o: OutcomeRecord;
  try { o = outcomeFromHex(block.outcome); } catch (e) { return `recall: ${(e as Error).message}`; }
  if (o.statement.network !== policy.network) return 'recall outcome is for another network';
  if (o.statement.sendHash !== block.sourceHash || o.statement.kind !== OUTCOME_RECALL) return 'recall outcome is for another send';
  return outcomeQuorumError(o, block.timestamp, policy);
}

/** The signed message a sender sends a referee to ask for a recall (relay/send-outcomes.ts). */
export function recallRequestPayload(network: string, sendHash: Hex, ts: number): string {
  return ['neuron-recall-request-v1', network, sendHash, ts].join('\n');
}

/** The signed answer a referee gives about a send (GET /outcome): what it has committed to, if anything. */
export interface OutcomeAnswer {
  network: string;
  sendHash: Hex;
  /** 'claim': a receive of it is archived here and this referee will sign no recall or pool. */
  kind: 'none' | 'claim' | 'recall' | 'pool';
  /** The referee's clock. */
  at: number;
  signer: Hex;
  sig: Hex;
}

export function outcomeAnswerPayload(a: Omit<OutcomeAnswer, 'sig'>): string {
  return ['neuron-outcome-answer-v1', a.network, a.sendHash, a.kind, a.at, a.signer].join('\n');
}

/** A referee's answer: designated, about this send, signature over the REBUILT payload. */
export function outcomeAnswerValid(a: unknown, network: string, sendHash: Hex, cosigners: ReadonlySet<Hex>): a is OutcomeAnswer {
  if (!a || typeof a !== 'object') return false;
  const x = a as OutcomeAnswer;
  if (x.network !== network || x.sendHash !== sendHash || !['none', 'claim', 'recall', 'pool'].includes(x.kind)) return false;
  if (typeof x.signer !== 'string' || !cosigners.has(x.signer) || !Number.isSafeInteger(x.at) || typeof x.sig !== 'string') return false;
  return verify(x.sig, outcomeAnswerPayload({ network, sendHash, kind: x.kind, at: x.at, signer: x.signer }), x.signer);
}
