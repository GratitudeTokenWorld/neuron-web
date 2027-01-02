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
import { anchorCustody, MAX_PACKET_HISTORY } from '../../engine/core/counterparty-proof';
import { heldTokens, lightCustodyError } from '../../engine/core/nft';
import {
  CHECKPOINT_SOFT_BLOCKS, checkpointAskPayload, checkpointFromHex, checkpointPeriodMs, decodeStatement, encodeStatement, lightBackingError, periodOf,
  type CheckpointStatement, type Cosignature,
} from '../../engine/core/checkpoint';
import { base64ToBytes, bytesToBase64 } from '../../engine/core/block-codec';
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js';
import { sign } from '../../engine/core/keys';
import { dayOf } from '../../engine/content/checker-draw';
import { lockPlan, storageLockOf, whenFree, type LockWish } from '../../engine/core/storage-lock';
import { COLLECT_PERIODS, payPeriodOf } from '../../engine/content/escrow';
import type { ReadyPay } from '../../engine/content/day-pay';
import { kv } from '../kv';

export { CHECKPOINT_SOFT_BLOCKS };

/** Names this device to the relays: they answer one of an account at a time (relay/unseen-locks.ts). Kept, or a page loaded again would wait for itself. */
const thisDevice = (() => {
  let id: string | undefined;
  return (): string => {
    if (id) return id;
    const KEY = 'neuronchain_checkpoint_device';
    try { id = kv().get(KEY) ?? undefined; } catch { /* no storage: a name for this run */ }
    if (!id || !/^[0-9a-f]{16}$/.test(id)) {
      id = bytesToHex(randomBytes(8));
      try { kv().set(KEY, id); } catch { /* as above */ }
    }
    return id;
  };
})();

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
  // The send as it would be written.
  const head = chain[chain.length - 1]!;
  const probe = { ...head, index: head.index + 1, type: 'send' as const, balance: head.balance - amount, storageCharge: undefined };
  return lightBackingError([...chain.slice(a), probe], pending) ? 'backing' : undefined;
}

/**
 * Would a light (G2) claim of `tokenId`, sent from `chain`'s head, find the
 * sender's custody shown (D24)? Not when it was received since the last
 * checkpoint: only the cosigners can vouch that transfer was real.
 */
export function custodyIsShown(chain: readonly Block[], tokenId: string): boolean {
  let a = chain.length - 1;
  while (a > 0 && chain[a]!.type !== 'checkpoint') a--;
  const anchor = chain[a], head = chain[chain.length - 1];
  if (!anchor || !head) return false;
  const statement = anchor.type === 'checkpoint' ? checkpointFromHex(anchor.checkpoint).statement : undefined;
  const probe = { ...head, index: head.index + 1, type: 'nft-send' as const, tokenId };
  return lightCustodyError([...chain.slice(a), probe], statement, statement && anchorCustody(chain, anchor, tokenId)) === undefined;
}

/**
 * Ask every relay to cosign `pub`'s chain through its head; keep the largest
 * group of DISTINCT signers that answered the same statement — two relays that
 * replayed different evidence state different pending credit and do not combine. `wish`: what the storage lock should be (storage-lock.ts).
 */
export async function fetchCosignatures(
  bases: readonly string[], keys: SignerKeys, through: number, hash: string, network: string,
  fetchFn: typeof fetch = (...args) => fetch(...args), timeoutMs = 8_000, wish?: LockWish, onRefused?: (status: number) => void,
): Promise<{ statement: CheckpointStatement; cosigs: Cosignature[] } | null> {
  const ask = { network, pub: keys.pub, through, hash, ...wish, from: thisDevice(), ts: Date.now() };
  const body = JSON.stringify({ ...ask, ...(wish ? { locked: String(wish.locked) } : {}), sig: sign(checkpointAskPayload(ask), keys.priv) });
  const answers = await Promise.allSettled(bases.map(async (base) => {
    const res = await fetchFn(`${base}/checkpoint`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) { onRefused?.(res.status); throw new Error(`checkpoint ${res.status}`); }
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

/** Longer than a relay keeps its last view of the chains (relay/checkpoints.ts → REBUILD_MIN_MS). */
export const COSIGNER_CATCH_UP_MS = 5_500;

/**
 * Money spent the moment it came: the relays have not read our receive yet, and without the checkpoint the recipient would hold
 * the payment as pending. So it is tried again, twice at most; for any other reason the payment goes without one at once.
 */
export async function untilSeen<T extends { r: { behind?: boolean; reason?: string } }>(
  write: () => Promise<T | undefined>, wait: () => Promise<unknown> = () => new Promise(done => setTimeout(done, COSIGNER_CATCH_UP_MS)),
): Promise<T | undefined> {
  let written = await write();
  for (let again = 0; again < 2 && written?.r.behind && written.r.reason === 'backing'; again++) { await wait(); written = await write(); }
  return written;
}

type CheckpointLedger = Pick<EngineLedger, 'getAccountChain' | 'getAccountBalance' | 'network' | 'createCheckpoint' | 'checkpointCosignaturesError' | 'freeBytesOf'>;

/**
 * Write a checkpoint over `pub`'s head if one is due before sending `amount`,
 * and return it for the caller to submit first; `error` when one is due and
 * the cosigners could not be gathered. A payment goes anyway (it can still be
 * recalled); an NFT transfer (`tokenId`, reason 'custody') must not: nobody
 * without both chains could ever claim it, and nothing takes it back.
 */
export async function checkpointBeforeSend(
  ledger: CheckpointLedger, bases: readonly string[], pub: string, keys: SignerKeys, amount: bigint, now = Date.now(),
  fetchFn?: typeof fetch, tokenId?: string, pay?: () => Promise<ReadyPay | undefined>,
): Promise<{ block?: Block; reason?: string; error?: string; behind?: boolean }> {
  const chain = ledger.getAccountChain(pub);
  const custody = tokenId !== undefined && chain.length > 0 && !custodyIsShown(chain, tokenId);
  // Pay comes in with a checkpoint: asked for only when the send needs it.
  const balance = BigInt(ledger.getAccountBalance(pub)), ready = chain.length > 0 && balance < amount ? await pay?.() : undefined;
  const reason = custody ? 'custody' : ready && balance + ready.amount >= amount ? 'pay' : checkpointDue(chain, amount, now);
  if (!reason) return {};
  // A checkpoint written anyway also keeps the storage lock filled, from what the send leaves.
  return { reason, ...await write(ledger, bases, keys, lockPlanOf(ledger, pub, now, amount - (ready?.amount ?? 0n))?.wish, now, fetchFn, tokenId === undefined || !custody ? undefined : tokenId) };
}

/** What `pub`'s next checkpoint should do about its storage lock (storage-lock.ts); undefined: nothing. */
export function lockPlanOf(
  ledger: Pick<EngineLedger, 'getAccountChain' | 'getAccountBalance' | 'freeBytesOf'>, pub: string, now = Date.now(), keep = 0n, mine = true,
): ReturnType<typeof lockPlan> {
  const s = storageLockOf(ledger.getAccountChain(pub));
  return s && lockPlan(whenFree(s, ledger.freeBytesOf(pub, true)), dayOf(now), BigInt(ledger.getAccountBalance(pub)) - keep, mine);
}

/** Less than this is not worth a block: it comes in with the next one, or expires. ASSUMED; a tenth of a gigabyte kept for a month. */
export const MIN_COLLECT_MILLI = 100n;

/**
 * The checkpoint that pays for what `pub` stores, when that is worth a block of its own: it stores more than is reserved, or the lock runs low. Or that collects
 * pay about to expire: two periods before, one for a device that did not write the account's last commit. Any other checkpoint collects as well.
 */
export async function checkpointForStorage(
  ledger: CheckpointLedger, bases: readonly string[], pub: string, keys: SignerKeys, now = Date.now(), fetchFn?: typeof fetch, mine = true,
  pay?: () => Promise<ReadyPay | undefined>,
): Promise<{ block?: Block; reason?: string; error?: string }> {
  const ready = await pay?.(), plan = lockPlanOf(ledger, pub, now, -(ready?.amount ?? 0n), mine);
  const expiring = ready && ready.amount >= MIN_COLLECT_MILLI && payPeriodOf(dayOf(now)) - ready.oldest >= COLLECT_PERIODS - (mine ? 2 : 1);
  return plan?.due || expiring ? { reason: plan?.due ? 'storage' : 'pay', ...await write(ledger, bases, keys, plan?.wish, now, fetchFn) } : {};
}

async function write(
  ledger: CheckpointLedger, bases: readonly string[], keys: SignerKeys, wish: LockWish | undefined, now: number, fetchFn?: typeof fetch, tokenId?: string,
): Promise<{ block?: Block; error?: string; behind?: boolean }> {
  const chain = ledger.getAccountChain(keys.pub), head = chain[chain.length - 1]!;
  // 404: that relay has not read our last block yet, which a few seconds mend (relay/checkpoints.ts → REBUILD_MIN_MS).
  let behind = false;
  const got = await fetchCosignatures(bases, keys, head.index, head.hash, ledger.network, fetchFn, undefined, wish, s => { behind ||= s === 404; });
  if (!got) return { error: 'no cosigner answered', behind };
  const s = got.statement;
  if (s.balance !== head.balance) return { error: 'cosigners state another balance' };
  // What it moves is ours to say: no relay may lock, or take out of the lock, what was not asked for.
  if (wish ? s.locked !== wish.locked || s.reserved !== wish.reserved : s.locked !== s.left) return { error: 'cosigners state another lock' };
  // A checkpoint that still lists the token's receive as pending would change nothing for this transfer.
  if (tokenId !== undefined && !heldTokens(chain, head.index, s.pendingReceives).includes(tokenId)) {
    return { error: 'the cosigners have not seen this token\'s transfer to us yet' };
  }
  const r = ledger.createCheckpoint(keys.pub, keys, s, got.cosigs, now);
  return r.error ? { error: r.error, behind } : { block: r.block };
}
