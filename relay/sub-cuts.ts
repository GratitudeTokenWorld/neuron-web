/**
 * D25's referee (engine/core/sub-cut.ts, ARCHITECTURE §10.7): where this
 * checkpoint cosigner lets a main cut its sub-account. It remembers, per sub,
 *  - `covered`: the highest index of the sub's chain it has cosigned a
 *    checkpoint through, and
 *  - `cut`: the lowest cut it has signed,
 * and persists either BEFORE the signature that depends on it leaves. It
 * signs a cut only at or above `covered` and every payment and NFT of the sub it
 * has seen claimed (a burn counts), and once it signed one, counts nothing past it (EngineLedger →
 * setCutOverlay) and cosigns no checkpoint past it. So a sub's cosigned
 * checkpoint, and a payment baked into a payee's, are never cut under: either
 * needs k of n, the cut needs k of n, and with 2k > n they share a referee.
 *
 * Scale: one entry per sub-account checkpointed or cut here — O(archive), like
 * the outcome table; at most MAX_SUBS_PER_PARENT per human. Leaves on a wipe.
 */
import { promises as fs } from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import { refereeQuorumError, type CheckpointPolicy, type Cosignature } from '../src/engine/core/checkpoint.js';
import { cosignSubCut, subCutRequestPayload, type SubCutStatement } from '../src/engine/core/sub-cut.js';
import { decodeBlock } from '../src/engine/core/block.js';
import { verify } from '../src/engine/core/keys.js';
import type { EngineRowStore } from './engine-row-store.js';
import type { AttesterKey } from './identity-keys.js';
import { engineBlockStore } from './engine-blocks.js';
import { SUB_CUTS_FILE } from './config.js';
import { durableSaver } from './persist.js';
import { outcomeOf, RECALL_REQUEST_SKEW_MS, settledThrough } from './send-outcomes.js';
import { readJsonBody } from './http-util.js';
import { CHECKPOINT_IP_MAX, PRESENCE_IP_WINDOW_MS, checkAndRecordIp, getClientIp, ipCheckpointLog } from './rate-limit.js';
import { forgetNetwork } from './network-keys.js';

interface SubRec { covered?: number; cut?: { index: number; hash: string } }

/** `${network}:${sub}` → what this referee committed to about it. */
const table = new Map<string, SubRec>();
let version = 0;
const saver = durableSaver(SUB_CUTS_FILE, () => JSON.stringify([...table.entries()]));
const key = (network: string, sub: string) => `${network}:${sub}`;

/** Bumped on every cut: the cosigner ledger's overlay changed (checkpoints.ts rebuilds). */
export function subCutsVersion(): number { return version; }
export function signedCutOf(network: string, sub: string): { index: number; hash: string } | undefined { return table.get(key(network, sub))?.cut; }

/** This referee is about to cosign `sub`'s chain through `through`: no later cut may go under it. */
export function noteSubCovered(network: string, sub: string, through: number): void {
  const r = table.get(key(network, sub)) ?? {};
  if ((r.covered ?? -1) >= through) return;
  table.set(key(network, sub), { ...r, covered: through });
  saver.mark();
}

export type CutRequest = SubCutStatement & { ts: number; sig: string };
export type CutResult =
  | { ok: true; cosig: Cosignature }
  | { ok: false; status: number; error: string; floor?: number };

/**
 * The main asks this referee to sign a cut of its sub. Checked in this order,
 * all before anything is committed: policy can referee; the request is the
 * main's, fresh; the sub is that main's and the cut block is archived on its
 * chain; nothing already final lies above the cut. Persisted by the caller
 * before the signature is returned; re-asking re-signs, and a higher cut than
 * one signed before is fine (this referee keeps counting only to the lowest).
 */
export function decideSubCut(
  req: CutRequest, store: EngineRowStore, policy: CheckpointPolicy, signer: AttesterKey, now = Date.now(),
): CutResult {
  const ref = refereeQuorumError(policy);
  if (ref) return { ok: false, status: 503, error: ref };
  const isPub = (p: unknown) => typeof p === 'string' && /^0[23][0-9a-f]{64}$/.test(p);
  if (!isPub(req.main) || !isPub(req.sub) || !/^[0-9a-f]{64}$/.test(req.cutHash)
    || !Number.isSafeInteger(req.cutIndex) || req.cutIndex < 0 || !Number.isSafeInteger(req.ts)) {
    return { ok: false, status: 400, error: 'bad request' };
  }
  if (Math.abs(now - req.ts) > RECALL_REQUEST_SKEW_MS) return { ok: false, status: 400, error: 'request not fresh' };
  const statement: SubCutStatement = { network: req.network, main: req.main, sub: req.sub, cutIndex: req.cutIndex, cutHash: req.cutHash };
  if (!verify(req.sig, subCutRequestPayload(statement, req.ts), req.main)) return { ok: false, status: 403, error: 'not signed by the main account' };
  const rows = store.chain(req.network, req.sub);
  const isItsMain = rows.some(r => {
    if (r.index !== 0 || r.type !== 'sub-open') return false;
    try { return decodeBlock(r.block).parent === req.main; } catch { return false; }
  });
  if (!isItsMain) return { ok: false, status: 404, error: 'not a sub-account of this account here' };
  if (!rows.some(r => r.index === req.cutIndex && r.hash === req.cutHash)) return { ok: false, status: 404, error: 'the cut block is not archived here' };
  const rec = table.get(key(req.network, req.sub)) ?? {};
  // What this referee may already have vouched for: a checkpoint of the sub, or a claimed payment a payee's
  // checkpoint may have made final (or did, and its entry is gone: settledThrough). Past a cut signed before, a claim was never counted here.
  let floor = Math.max(rec.covered ?? -1, settledThrough(req.network, req.sub));
  for (const r of rows) {
    if ((r.type === 'send' || r.type === 'nft-send' || r.type === 'nft-burn') && r.index > floor && r.index <= (rec.cut?.index ?? Infinity)
      && outcomeOf(req.network, r.hash)?.kind === 'claim') floor = r.index;
  }
  // A checkpoint this referee signed and that is on the chain: closes may have paid days from the lock it filled, out of a balance a cut under it would hand to the main again.
  if (rec.covered !== undefined && rows.some(r => r.index === rec.covered! + 1 && r.type === 'checkpoint')) floor = Math.max(floor, rec.covered + 1);
  if (req.cutIndex < floor) return { ok: false, status: 409, error: `the sub-account is checkpointed, or paid or passed an NFT to someone, through #${floor}`, floor };
  if (!rec.cut || req.cutIndex < rec.cut.index) {
    table.set(key(req.network, req.sub), { ...rec, cut: { index: req.cutIndex, hash: req.cutHash } });
    version++;
    saver.mark();
  }
  return { ok: true, cosig: cosignSubCut(statement, signer, now) };
}

/** POST /sub-cut {network, main, sub, cutIndex, cutHash, ts, sig} → { cosig }. IP-limited with the checkpoint requests. */
export async function handleSubCut(req: IncomingMessage, res: ServerResponse, signer: AttesterKey, policyOf: (network: string) => CheckpointPolicy) {
  const answer = (status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(body));
  };
  if (!checkAndRecordIp(ipCheckpointLog, getClientIp(req), CHECKPOINT_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) return answer(429, { error: 'too many requests' });
  let body: Record<string, unknown>;
  try { body = (await readJsonBody(req)) as Record<string, unknown>; } catch { return answer(400, { error: 'bad body' }); }
  const network = body?.network === 'mainnet' ? 'mainnet' : 'testnet';
  const r = decideSubCut({
    network, main: String(body?.main ?? ''), sub: String(body?.sub ?? ''), cutIndex: Number(body?.cutIndex),
    cutHash: String(body?.cutHash ?? ''), ts: Number(body?.ts), sig: String(body?.sig ?? ''),
  }, engineBlockStore, policyOf(network), signer);
  if (!r.ok) {
    console.log(`[SubCut] refused ${String(body?.sub ?? '').slice(0, 12)}…: ${r.error}`);
    return answer(r.status, { error: r.error, ...(r.floor !== undefined ? { floor: r.floor } : {}) });
  }
  try { await saveSubCuts(); } catch { return answer(503, { error: 'could not persist the referee commitment' }); }
  console.log(`[SubCut] cosigned ${String(body.sub).slice(0, 12)}… at #${String(body.cutIndex)}`);
  answer(200, { cosig: r.cosig });
}

export async function loadSubCuts(file = SUB_CUTS_FILE): Promise<void> {
  let raw: string;
  try { raw = await fs.readFile(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  for (const [k, r] of JSON.parse(raw) as [string, SubRec][]) {   // unreadable = refuse to start: guessing could sign a cut under a checkpoint
    table.set(k, {
      ...(Number.isSafeInteger(r.covered) ? { covered: r.covered } : {}),
      ...(r.cut && Number.isSafeInteger(r.cut.index) && typeof r.cut.hash === 'string' ? { cut: { index: r.cut.index, hash: r.cut.hash } } : {}),
    });
  }
  version++;
}

/** Resolves once every commitment made so far is on disk; rejects if it could not be. */
export function saveSubCuts(file = SUB_CUTS_FILE): Promise<void> { return saver.save(file); }

/** Wipe (generation bump), and tests. */
export function clearSubCuts(network?: string): void { forgetNetwork(network, table); version++; saver.mark(); }
