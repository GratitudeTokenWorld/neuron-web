/**
 * Holder side of withdrawal: delete requests, delivered to this
 * holder by the owner (DECISIONS.md D8) — or a withdrawal learned from the
 * archives' tombstones when it was not listening. A valid
 * signature only proves who is ASKING; what they may touch is decided by
 * `provableOwnersOf` (ownership.ts), which fails closed — CID by CID — and a
 * valid signature never expires, so each withdrawal must also be newer than
 * the owner's own records this node acted on (withdrawal-clock.ts). A
 * withdrawal removes only its signer's claim; the bytes go with the last one
 * (claims.ts, DECISIONS.md D18).
 */

import type { EngineLedger } from '../../ledger/engine-ledger';
import type { SmokeStore } from '../smoke-store';
import { verifyStorageMsg } from '../storage-signing';
import { applyDelete, type OwnerRecord } from './ownership';
import { deletePayload, MAX_REQUEST_CIDS } from './payloads';
import { staleWithdrawal, type WithdrawalClock } from './withdrawal-clock';
import type { DeleteRequest } from './types';

export interface WithdrawalDeps {
  ledger: Pick<EngineLedger, 'network'>;
  store: Pick<SmokeStore, 'isStarted' | 'deleteHeld' | 'cascadeOf'>;
  /** The provable owners, each with the publish time persisted beside it (ownership.ts). */
  ownersOf: (cid: string) => Promise<readonly OwnerRecord[]>;
  /** Remove `owner`'s claim on `cid`; true when the bytes go with it (SmokeStore.releaseClaim; own uploads: always). */
  releaseClaim: (cid: string, owner: string) => Promise<boolean>;
  /** Stop tracking a CID `owner` withdrew at `at`, and drop its file record if that is an account of this device. */
  forgetOwned: (cid: string, owner: string, at: number) => void;
  /** The owner-signed records this node acted on — shared with the cache-request intake. */
  clock: Pick<WithdrawalClock, 'newest' | 'note' | 'forget'>;
  /** The publish time of `owner`'s request still taking `cid` in, if any (CacheIntake.takingInFor). */
  takingIn: (cid: string, owner: string) => number | undefined;
  broadcastLocalProviders: () => Promise<void>;
  emit: (event: string, ...args: unknown[]) => void;
}

/**
 * The CIDs a valid withdrawal must be remembered for: of those it NAMES, the ones it released, and
 * any that this node acted on a publish of for that owner signed
 * before it, or that a request of that owner's signed before it is still taking
 * in (cache-intake.ts re-checks the clock after each CID, and drops what that
 * request recorded). Only CIDs already known for that owner: a stranger's
 * delete cannot grow the clock. Not the blocks reached through a root: every request bears its root, which
 * answers for it, and the same content in a new file has the same blocks. This one's time may be far ahead.
 */
function withdrawnHere(named: readonly string[], released: readonly string[], owner: string, ts: number,
  deps: Pick<WithdrawalDeps, 'clock' | 'takingIn'>): string[] {
  const out = new Set(released.filter(c => named.includes(c)));
  for (const c of named) {
    const known = [deps.clock.newest(c, owner), deps.takingIn(c, owner)].filter((t): t is number => t !== undefined);
    if (known.length > 0 && Math.max(...known) < ts) out.add(c);
  }
  return [...out];
}

export async function handleDeleteRequest(req: DeleteRequest, deps: WithdrawalDeps): Promise<void> {
  if (!Array.isArray(req.cids) || req.cids.length > MAX_REQUEST_CIDS) return;
  if (!req.cids.every(c => typeof c === 'string' && c)) return;
  if (!req.ownerPub || !req.signature) return;

  const payload = deletePayload(deps.ledger.network, req.cids, req.ownerPub, req.timestamp);
  if (!verifyStorageMsg(req.signature, payload, req.ownerPub)) {
    console.warn('[StorageManager] Rejected delete request - invalid signature');
    return;
  }

  if (!deps.store.isStarted()) return;
  const { deleted: deletedCids } = await applyWithdrawal(req.cids, req.ownerPub, req.timestamp, deps);
  if (deletedCids.length > 0) {
    deps.emit('storage:deleted', { ownerPub: req.ownerPub, cids: deletedCids });
    deps.broadcastLocalProviders().catch(() => {});
  }
}

/**
 * Carry out `ownerPub`'s withdrawal of `cids`, signed at `timestamp` and already
 * verified — a gossip delete, or an archive tombstone (node/withdrawal-sweep.ts).
 * Returns the CIDs whose claim by `ownerPub` it removed, and of those the CIDs
 * whose bytes went with it (no claimant left).
 */
export async function applyWithdrawal(
  cids: readonly string[], ownerPub: string, timestamp: number,
  deps: Pick<WithdrawalDeps, 'store' | 'ownersOf' | 'releaseClaim' | 'clock' | 'takingIn' | 'forgetOwned'>,
): Promise<{ released: string[]; deleted: string[] }> {
  const { deletedCids, releasedCids, primaryOwned } = await applyDelete(cids, ownerPub, {
    ownersOf: deps.ownersOf,
    release: deps.releaseClaim,
    deleteHeld: cid => deps.store.deleteHeld(cid),
    cascadeOf: cid => deps.store.cascadeOf(cid, ownerPub),
    staleReason: (cid, record) => staleWithdrawal(deps.clock, cid, ownerPub, timestamp, record),
  });
  deps.clock.forget(releasedCids.filter(c => !cids.includes(c)), ownerPub);
  // Remembered, so this withdrawal cannot act twice, and a replayed older cache
  // request cannot bring the content back (cache-intake.ts).
  deps.clock.note(withdrawnHere(cids, releasedCids, ownerPub, timestamp, deps), ownerPub, timestamp, 'withdrawal');
  // Bookkeeping is gated on the same proof as the bytes — else a stranger's
  // delete stops the owner's own node tracking and repairing the file.
  if (primaryOwned) deps.forgetOwned(cids[0], ownerPub, timestamp);
  return { released: releasedCids, deleted: deletedCids };
}
