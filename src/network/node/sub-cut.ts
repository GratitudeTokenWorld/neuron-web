/**
 * The main's side of D25 (engine/core/sub-cut.ts): ask every referee (the
 * checkpoint cosigners) to sign a cut of our sub-account at the head we hold,
 * gather the cosignatures, and write the `sub-revoke`. A referee that already
 * vouched for more of the sub's chain answers with that floor: the caller
 * catches up on the chain and asks again. A relay can only withhold.
 */
import type { Block } from '../../engine/core/block';
import type { SignerKeys } from '../../ledger/engine/types';
import type { EngineLedger } from '../../ledger/engine-ledger';
import { sign } from '../../engine/core/keys';
import type { Cosignature } from '../../engine/core/checkpoint';
import { subCutQuorumError, subCutRequestPayload, type SubCutRecord, type SubCutStatement } from '../../engine/core/sub-cut';

export interface RevokeAttempt { block?: Block; error?: string; /** A referee vouched for the sub through this index: cut no lower. */ floor?: number; /** A referee has not archived the cut block (404): show it the chain. */ missing?: boolean }

export async function revokeSub(
  ledger: Pick<EngineLedger, 'network' | 'checkpointPolicy' | 'getAccountHead' | 'subParentOf' | 'createSubRevoke'>,
  bases: readonly string[], main: string, sub: string, keys: SignerKeys, now = Date.now(),
  fetchFn: typeof fetch = (...a) => fetch(...a), timeoutMs = 8_000,
): Promise<RevokeAttempt> {
  const head = ledger.getAccountHead(sub);
  if (!head || ledger.subParentOf(sub) !== main) return { error: 'not a sub-account of this account (or its chain is not held here)' };
  const statement: SubCutStatement = { network: ledger.network, main, sub, cutIndex: head.index, cutHash: head.hash };
  const body = JSON.stringify({ ...statement, ts: now, sig: sign(subCutRequestPayload(statement, now), keys.priv) });
  const answers = await Promise.allSettled(bases.map(async (base) => {
    const res = await fetchFn(`${base}/sub-cut`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(timeoutMs),
    });
    const a = await res.json().catch(() => ({})) as { cosig?: Cosignature; error?: string; floor?: number };
    return { ...a, ok: res.ok, missing: res.status === 404 };
  }));
  const cosigs = new Map<string, Cosignature>();
  const errors: string[] = [];
  let floor: number | undefined;
  let missing = false;
  for (const a of answers) {
    if (a.status !== 'fulfilled') { errors.push('referee unreachable'); continue; }
    if (a.value.ok && typeof a.value.cosig?.signer === 'string') cosigs.set(a.value.cosig.signer, a.value.cosig);
    else {
      if (Number.isSafeInteger(a.value.floor)) floor = Math.max(floor ?? 0, a.value.floor!);
      missing ||= a.value.missing;
      errors.push(a.value.error ?? 'a referee refused');
    }
  }
  const record: SubCutRecord = { statement, cosigs: [...cosigs.values()] };
  if (cosigs.size === 0 || subCutQuorumError(record, Math.max(now, ...record.cosigs.map(c => c.issuedAt)), ledger.checkpointPolicy)) {
    return { error: errors[0] ?? 'not enough referees cosigned', ...(floor !== undefined ? { floor } : {}), ...(missing ? { missing } : {}) };
  }
  return ledger.createSubRevoke(main, keys, record, now);
}
