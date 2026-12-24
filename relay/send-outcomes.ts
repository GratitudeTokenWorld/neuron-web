/**
 * D21's referee (DECISIONS 2026-12-20 evening): this relay, as one of the k
 * checkpoint cosigners, commits to AT MOST ONE outcome per send — claim,
 * recall or pool — and persists the commitment BEFORE it signs anything that
 * depends on it. An outcome needs k of n referees, so two outcomes for one send
 * can both be signed only if 2k ≤ n (`refereeQuorumError` refuses such a
 * policy; today k = n = 2).
 *
 * - claim: a receive of the send BY ITS RECIPIENT was archived here (first
 *   sight wins) — anyone can sign a receive naming any send, and the archive
 *   stores any verified block, so a stranger's would block every recall and
 *   pool for the price of a signature (SCREENING §28);
 * - recall: the sender asked, signed, at least `recallAfterMs` after BOTH the
 *   send's own timestamp and this relay's first sight of it — a sender who
 *   back-dates a send gains nothing, the horizon runs on the referee's clock;
 * - pool: this relay listed the send in its owner's checkpoint statement.
 *
 * A tentative recall/pool that can no longer reach k (more than n − k other
 * referees answer `claim`, signed) is converted to claim, so a race between a
 * claim at one referee and a recall at another never strands both
 * (`reconcileTentative`). A recall or pool that reached a chain (`onChain`) is
 * final: the chain is the authority.
 *
 * Scale: one entry per archived send — O(archive), like the testnet archive
 * itself (§13 S34). Entries leave on a wipe and when pruning drops the send
 * (chain retention step 3).
 */
import { promises as fs } from 'fs';
import { checkpointFromHex, cosignaturesError, refereeQuorumError, type CheckpointPolicy } from '../src/engine/core/checkpoint.js';
import { decodeBlock, type Block } from '../src/engine/core/block.js';
import {
  cosignOutcome, outcomeFromHex, outcomeQuorumError, outcomeAnswerPayload, outcomeAnswerValid, recallRequestPayload, OUTCOME_RECALL, type OutcomeAnswer,
} from '../src/engine/core/send-outcome.js';
import { sign, verify } from '../src/engine/core/keys.js';
import type { Cosignature } from '../src/engine/core/checkpoint.js';
import type { EngineRowStore } from './engine-row-store.js';
import type { AttesterKey } from './identity-keys.js';
import { SEND_OUTCOMES_FILE } from './config.js';
import { durableSaver } from './persist.js';

export type OutcomeKind = 'claim' | 'recall' | 'pool';
export interface OutcomeRec {
  kind?: OutcomeKind;
  /** This relay's clock when it first archived the send. */
  seenAt?: number;
  /** When the outcome was committed here. */
  at?: number;
  /** A recall block or a checkpoint's pooled list carrying it is archived: final. */
  onChain?: boolean;
}

/** A signed recall request is honoured within this much of the relay's clock (replay bound). */
export const RECALL_REQUEST_SKEW_MS = 5 * 60_000;
/** Tentative outcomes a sweep reconciles at most (one peer query each). */
export const RECONCILE_BATCH = 64;

/** `${network}:${sendHash}` → what this referee committed to. */
const table = new Map<string, OutcomeRec>();
let version = 0;
const saver = durableSaver(SEND_OUTCOMES_FILE, () => JSON.stringify([...table.entries()]));
const key = (network: string, hash: string) => `${network}:${hash}`;

/** Bumped on every commitment: the cosigner ledger's void overlay changed (checkpoints.ts rebuilds). */
export function sendOutcomesVersion(): number { return version; }
export function outcomeOf(network: string, sendHash: string): OutcomeRec | undefined { return table.get(key(network, sendHash)); }
/** Recalled or pooled here (tentative or on chain): its receive's credit is never released by this cosigner. */
export function isVoidedHere(network: string, sendHash: string): boolean {
  const k = table.get(key(network, sendHash))?.kind;
  return k === 'recall' || k === 'pool';
}
export function sendOutcomeCount(): number { return table.size; }

function commit(network: string, hash: string, kind: OutcomeKind, now: number, onChain = false): void {
  const r = table.get(key(network, hash)) ?? {};
  if (r.kind === kind && (r.onChain || !onChain)) return;
  table.set(key(network, hash), { ...r, kind, at: r.kind === kind ? r.at : now, ...(onChain ? { onChain: true } : {}) });
  version++; saver.mark();
}

/**
 * What an archived block tells the referee (archiveEngineBlock, loadEngineBlocks);
 * `store` already holds the block's row. A claim needs the send AND its
 * recipient's receive, in either order of arrival. A recall or pool is final
 * only as the record k referees signed, on the send's OWN chain: the archive
 * keeps any verified block, and one signature must not void a stranger's
 * payment here (ARCHITECTURE §13 S46).
 */
export function noteArchivedBlock(network: string, block: Block, store: EngineRowStore, policy: CheckpointPolicy, now = Date.now()): void {
  if (block.type === 'send' && block.recipient) {
    const k = key(network, block.hash);
    const r = table.get(k);
    if (r?.seenAt === undefined) { table.set(k, { ...r, seenAt: now }); saver.mark(); }
    if (!r?.kind && store.claimedBy(network, block.hash, block.recipient)) commit(network, block.hash, 'claim', now);
  } else if (block.type === 'receive' && block.sourceHash) {
    const send = store.get(block.sourceHash);
    if (send?.network === network && send.type === 'send' && send.recipient === block.accountId
      && !table.get(key(network, block.sourceHash))?.kind) commit(network, block.sourceHash, 'claim', now);
  } else if (block.type === 'recall' && block.sourceHash) {
    if (recallIsCosigned(block, policy) && ownSend(network, block.sourceHash, block.accountId, store)) {
      commit(network, block.sourceHash, 'recall', now, true);   // k-cosigned: the chain decides
    }
  } else if (block.type === 'checkpoint') {
    for (const h of cosignedPool(block, policy)) if (ownSend(network, h, block.accountId, store)) commit(network, h, 'pool', now, true);
  }
}

/** `hash` is a send of `accountId`, or not archived here (then the k referees who signed vouch for it). */
function ownSend(network: string, hash: string, accountId: string, store: EngineRowStore): boolean {
  const row = store.get(hash);
  return !row || (row.network === network && row.type === 'send' && row.accountId === accountId);
}

function recallIsCosigned(block: Block, policy: CheckpointPolicy): boolean {
  try {
    const o = outcomeFromHex(block.outcome);
    return o.statement.network === policy.network && o.statement.sendHash === block.sourceHash
      && !outcomeQuorumError(o, block.timestamp, policy);
  } catch { return false; }
}

/** The sends a genuinely cosigned checkpoint of its author pools; none otherwise. */
function cosignedPool(block: Block, policy: CheckpointPolicy): string[] {
  try {
    const cp = checkpointFromHex(block.checkpoint);
    if (!cp.statement.pooled.length || cp.statement.network !== policy.network || cp.statement.accountId !== block.accountId) return [];
    return cosignaturesError(cp, block.timestamp, policy) ? [] : cp.statement.pooled;
  } catch { return []; }
}

/** Pool `hashes` tentatively, before this relay signs a statement listing them. Refuses any already claimed or recalled. */
export function commitPool(network: string, hashes: readonly string[], now = Date.now()): string[] {
  const out: string[] = [];
  for (const h of hashes) {
    const k = table.get(key(network, h))?.kind;
    if (k && k !== 'pool') continue;
    commit(network, h, 'pool', now);
    out.push(h);
  }
  return out;
}

export interface RecallRequest { network: string; sendHash: string; ts: number; sig: string }
export type RecallResult =
  | { ok: true; cosig: Cosignature }
  | { ok: false; status: number; error: string; eligibleAt?: number; kind?: OutcomeKind };

/**
 * The sender asks this referee to recall its send. Checked in this order, all
 * before anything is committed: policy can referee; the send is archived here
 * on this network; the request is the sender's, fresh; no other outcome is
 * committed; the horizon has passed on BOTH clocks. Committed (and persisted
 * by the caller) before the cosignature is returned; idempotent after.
 */
export function decideRecall(
  req: RecallRequest, store: EngineRowStore, policy: CheckpointPolicy, signer: AttesterKey, now = Date.now(),
): RecallResult {
  const ref = refereeQuorumError(policy);
  if (ref) return { ok: false, status: 503, error: ref };
  if (typeof req.sendHash !== 'string' || !/^[0-9a-f]{64}$/.test(req.sendHash) || !Number.isSafeInteger(req.ts) || typeof req.sig !== 'string') {
    return { ok: false, status: 400, error: 'bad request' };
  }
  const row = store.get(req.sendHash);
  if (!row || row.network !== req.network) return { ok: false, status: 404, error: 'send not archived here' };
  let send: Block;
  try { send = decodeBlock(row.block); } catch { return { ok: false, status: 404, error: 'send not archived here' }; }
  if (send.type !== 'send' || send.amount === undefined) return { ok: false, status: 400, error: 'not a send' };
  if (Math.abs(now - req.ts) > RECALL_REQUEST_SKEW_MS) return { ok: false, status: 400, error: 'request not fresh' };
  if (!verify(req.sig, recallRequestPayload(req.network, req.sendHash, req.ts), send.accountId)) {
    return { ok: false, status: 403, error: 'not signed by the sender' };
  }
  const rec = outcomeOf(req.network, req.sendHash);
  if (rec?.kind && rec.kind !== 'recall') return { ok: false, status: 409, error: `send already ${rec.kind === 'claim' ? 'claimed' : 'pooled'}`, kind: rec.kind };
  const eligibleAt = Math.max(send.timestamp, rec?.seenAt ?? now) + policy.recallAfterMs;
  if (now < eligibleAt) return { ok: false, status: 425, error: 'recall horizon not reached on this referee\'s clock', eligibleAt };
  commit(req.network, req.sendHash, 'recall', now);
  return { ok: true, cosig: cosignOutcome({ network: req.network, sendHash: req.sendHash, kind: OUTCOME_RECALL }, signer, now) };
}

/** This referee's signed answer about one send (GET /outcome). */
export function signedAnswer(network: string, sendHash: string, signer: AttesterKey, now = Date.now()): OutcomeAnswer {
  const a = { network, sendHash, kind: outcomeOf(network, sendHash)?.kind ?? 'none', at: now, signer: signer.pub } as const;
  return { ...a, sig: sign(outcomeAnswerPayload(a), signer.priv) };
}

/** A peer's answer: designated, about this send, signature over the rebuilt payload. */
export function answerValid(a: unknown, network: string, sendHash: string, policy: CheckpointPolicy): a is OutcomeAnswer {
  return outcomeAnswerValid(a, network, sendHash, policy.cosigners);
}

/**
 * Convert tentative recalls/pools that can no longer reach k to claim: more
 * than n − k OTHER referees answered `claim` (signed, designated, distinct).
 * Bounded per sweep; returns how many converted.
 */
export async function reconcileTentative(
  policy: CheckpointPolicy, self: string, ask: (network: string, sendHash: string) => Promise<unknown[]>,
  now = Date.now(), minAgeMs = 60_000,
): Promise<number> {
  const due = [...table.entries()]
    .filter(([, r]) => (r.kind === 'recall' || r.kind === 'pool') && !r.onChain && now - (r.at ?? now) >= minAgeMs)
    .slice(0, RECONCILE_BATCH);
  let converted = 0;
  for (const [k] of due) {
    const sep = k.indexOf(':');
    const network = k.slice(0, sep), sendHash = k.slice(sep + 1);
    if (network !== policy.network) continue;
    const claims = new Set<string>();
    for (const a of await ask(network, sendHash)) {
      if (answerValid(a, network, sendHash, policy) && a.signer !== self && a.kind === 'claim') claims.add(a.signer);
    }
    const r = table.get(k);
    if (!r || r.onChain || (r.kind !== 'recall' && r.kind !== 'pool')) continue;
    if (claims.size > policy.cosigners.size - policy.k) {
      table.set(k, { ...r, kind: 'claim', at: now });
      version++; saver.mark(); converted++;
      console.log(`[Outcome] ${sendHash.slice(0, 12)}… ${r.kind} → claim (${claims.size} referee(s) committed to claim)`);
    }
  }
  return converted;
}

/** Drop the entries of pruned sends (chain retention step 3). */
export function forgetSends(network: string, hashes: Iterable<string>): void {
  for (const h of hashes) if (table.delete(key(network, h))) { version++; saver.mark(); }
}

export async function loadSendOutcomes(file = SEND_OUTCOMES_FILE): Promise<void> {
  let raw: string;
  try { raw = await fs.readFile(file, 'utf8'); } catch { return; }
  try {
    const rows = JSON.parse(raw) as [string, OutcomeRec][];
    for (const [k, r] of rows) {
      if (typeof k !== 'string' || !r || typeof r !== 'object') continue;
      table.set(k, {
        ...(r.kind === 'claim' || r.kind === 'recall' || r.kind === 'pool' ? { kind: r.kind } : {}),
        ...(Number.isSafeInteger(r.seenAt) ? { seenAt: r.seenAt } : {}),
        ...(Number.isSafeInteger(r.at) ? { at: r.at } : {}),
        ...(r.onChain === true ? { onChain: true } : {}),
      });
    }
    version++;
    console.log(`[Outcome] Loaded ${table.size} send outcome(s)`);
  } catch { console.warn('[Outcome] send-outcomes file unreadable — starting empty (seenAt re-learnt from the archive at load)'); }
}

/** Persist what changed. A referee awaits this BEFORE returning a cosignature: it rejects if the commitment is not on disk. */
export function saveSendOutcomes(file = SEND_OUTCOMES_FILE): Promise<void> { return saver.save(file); }

/** Wipe (generation bump), and tests. */
export function clearSendOutcomes(): void { table.clear(); version++; saver.mark(); }
