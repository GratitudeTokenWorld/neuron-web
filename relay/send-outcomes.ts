/**
 * D21's referee (DECISIONS 2026-12-20 evening): this relay, as one of the k
 * checkpoint cosigners, commits to AT MOST ONE outcome per send — claim,
 * recall or pool — and persists the commitment BEFORE it signs anything that
 * depends on it. An outcome needs k of n referees, so two outcomes for one send
 * can both be signed only if 2k ≤ n (`refereeQuorumError` refuses such a
 * policy; today k = 2 of n = 3).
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
 * An NFT has no recall and no pool; only its claim is noted (a transfer its
 * recipient received, or a burn), so that no device cut goes under it (sub-cuts.ts).
 *
 * A tentative recall/pool that can no longer reach k (more than n − k other
 * referees answer `claim`, signed) is converted to claim, so a race between a
 * claim at one referee and a recall at another never strands both
 * (`reconcileTentative`). A recall or pool that reached a chain (`onChain`) is
 * final: the chain is the authority.
 *
 * Scale: one entry per archived send — O(archive), like the testnet archive
 * itself (§13 S34). Entries leave on a wipe, and by `forgetFinalSends` once
 * their outcome is final on both chains, leaving one number per account: the
 * index through which every send was settled here. At or below it this relay
 * signs nothing about a send it has no entry for. Without that number a send
 * whose entry was dropped is a NEW send when gossiped again, and a recall of it
 * could be signed 360 days after a claim was. Nothing calls it yet: it belongs
 * to the step that prunes the sends.
 *
 * On disk is what changed (storage-node/journal.ts), not the whole table at every new send.
 */
import path from 'path';
import { checkpointFromHex, cosignaturesError, refereeQuorumError, type CheckpointPolicy } from '../src/engine/core/checkpoint.js';
import { decodeBlock, type Block } from '../src/engine/core/block.js';
import {
  cosignOutcome, outcomeFromHex, outcomeQuorumError, outcomeAnswerPayload, outcomeAnswerValid, recallRequestPayload, OUTCOME_RECALL, type OutcomeAnswer,
} from '../src/engine/core/send-outcome.js';
import { sign, verify } from '../src/engine/core/keys.js';
import type { Cosignature } from '../src/engine/core/checkpoint.js';
import type { EngineLedger } from '../src/ledger/engine-ledger.js';
import type { EngineRow, EngineRowStore } from './engine-row-store.js';
import type { AttesterKey } from './identity-keys.js';
import { SEND_OUTCOMES_FILE } from './config.js';
import { Journal } from '../src/storage-node/journal.js';
import { oneAtATime } from './persist.js';
import { forgetNetwork, ofNetwork } from './network-keys.js';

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
/** `${network}:${accountId}` → every send of the account up to this index is settled, its entry dropped or still here. */
const forgotten = new Map<string, number>();
let version = 0;
/** Keys whose value here the disk may not have; emptied by every save. */
const unsaved = { sends: new Set<string>(), settled: new Set<string>() };
let disk: Journal | undefined;
const key = (network: string, hash: string) => `${network}:${hash}`;

/** Bumped on every commitment: the cosigner ledger's void overlay changed (checkpoints.ts rebuilds). */
export function sendOutcomesVersion(): number { return version; }
export function outcomeOf(network: string, sendHash: string): OutcomeRec | undefined { return table.get(key(network, sendHash)); }
/** Recalled or pooled here (tentative or on chain): its receive's credit is never released by this cosigner. */
export function isVoidedHere(network: string, sendHash: string): boolean {
  const k = table.get(key(network, sendHash))?.kind;
  return k === 'recall' || k === 'pool';
}
/** The index through which `accountId`'s sends are settled and their entries dropped (−1: none). */
export function settledThrough(network: string, accountId: string): number { return forgotten.get(key(network, accountId)) ?? -1; }
/** Settled here long ago, its entry dropped: which outcome is no longer known, so nothing about it is ever signed again. */
export function isForgotten(network: string, send: Pick<EngineRow, 'hash' | 'accountId' | 'index'>): boolean {
  return !table.has(key(network, send.hash)) && send.index <= settledThrough(network, send.accountId);
}
/**
 * May this relay's cosigner still release a credit from `sendHash`? Not when
 * recalled or pooled here, nor when forgotten: a claim that was final needs no
 * release (D27, `isBaked` comes first), and a recall's own record may be gone.
 */
export function isClosedHere(network: string, sendHash: string, store: EngineRowStore): boolean {
  if (isVoidedHere(network, sendHash)) return true;
  const row = store.byHash(network, sendHash);
  return !!row && row.type === 'send' && isForgotten(network, row);
}
export function sendOutcomeCount(): number { return table.size; }

function commit(network: string, hash: string, kind: OutcomeKind, now: number, onChain = false): void {
  const r = table.get(key(network, hash)) ?? {};
  if (r.kind === kind && (r.onChain || !onChain)) return;
  table.set(key(network, hash), { ...r, kind, at: r.kind === kind ? r.at : now, ...(onChain ? { onChain: true } : {}) });
  version++; unsaved.sends.add(key(network, hash));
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
    if (isForgotten(network, block)) return;   // seen again, not first seen
    const k = key(network, block.hash);
    const r = table.get(k);
    if (r?.seenAt === undefined) { table.set(k, { ...r, seenAt: now }); unsaved.sends.add(k); }
    if (!r?.kind && store.claimedBy(network, block.hash, block.recipient)) commit(network, block.hash, 'claim', now);
  } else if (block.type === 'receive' && block.sourceHash) {
    const send = store.byHash(network, block.sourceHash);
    if (send?.type === 'send' && send.recipient === block.accountId && !isForgotten(network, send)
      && !table.get(key(network, block.sourceHash))?.kind) commit(network, block.sourceHash, 'claim', now);
  } else if (block.type === 'nft-send' && block.recipient) {
    if (!isForgotten(network, block) && store.claimedBy(network, block.hash, block.recipient)) commit(network, block.hash, 'claim', now);
  } else if (block.type === 'nft-receive' && block.sourceHash) {
    const send = store.byHash(network, block.sourceHash);
    if (send?.type === 'nft-send' && send.recipient === block.accountId && !isForgotten(network, send)) {
      commit(network, block.sourceHash, 'claim', now);
    }
  } else if (block.type === 'nft-burn') {
    if (!isForgotten(network, block)) commit(network, block.hash, 'claim', now);   // someone may have relied on it being gone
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
  const row = store.byHash(network, hash);
  return !row || (row.type === 'send' && row.accountId === accountId);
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

/** Pool `sends` tentatively, before this relay signs a statement listing them. Refuses any already claimed, recalled or forgotten. */
export function commitPool(network: string, sends: readonly Pick<EngineRow, 'hash' | 'accountId' | 'index'>[], now = Date.now()): string[] {
  const out: string[] = [];
  for (const s of sends) {
    const k = table.get(key(network, s.hash))?.kind;
    if ((k && k !== 'pool') || isForgotten(network, s)) continue;
    commit(network, s.hash, 'pool', now);
    out.push(s.hash);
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
  const row = store.byHash(req.network, req.sendHash);
  if (!row) return { ok: false, status: 404, error: 'send not archived here' };
  let send: Block;
  try { send = decodeBlock(row.block); } catch { return { ok: false, status: 404, error: 'send not archived here' }; }
  if (send.type !== 'send' || send.amount === undefined) return { ok: false, status: 400, error: 'not a send' };
  if (Math.abs(now - req.ts) > RECALL_REQUEST_SKEW_MS) return { ok: false, status: 400, error: 'request not fresh' };
  if (!verify(req.sig, recallRequestPayload(req.network, req.sendHash, req.ts), send.accountId)) {
    return { ok: false, status: 403, error: 'not signed by the sender' };
  }
  if (isForgotten(req.network, send)) return { ok: false, status: 409, error: 'send already settled' };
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
      version++; unsaved.sends.add(k); converted++;
      console.log(`[Outcome] ${sendHash.slice(0, 12)}… ${r.kind} → claim (${claims.size} referee(s) committed to claim)`);
    }
  }
  return converted;
}

/**
 * Drop the entries of `accountId`'s sends up to the first one that is not
 * final, and at most through `upTo`; returns how many. Final = claimed and made
 * final by the recipient's own checkpoint, or recalled or pooled by a cosigned
 * record on the sender's chain — in `ledger`, this relay's own replay, whose
 * chain is contiguous: a send this relay missed can never fall under the number.
 */
export function forgetFinalSends(network: string, accountId: string, ledger: EngineLedger, upTo = Infinity): number {
  let through = settledThrough(network, accountId), dropped = 0;
  let nfts: string[] = [];   // no outcome to wait for: the index alone keeps a cut from going under them
  for (const b of ledger.getAccountChain(accountId)) {
    if ((b.type === 'nft-send' || b.type === 'nft-burn') && b.index > through && b.index <= upTo) nfts.push(b.hash);
    if (b.type !== 'send' || b.index <= through || b.index > upTo) continue;
    const r = outcomeOf(network, b.hash);
    const final = r?.kind === 'claim' ? ledger.isClaimFinal(b.hash) : !!r?.onChain && ledger.sendResolution(b.hash) === r.kind;
    if (!final) break;
    for (const h of [b.hash, ...nfts]) { table.delete(key(network, h)); unsaved.sends.add(key(network, h)); }
    nfts = [];
    through = b.index;
    dropped++;
  }
  if (dropped) { forgotten.set(key(network, accountId), through); version++; unsaved.settled.add(key(network, accountId)); }
  return dropped;
}

/** May this stand in the file? A kind or time that means nothing here stops the load: read as less, a claim could be signed beside a recall. */
function validOnDisk(tableName: string, _key: string, v: unknown): boolean {
  if (tableName === 'settled') return Number.isSafeInteger(v);
  if (tableName !== 'sends' || !v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<keyof OutcomeRec, unknown>, time = (t: unknown) => t === undefined || Number.isSafeInteger(t);
  return [undefined, 'claim', 'recall', 'pool'].includes(r.kind as OutcomeKind | undefined) && time(r.seenAt) && time(r.at)
    && (r.onChain === undefined || r.onChain === true);
}
const openDisk = (): Journal => (disk ??= Journal.open(path.dirname(SEND_OUTCOMES_FILE), path.basename(SEND_OUTCOMES_FILE, '.json'), validOnDisk, { log: m => console.error(`[Outcome] ${m}`) }));
function closeDisk(): void { try { disk?.close(); } catch { /* already given up */ } finally { disk = undefined; } }

/** Unreadable = refuse to start: starting empty forgets every recall and pool signed, and a claim could then be signed too. */
export async function loadSendOutcomes(): Promise<void> {
  closeDisk();
  const from = openDisk();   // wholly valid, or it threw
  for (const [k, r] of from.entries('sends')) table.set(k, r as OutcomeRec);
  for (const [k, n] of from.entries('settled')) forgotten.set(k, n as number);
  unsaved.sends.clear(); unsaved.settled.clear();
  version++;
  console.log(`[Outcome] Loaded ${table.size} send outcome(s)`);
}

/** Persist what changed. A referee awaits this BEFORE returning a cosignature: it rejects if the commitment is not on disk. */
export const saveSendOutcomes = oneAtATime(async () => {
  const sends = [...unsaved.sends], settled = [...unsaved.settled];
  if (!sends.length && !settled.length) return;
  unsaved.sends.clear(); unsaved.settled.clear();
  try {
    const to = openDisk();
    // In one turn, so one flush: an entry is never gone from disk without the number that replaces it.
    await Promise.all([...sends.map(k => to.put('sends', k, table.get(k))), ...settled.map(k => to.put('settled', k, forgotten.get(k)))]);
  } catch (e) {
    for (const k of sends) unsaved.sends.add(k);
    for (const k of settled) unsaved.settled.add(k);
    closeDisk();   // a journal is done after one failed write: the next save opens it again
    throw e;
  }
});

/** Wipe (generation bump), and tests. */
export function clearSendOutcomes(network?: string): void {
  for (const [m, gone] of [[table, unsaved.sends], [forgotten, unsaved.settled]] as const) {
    for (const k of m.keys()) if (network === undefined || ofNetwork(k, network)) gone.add(k);
  }
  forgetNetwork(network, table, forgotten);
  version++;
}
