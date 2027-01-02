/**
 * Checkpoint cosigning (chain retention step 2, ARCHITECTURE §4.6): this relay
 * states an account's balance and D16 pending credit through its head, signed
 * with its baked attester key, only as its OWN replay of the archive under the
 * full holder rules (`EngineLedger.replayPersisted`) computes them — never a
 * client-supplied value. The client gathers k such cosignatures, finds them
 * over identical statements, and writes the checkpoint block itself.
 *
 * Scale: the cosigner's ledger is a replay of this relay's WHOLE archive per
 * network — O(archive), which is O(N) exactly as the testnet archive already
 * is. At scale the cosigners must be the account's k archive holders,
 * validating O(assigned) chains against their funders' checkpoints (unbuilt,
 * §13 S34). Rebuilt only when the archive moved and at most every
 * REBUILD_MIN_MS, so one request costs at most one replay per interval
 * (amplification bound), and requests are IP-limited.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { EngineLedger } from '../src/ledger/engine-ledger.js';
import { decodeBlock, type Block } from '../src/engine/core/block.js';
import {
  anchorBefore, checkpointAskPayload, checkpointPolicyFrom, cosign, encodeStatement, MAX_PENDING_LISTED, MAX_POOLED, refereeQuorumError, type D21_DEFAULTS,
  type CheckpointAsk, type CheckpointPolicy, type Cosignature,
} from '../src/engine/core/checkpoint.js';
import { lockError } from '../src/engine/content/escrow.js';
import { dayOf } from '../src/engine/content/checker-draw.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { MAX_ATTESTATION_TTL_MS } from '../src/engine/core/attestation.js';
import type { LockWish } from '../src/engine/core/storage-lock.js';
import { verify } from '../src/engine/core/keys.js';
import { payOf } from './day-pay.js';
import { mayAsk, noteAnswered, noteUnseen, saveUnseen } from './unseen-locks.js';
import { ubiClaimOf, type PotEvents } from '../src/engine/core/ubi.js';
import {
  commitPool, decideRecall, isClosedHere, RECALL_REQUEST_SKEW_MS, saveSendOutcomes, sendOutcomesVersion, signedAnswer,
} from './send-outcomes.js';
import { noteSubCovered, saveSubCuts, signedCutOf, subCutsVersion } from './sub-cuts.js';
import { potEventsOf } from './ubi-pot.js';
import { readJsonBody } from './http-util.js';
import { bytesToBase64 } from '../src/engine/core/block-codec.js';
import { DEFAULT_NUM_SHARDS } from '../src/engine/core/partition.js';
import type { AttesterKey } from './identity-keys.js';
import { admissionPolicyFor, engineArchiveVersion, engineBlockStore, saveEngineBlocks } from './engine-blocks.js';
import type { EngineRowStore } from './engine-row-store.js';
import { networkParam } from './http-util.js';
import { FREE_TIER_BYTES } from '../src/engine/content/storage-price.js';
import {
  CHECKPOINT_IP_MAX, OUTCOME_IP_MAX, PRESENCE_IP_WINDOW_MS, checkAndRecordIp, getClientIp, ipCheckpointLog, ipOutcomeLog,
} from './rate-limit.js';
import { dlog } from './config.js';
import { forgetNetwork } from './network-keys.js';

/** At most one archive replay per network per this interval (ASSUMED: a 5 s staleness costs a client one retry). */
export const REBUILD_MIN_MS = 5_000;

interface Built { ledger: EngineLedger; version: string; at: number; pot: PotEvents }

/** ⚠ DEV ONLY: D21 clocks for a LOCAL_ONLY stack (server.ts, RECALL_AFTER_MS); production keeps D21_DEFAULTS. */
let d21Overrides: Partial<typeof D21_DEFAULTS> = {};
export function setD21Overrides(o: Partial<typeof D21_DEFAULTS>): void { d21Overrides = o; built.clear(); }

/** The policy this relay cosigns and referees under: the admission set and k, D21's clocks. */
export function relayCheckpointPolicy(network: string): CheckpointPolicy {
  return checkpointPolicyFrom(admissionPolicyFor(network), d21Overrides);
}
/** network → its replay. Two networks at most (networkParam); replaced on rebuild, so nothing accumulates. */
const built = new Map<string, Built>();

/** This relay's validated view of `network`, rebuilt when the archive moved and the interval allows. */
export function cosignerLedger(network: 'testnet' | 'mainnet', store: EngineRowStore = engineBlockStore, now = Date.now()): EngineLedger {
  return cosignerView(network, store, now).ledger;
}

/** The replay plus the UBI pot's events (ubi-pot.ts) at the same archive version. */
export function cosignerView(network: 'testnet' | 'mainnet', store: EngineRowStore = engineBlockStore, now = Date.now()): Built {
  const prior = built.get(network);
  // The referee's commitments are part of the view: a recall committed here voids its receive's credit.
  const version = `${engineArchiveVersion()}:${sendOutcomesVersion()}:${subCutsVersion()}`;
  if (prior && (prior.version === version || now - prior.at < REBUILD_MIN_MS)) return prior;
  const ledger = new EngineLedger(network, DEFAULT_NUM_SHARDS, admissionPolicyFor(network));
  ledger.setCheckpointPolicy(relayCheckpointPolicy(network));
  ledger.setVoidOverlay(h => isClosedHere(network, h, store));
  ledger.setCutOverlay(sub => signedCutOf(network, sub));   // D25: nothing past a cut signed here counts, published or not
  // S42's gate is for holders that are NOT referees: this view already voids what this relay recalled or
  // pooled (the overlay), and a receive archived here committed `claim` unless one of those came first.
  ledger.claimEvidenceRequired = false;
  const blocks: Block[] = [];
  for (const row of store.values()) {
    if (row.network !== network) continue;
    try { blocks.push(decodeBlock(row.block)); } catch { /* verified at archive time; a bad row is skipped */ }
  }
  // Chain order first: the fixpoint replay then links each chain in one pass,
  // whatever order the archive file happens to hold (amplification bound).
  blocks.sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : a.index - b.index));
  // The archive keeps any verified block: one no chain reaches is no proof of anything (S45).
  const r = ledger.replayPersisted(blocks, undefined, { restore: false });
  dlog(`[Checkpoint] replayed ${network}: ${r.applied} applied, ${r.restored} restored, ${r.failed} refused`);
  const b = { ledger, version, at: now, pot: potEventsOf(network) };
  built.set(network, b);
  return b;
}

/** Drop the replays (a wipe). */
export function clearCosignerLedgers(network?: string): void { forgetNetwork(network, built); }

export type CosignOutcome =
  | { ok: true; statement: Uint8Array; cosig: Cosignature }
  | { ok: false; status: number; error: string };

/**
 * Cosign `pub`'s chain through `through` (whose block must be `hash`) on
 * `network`, if this relay's replay holds it that far and it is the head this
 * relay archived: a checkpoint over a non-head block forks its author's chain.
 */
export function cosignCheckpoint(
  ledger: EngineLedger, store: EngineRowStore, network: string, pub: string, through: number, hash: string,
  key: AttesterKey, now = Date.now(), pot: PotEvents = { opens: new Map(), pooled: new Map(), claimers: new Map() }, wish?: LockWish,
): CosignOutcome {
  if (!/^0[23][0-9a-f]{64}$/.test(pub) || !Number.isSafeInteger(through) || through < 0 || !/^[0-9a-f]{64}$/.test(hash)) {
    return { ok: false, status: 400, error: 'bad request' };
  }
  const plain = ledger.checkpointStatement(pub, through);
  if (!plain) return { ok: false, status: 404, error: 'chain not validated here through that index (frozen, refused, or not yet archived)' };
  if (plain.throughHash !== hash) return { ok: false, status: 409, error: 'a different block is at that index here' };
  if (store.head(network, pub) > through) return { ok: false, status: 409, error: 'a later block is archived: a checkpoint goes over the head' };
  const chain = ledger.getAccountChain(pub);
  if (through !== chain[chain.length - 1]!.index) return { ok: false, status: 409, error: 'a later block is validated here: a checkpoint goes over the head' };
  const policy = ledger.checkpointPolicy;
  // D25: a sub cut off here gets no checkpoint past the cut; else, no later cut goes under this one.
  const cut = ledger.cutOffOf(pub);
  if (cut && through > cut.index) return { ok: false, status: 409, error: `this sub-account was revoked at #${cut.index}` };
  // The lock as asked: checked and written down before anything is committed for this statement.
  const before = anchorBefore(chain, through + 1)!.lock, today = dayOf(now), draft = ledger.checkpointStatement(pub, through, undefined, now, { wish })!;
  // Closed periods nobody collected yet: only a person's main chain does.
  const paid = ledger.isSubAccount(pub) ? undefined : payOf(network, pub, draft.paidThrough, [...policy.cosigners], now);
  const next = { locked: draft.locked, bytes: draft.reserved, day: today };
  if (today < before.day) return { ok: false, status: 409, error: 'the last checkpoint is of a later day' };
  const stored = chain[chain.length - 1]!.storedBytes ?? 0;
  if (stored > Math.max(next.bytes, FREE_TIER_BYTES)) return { ok: false, status: 400, error: 'reserves less than is stored' };
  const wrong = lockError(before, next, draft.balance - draft.pending + (paid?.paid ?? 0n), stored);
  if (wrong) return { ok: false, status: 409, error: wrong };
  // D21: the owner's own sends nobody claimed or recalled for poolAfterMs — pooled only under a policy that
  // can referee, and committed here (exclusive with claim and recall) before the statement is signed.
  const poolable = refereeQuorumError(policy) ? [] : ledger.ownUnclaimedSends(pub)
    .filter(b => now >= b.timestamp + policy.poolAfterMs)
    .sort((a, b) => (a.hash < b.hash ? -1 : 1)).slice(0, MAX_POOLED);
  const pooled = commitPool(network, poolable, now).sort();
  const statement = ledger.checkpointStatement(pub, through, { ...ubiClaimOf(chain, pot, policy, now), pooled }, now, { wish, paid })!;
  if (statement.pendingReceives.length > MAX_PENDING_LISTED) return { ok: false, status: 409, error: 'too many unshown receives to state' };
  // An empty lock pays for nothing, whatever is said over it.
  if (before.locked > 0n && !noteUnseen(network, pub, through, next)) return { ok: false, status: 409, error: 'asked too often over one block' };
  if (ledger.isSubAccount(pub)) noteSubCovered(network, pub, through);
  // Never past midnight: `left` is of this day, and a light verifier could not tell.
  const until = Math.min(now + MAX_ATTESTATION_TTL_MS, (today + 1) * STORAGE_EPOCH_MS - 1);
  if (until <= now) return { ok: false, status: 409, error: 'the day is ending: ask again' };
  return { ok: true, statement: encodeStatement(statement), cosig: cosign(statement, key, now, until) };
}

/** What the body of POST /checkpoint asks for, or why it is refused. */
export function readCheckpointAsk(body: Record<string, unknown>, now = Date.now()): { ask: CheckpointAsk; wish?: LockWish } | { status: number; error: string } {
  const amount = body?.locked === undefined ? undefined : typeof body.locked === 'string' && /^(0|[1-9]\d{0,30})$/.test(body.locked) ? BigInt(body.locked) : null;
  const reserved = body?.reserved === undefined ? undefined : Number.isSafeInteger(body.reserved) && (body.reserved as number) >= 0 ? body.reserved as number : null;
  const ask = {
    network: body?.network === 'mainnet' ? 'mainnet' : 'testnet', pub: String(body?.pub ?? ''), through: Number(body?.through), hash: String(body?.hash ?? ''),
    ...(reserved ? { reserved } : reserved === 0 ? { reserved } : {}), ...(typeof amount === 'bigint' ? { locked: amount } : {}), from: String(body?.from ?? ''), ts: Number(body?.ts),
  };
  if (amount === null || reserved === null || (amount === undefined) !== (reserved === undefined) || !/^[0-9a-f]{16}$/.test(ask.from)
    || !/^0[23][0-9a-f]{64}$/.test(ask.pub) || !Number.isSafeInteger(ask.through) || !/^[0-9a-f]{64}$/.test(ask.hash)) return { status: 400, error: 'bad request' };
  if (!(Math.abs(now - ask.ts) <= RECALL_REQUEST_SKEW_MS)) return { status: 400, error: 'request not fresh' };
  if (!verify(String(body?.sig ?? ''), checkpointAskPayload(ask), ask.pub)) return { status: 403, error: 'not signed by the account' };
  return { ask, ...(typeof amount === 'bigint' && typeof reserved === 'number' ? { wish: { reserved, locked: amount } } : {}) };
}

/** POST /checkpoint {network, pub, through, hash, reserved?, locked?, from, ts, sig} → { statement (base64), cosig }. */
export async function handleCheckpoint(req: IncomingMessage, res: ServerResponse, key: AttesterKey) {
  const headers = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
  const ip = getClientIp(req);
  if (!checkAndRecordIp(ipCheckpointLog, ip, CHECKPOINT_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) {
    res.writeHead(429, headers);
    res.end(JSON.stringify({ error: 'too many checkpoint requests' }));
    return;
  }
  let body: Record<string, unknown>;
  try { body = (await readJsonBody(req)) as Record<string, unknown>; } catch { res.writeHead(400, headers); res.end(JSON.stringify({ error: 'bad body' })); return; }
  const now = Date.now(), read = readCheckpointAsk(body, now);
  if (!('ask' in read)) { res.writeHead(read.status, headers); res.end(JSON.stringify({ error: read.error })); return; }
  const { network, pub, through, hash, from } = read.ask;
  const view = cosignerView(network as 'testnet' | 'mainnet');
  const out: CosignOutcome = mayAsk(network, pub, through, from, now)
    ? cosignCheckpoint(view.ledger, engineBlockStore, network, pub, through, hash, key, now, view.pot, read.wish)
    : { ok: false, status: 409, error: 'another device of this account is writing: try again in a quarter of an hour' };
  if (!out.ok) {
    console.log(`[Checkpoint] refused ${pub.slice(0, 12)}… #${through}: ${out.error}`);
    res.writeHead(out.status, headers);
    res.end(JSON.stringify({ error: out.error }));
    return;
  }
  noteAnswered(network, pub, through, from, now);
  console.log(`[Checkpoint] cosigned ${pub.slice(0, 12)}… through #${through}`);
  // What was committed for this statement must be durable before it is signed out (D21, D25, the lock), and the chain it
  // is over: having forgotten the head, this relay would sign over another block at that index.
  await Promise.all([saveEngineBlocks(), saveSendOutcomes(), saveSubCuts(), saveUnseen()]).then(() => {
    res.writeHead(200, headers);
    res.end(JSON.stringify({ statement: bytesToBase64(out.statement), cosig: out.cosig }));
  }, () => { res.writeHead(503, headers); res.end(JSON.stringify({ error: 'could not persist the referee commitment' })); });
}

/**
 * POST /recall {network, sendHash, ts, sig} → { cosig } (send-outcomes.ts →
 * decideRecall). The commitment is persisted BEFORE the cosignature leaves.
 * IP-limited with the checkpoint requests (one verify each).
 */
export async function handleRecall(req: IncomingMessage, res: ServerResponse, key: AttesterKey) {
  const headers = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
  const ip = getClientIp(req);
  if (!checkAndRecordIp(ipCheckpointLog, ip, CHECKPOINT_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) {
    res.writeHead(429, headers); res.end(JSON.stringify({ error: 'too many requests' })); return;
  }
  let body: Record<string, unknown>;
  try { body = (await readJsonBody(req)) as Record<string, unknown>; } catch { res.writeHead(400, headers); res.end(JSON.stringify({ error: 'bad body' })); return; }
  const network = body?.network === 'mainnet' ? 'mainnet' : 'testnet';
  const r = decideRecall(
    { network, sendHash: String(body?.sendHash ?? ''), ts: Number(body?.ts), sig: String(body?.sig ?? '') },
    engineBlockStore, relayCheckpointPolicy(network), key,
  );
  if (!r.ok) {
    console.log(`[Outcome] recall refused ${String(body?.sendHash ?? '').slice(0, 12)}…: ${r.error}`);
    res.writeHead(r.status, headers);
    res.end(JSON.stringify({ error: r.error, ...(r.eligibleAt ? { eligibleAt: r.eligibleAt } : {}), ...(r.kind ? { kind: r.kind } : {}) }));
    return;
  }
  try { await saveSendOutcomes(); } catch { res.writeHead(503, headers); res.end(JSON.stringify({ error: 'could not persist the referee commitment' })); return; }
  console.log(`[Outcome] recall cosigned ${String(body.sendHash).slice(0, 12)}…`);
  res.writeHead(200, headers);
  res.end(JSON.stringify({ cosig: r.cosig }));
}

/** GET /outcome?network&send → this referee's signed answer (none | claim | recall | pool), on disk before it leaves: a claim told and then forgotten could be recalled. */
export async function handleOutcome(req: IncomingMessage, res: ServerResponse, key: AttesterKey) {
  const headers = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
  if (!checkAndRecordIp(ipOutcomeLog, getClientIp(req), OUTCOME_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) {
    res.writeHead(429, headers); res.end(JSON.stringify({ error: 'too many requests' })); return;
  }
  const q = new URL(req.url ?? '', 'http://x').searchParams;
  const send = String(q.get('send') || '');
  if (!/^[0-9a-f]{64}$/.test(send)) { res.writeHead(400, headers); res.end(JSON.stringify({ error: 'bad request' })); return; }
  const answer = signedAnswer(networkParam(q), send, key);   // before the save: what it says is then part of it
  try { await saveSendOutcomes(); } catch { res.writeHead(503, headers); res.end(JSON.stringify({ error: 'could not persist the referee commitment' })); return; }
  res.writeHead(200, headers);
  res.end(JSON.stringify(answer));
}
