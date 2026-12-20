/**
 * The sender's side of D21 (DECISIONS 2026-12-20 evening): ask every referee
 * (the checkpoint cosigners) to recall an unclaimed send past its horizon,
 * gather the cosignatures, and write the recall block — and the recipient's
 * side: before claiming a send old enough to have been recalled, ask the
 * referees, so a claim never lands on a send whose credit would stay pending
 * forever. Every answer is verified; a relay can only withhold.
 */
import type { Block } from '../../engine/core/block';
import type { SignerKeys } from '../../ledger/engine/types';
import type { EngineLedger } from '../../ledger/engine-ledger';
import { sign } from '../../engine/core/keys';
import type { CheckpointPolicy, Cosignature } from '../../engine/core/checkpoint';
import {
  outcomeAnswerValid, outcomeQuorumError, recallRequestPayload, OUTCOME_RECALL, type OutcomeAnswer, type OutcomeRecord,
} from '../../engine/core/send-outcome';

export interface RecallAttempt { block?: Block; error?: string; eligibleAt?: number; claimed?: boolean }

/** When the sender may first recall `send` by the chain's rule (the referees may add their own first sight). */
export function recallableAt(send: Pick<Block, 'timestamp'>, policy: Pick<CheckpointPolicy, 'recallAfterMs'>): number {
  return send.timestamp + policy.recallAfterMs;
}

export async function recallSend(
  ledger: Pick<EngineLedger, 'network' | 'checkpointPolicy' | 'createRecall'>, bases: readonly string[],
  pub: string, send: Block, keys: SignerKeys, now = Date.now(),
  fetchFn: typeof fetch = (...a) => fetch(...a), timeoutMs = 8_000,
): Promise<RecallAttempt> {
  const network = ledger.network;
  const payload = { network, sendHash: send.hash, ts: now, sig: sign(recallRequestPayload(network, send.hash, now), keys.priv) };
  const answers = await Promise.allSettled(bases.map(async (base) => {
    const res = await fetchFn(`${base}/recall`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.json().catch(() => ({})) as { cosig?: Cosignature; error?: string; eligibleAt?: number; kind?: string };
    return { ok: res.ok, ...body };
  }));
  const cosigs = new Map<string, Cosignature>();
  let eligibleAt: number | undefined, claimed = false;
  const errors: string[] = [];
  for (const a of answers) {
    if (a.status !== 'fulfilled') { errors.push('referee unreachable'); continue; }
    const v = a.value;
    if (v.ok && v.cosig && typeof v.cosig.signer === 'string') cosigs.set(v.cosig.signer, v.cosig);
    else {
      if (v.kind === 'claim') claimed = true;
      if (typeof v.eligibleAt === 'number') eligibleAt = Math.max(eligibleAt ?? 0, v.eligibleAt);
      if (v.error) errors.push(v.error);
    }
  }
  const outcome: OutcomeRecord = { statement: { network, sendHash: send.hash, kind: OUTCOME_RECALL }, cosigs: [...cosigs.values()] };
  if (cosigs.size === 0 || outcomeQuorumError(outcome, Math.max(now, ...outcome.cosigs.map(c => c.issuedAt)), ledger.checkpointPolicy)) {
    return { error: claimed ? 'the recipient already claimed it' : (errors[0] ?? 'no referee cosigned'), eligibleAt, claimed };
  }
  const r = ledger.createRecall(pub, send.hash, keys, outcome, now);
  return r.error ? { error: r.error } : { block: r.block };
}

/**
 * Has any referee committed this send to recall or pool? Asked only for a send
 * old enough to be recallable (one round trip, bounded by the claimer's own
 * inbound). A valid signed answer is enough to hold the claim back: a claim
 * on a voided send buys a credit pending forever.
 */
export async function refereesVoided(
  bases: readonly string[], network: string, sendHash: string, policy: Pick<CheckpointPolicy, 'cosigners'>,
  fetchFn: typeof fetch = (...a) => fetch(...a), timeoutMs = 5_000,
): Promise<boolean> {
  const answers = await fetchOutcomeAnswers(bases, network, sendHash, policy, fetchFn, timeoutMs);
  return answers.some(a => a.kind === 'recall' || a.kind === 'pool');
}

/**
 * Every referee's signed answer about one send (`GET /outcome`), verified:
 * designated signer, this send, signature over the rebuilt payload. One round
 * trip per base; an unreachable or lying relay contributes nothing.
 */
export async function fetchOutcomeAnswers(
  bases: readonly string[], network: string, sendHash: string, policy: Pick<CheckpointPolicy, 'cosigners'>,
  fetchFn: typeof fetch = (...a) => fetch(...a), timeoutMs = 5_000,
): Promise<OutcomeAnswer[]> {
  const answers = await Promise.allSettled(bases.map(async (base) => {
    const res = await fetchFn(`${base}/outcome?network=${encodeURIComponent(network)}&send=${encodeURIComponent(sendHash)}`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? res.json() : null;
  }));
  const out: OutcomeAnswer[] = [];
  for (const a of answers) {
    if (a.status === 'fulfilled' && outcomeAnswerValid(a.value, network, sendHash, policy.cosigners)) out.push(a.value);
  }
  return out;
}
