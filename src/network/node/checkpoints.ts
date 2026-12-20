/**
 * The author side of chain retention step 2 (ARCHITECTURE §4.6): before this
 * device writes a send, it writes a checkpoint first when one is due, so the
 * recipient's light (G2) claim carries a short history and finds the send
 * covered (D19). Best effort: no cosigners, no checkpoint — the send is still
 * valid and holders still claim it; only the light claim waits.
 *
 * Written ONLY as the prelude to this device's own send, never on a timer: a
 * second automatic writer of one chain forks it (equivocation freezes it).
 */
import type { Block } from '../../engine/core/block';
import type { SignerKeys } from '../../ledger/engine/types';
import type { EngineLedger } from '../../ledger/engine-ledger';
import { MAX_PACKET_HISTORY } from '../../engine/core/counterparty-proof';
import {
  CHECKPOINT_SOFT_BLOCKS, checkpointFromHex, checkpointPeriodMs, decodeStatement, encodeStatement, lightBackingError, periodOf,
  type CheckpointStatement, type Cosignature,
} from '../../engine/core/checkpoint';
import { base64ToBytes, bytesToBase64 } from '../../engine/core/block-codec';

export { CHECKPOINT_SOFT_BLOCKS };

/**
 * Why a checkpoint is due before sending `amount` from `chain`'s head, or
 * undefined. Pure in the chain, the amount and the clock: (a) the head's period
 * is past the anchor's (the yearly checkpoint, by the account's own clock),
 * (b) the history a packet would carry is long, (c) the send would not be
 * covered by what the anchor vouched for (it spends credit received since).
 */
export function checkpointDue(
  chain: readonly Block[], amount: bigint, now: number, periodMs = checkpointPeriodMs(),
): 'period' | 'length' | 'backing' | undefined {
  if (chain.length === 0) return undefined;
  let a = chain.length - 1;
  while (a > 0 && chain[a]!.type !== 'checkpoint') a--;
  const anchor = chain[a]!;
  if (chain.length - 1 === a) return undefined;   // the head is the anchor: nothing to add
  const openTs = chain[0]!.timestamp;
  if (periodOf(now, openTs, periodMs) > periodOf(anchor.timestamp, openTs, periodMs)) return 'period';
  if (chain.length - a >= Math.min(CHECKPOINT_SOFT_BLOCKS, MAX_PACKET_HISTORY)) return 'length';
  let pending = 0n;
  if (anchor.type === 'checkpoint') {
    try { pending = checkpointFromHex(anchor.checkpoint).statement.pending; } catch { return 'backing'; }
  }
  // The send as it would be written (its storage charge aside: it only lowers the balance).
  const head = chain[chain.length - 1]!;
  const probe = { ...head, index: head.index + 1, type: 'send' as const, balance: head.balance - amount, storageCharge: undefined };
  return lightBackingError([...chain.slice(a), probe], pending) ? 'backing' : undefined;
}

/**
 * Ask every relay to cosign `pub`'s chain through its head; keep the largest
 * group of DISTINCT signers that answered the same statement — two relays that
 * replayed different evidence state different pending credit and do not combine.
 */
export async function fetchCosignatures(
  bases: readonly string[], pub: string, through: number, hash: string, network: string,
  fetchFn: typeof fetch = (...args) => fetch(...args), timeoutMs = 8_000,
): Promise<{ statement: CheckpointStatement; cosigs: Cosignature[] } | null> {
  const answers = await Promise.allSettled(bases.map(async (base) => {
    const res = await fetchFn(
      `${base}/checkpoint?network=${encodeURIComponent(network)}&pub=${encodeURIComponent(pub)}&through=${through}&hash=${encodeURIComponent(hash)}`,
      { signal: AbortSignal.timeout(timeoutMs) },
    );
    if (!res.ok) throw new Error(`checkpoint ${res.status}`);
    return (await res.json()) as { statement?: unknown; cosig?: Cosignature };
  }));
  const groups = new Map<string, { statement: CheckpointStatement; cosigs: Map<string, Cosignature> }>();
  for (const a of answers) {
    if (a.status !== 'fulfilled' || typeof a.value?.statement !== 'string' || !a.value.cosig) continue;
    try {
      const statement = decodeStatement(base64ToBytes(a.value.statement));
      const key = bytesToBase64(encodeStatement(statement));
      const g = groups.get(key) ?? { statement, cosigs: new Map() };
      const cs = a.value.cosig;
      if (typeof cs.signer === 'string' && !g.cosigs.has(cs.signer)) {
        g.cosigs.set(cs.signer, { signer: cs.signer, issuedAt: cs.issuedAt, expiresAt: cs.expiresAt, sig: cs.sig });
      }
      groups.set(key, g);
    } catch { /* malformed answer — another relay may do */ }
  }
  let best: { statement: CheckpointStatement; cosigs: Cosignature[] } | null = null;
  for (const g of groups.values()) {
    if (!best || g.cosigs.size > best.cosigs.length) best = { statement: g.statement, cosigs: [...g.cosigs.values()] };
  }
  return best;
}

/**
 * Write a checkpoint over `pub`'s head if one is due before sending `amount`,
 * and return it for the caller to submit first. Null when none is due or the
 * cosigners could not be gathered (the caller sends anyway).
 */
export async function checkpointBeforeSend(
  ledger: Pick<EngineLedger, 'getAccountChain' | 'network' | 'createCheckpoint' | 'checkpointCosignaturesError'>,
  bases: readonly string[], pub: string, keys: SignerKeys, amount: bigint, now = Date.now(),
  fetchFn?: typeof fetch,
): Promise<{ block?: Block; reason?: string; error?: string }> {
  const chain = ledger.getAccountChain(pub);
  const reason = checkpointDue(chain, amount, now);
  if (!reason) return {};
  const head = chain[chain.length - 1]!;
  const got = await fetchCosignatures(bases, pub, head.index, head.hash, ledger.network, fetchFn);
  if (!got) return { reason, error: 'no cosigner answered' };
  if (got.statement.balance !== head.balance) return { reason, error: 'cosigners state another balance' };
  const r = ledger.createCheckpoint(pub, keys, got.statement, got.cosigs, now);
  return r.error ? { reason, error: r.error } : { block: r.block, reason };
}
