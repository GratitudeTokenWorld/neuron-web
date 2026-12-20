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
import { cosign, encodeStatement, type Cosignature } from '../src/engine/core/checkpoint.js';
import { bytesToBase64 } from '../src/engine/core/block-codec.js';
import { DEFAULT_NUM_SHARDS } from '../src/engine/core/partition.js';
import type { AttesterKey } from './identity-keys.js';
import { admissionPolicyFor, engineArchiveVersion, engineBlockStore } from './engine-blocks.js';
import type { EngineRowStore } from './engine-row-store.js';
import { networkParam } from './http-util.js';
import { CHECKPOINT_IP_MAX, PRESENCE_IP_WINDOW_MS, checkAndRecordIp, getClientIp, ipCheckpointLog } from './rate-limit.js';
import { dlog } from './config.js';

/** At most one archive replay per network per this interval (ASSUMED: a 5 s staleness costs a client one retry). */
export const REBUILD_MIN_MS = 5_000;

interface Built { ledger: EngineLedger; version: number; at: number }
/** network → its replay. Two networks at most (networkParam); replaced on rebuild, so nothing accumulates. */
const built = new Map<string, Built>();

/** This relay's validated view of `network`, rebuilt when the archive moved and the interval allows. */
export function cosignerLedger(network: 'testnet' | 'mainnet', store: EngineRowStore = engineBlockStore, now = Date.now()): EngineLedger {
  const prior = built.get(network);
  const version = engineArchiveVersion();
  if (prior && (prior.version === version || now - prior.at < REBUILD_MIN_MS)) return prior.ledger;
  const ledger = new EngineLedger(network, DEFAULT_NUM_SHARDS, admissionPolicyFor(network));
  const blocks: Block[] = [];
  for (const row of store.values()) {
    if (row.network !== network) continue;
    try { blocks.push(decodeBlock(row.block)); } catch { /* verified at archive time; a bad row is skipped */ }
  }
  // Chain order first: the fixpoint replay then links each chain in one pass,
  // whatever order the archive file happens to hold (amplification bound).
  blocks.sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : a.index - b.index));
  const r = ledger.replayPersisted(blocks);
  dlog(`[Checkpoint] replayed ${network}: ${r.applied} applied, ${r.restored} restored, ${r.failed} refused`);
  built.set(network, { ledger, version, at: now });
  return ledger;
}

/** Drop the replays (a wipe). */
export function clearCosignerLedgers(): void { built.clear(); }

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
  key: AttesterKey, now = Date.now(),
): CosignOutcome {
  if (!/^0[23][0-9a-f]{64}$/.test(pub) || !Number.isSafeInteger(through) || through < 0 || !/^[0-9a-f]{64}$/.test(hash)) {
    return { ok: false, status: 400, error: 'bad request' };
  }
  const statement = ledger.checkpointStatement(pub, through);
  if (!statement) return { ok: false, status: 404, error: 'chain not validated here through that index (frozen, refused, or not yet archived)' };
  if (statement.throughHash !== hash) return { ok: false, status: 409, error: 'a different block is at that index here' };
  if (store.head(network, pub) > through) return { ok: false, status: 409, error: 'a later block is archived: a checkpoint goes over the head' };
  return { ok: true, statement: encodeStatement(statement), cosig: cosign(statement, key, now) };
}

/** GET /checkpoint?network&pub&through&hash → { statement (base64), cosig }. */
export function handleCheckpoint(req: IncomingMessage, res: ServerResponse, key: AttesterKey) {
  const headers = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
  const ip = getClientIp(req);
  if (!checkAndRecordIp(ipCheckpointLog, ip, CHECKPOINT_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) {
    res.writeHead(429, headers);
    res.end(JSON.stringify({ error: 'too many checkpoint requests' }));
    return;
  }
  const q = new URL(req.url ?? '', 'http://x').searchParams;
  const network = networkParam(q) as 'testnet' | 'mainnet';
  const pub = String(q.get('pub') || '');
  const through = Number(q.get('through'));
  const hash = String(q.get('hash') || '');
  const out = cosignCheckpoint(cosignerLedger(network), engineBlockStore, network, pub, through, hash, key);
  if (!out.ok) {
    console.log(`[Checkpoint] refused ${pub.slice(0, 12)}… #${q.get('through')}: ${out.error}`);
    res.writeHead(out.status, headers);
    res.end(JSON.stringify({ error: out.error }));
    return;
  }
  console.log(`[Checkpoint] cosigned ${pub.slice(0, 12)}… through #${through}`);
  res.writeHead(200, headers);
  res.end(JSON.stringify({ statement: bytesToBase64(out.statement), cosig: out.cosig }));
}
