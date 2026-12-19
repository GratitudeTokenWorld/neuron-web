/**
 * Who may act on stored content — the decisions behind delete, replace and
 * custody claims, pure so they can be tested without a browser. Every rule
 * here fails CLOSED: unknown means no.
 */

import type { ClaimSet } from './claims';

/**
 * May THIS device act as this account's provider? ⚠ A missing deviceId on
 * either side means no. Two devices writing one chain fork it, and the account
 * freezes permanently; a recovered account stays inert until Serve rebinds it.
 */
export function servesFromThisDevice(
  provider: { deviceId?: string } | undefined,
  localDeviceId: string,
): boolean {
  if (!provider) return false;
  return !!localDeviceId && !!provider.deviceId && provider.deviceId === localDeviceId;
}

/**
 * A CID's provable owner, and the newest publish time that owner signed for it
 * as persisted with this node's record of the CID (withdrawal-clock.ts).
 */
export interface OwnerRecord { owner: string; publishedAt?: number }

/**
 * Who uploaded this CID, as far as THIS node can prove: the owner of a file we
 * track that lists it (primary or inner CID — `trackedOf` must resolve both,
 * or another key's claim recorded for an inner CID would outrank the owner),
 * else the claimants recorded at cache time (each from a request it signed —
 * never from a push; a capped set, claims.ts, DECISIONS.md D18). ⚠ Empty ⇒ no
 * one may delete or replace anything — fail closed. A valid signature by a
 * self-asserted `ownerPub` proves nothing (SCREENING.md §15).
 */
export async function provableOwnersOf(
  cid: string,
  trackedOf: (cid: string) => { ownerPub: string; publishedAt?: number } | undefined,
  claimsOf: (cid: string) => Promise<ClaimSet | null>,
): Promise<OwnerRecord[]> {
  const tracked = trackedOf(cid);
  if (tracked?.ownerPub) return [{ owner: tracked.ownerPub, publishedAt: tracked.publishedAt }];
  const set = await claimsOf(cid).catch(() => null);
  return (set?.claims ?? []).map(c => ({ owner: c.uploaderPub, publishedAt: c.publishedAt }));
}

/**
 * `claimedOwner`'s own record among a CID's provable owners, or why a
 * (signature-verified) request by it may not touch the CID.
 */
export function ownershipOf(
  owners: readonly OwnerRecord[],
  claimedOwner: string,
  unknownReason: string,
): { record: OwnerRecord; refusal?: undefined } | { record?: undefined; refusal: string } {
  const record = owners.find(o => o.owner === claimedOwner);
  if (record) return { record };
  return { refusal: owners.length > 0 ? 'not a claimant of this copy here' : unknownReason };
}

/**
 * Apply a verified delete request CID by CID: for each CID `ownerPub` is
 * proven to own here and that `staleReason` (the replay guard,
 * withdrawal-clock.ts) does not refuse, remove ONLY its claim (`release`) —
 * the bytes go when that was the last claim (D18): one claimant's delete never
 * removes another's copy. A root's cascade (its cache group / chunk index,
 * `cascadeOf`) is gated member by member the same way, whether or not the
 * root's bytes went — a blind cascade let one owner's delete, or a stale one,
 * remove a copy the per-CID check would have kept. `primaryOwned` gates the
 * bookkeeping: only a proven, fresh withdrawal of the FIRST cid may stop this
 * node tracking the file, or a stranger's delete — or a replayed one — would
 * stop the owner's own node repairing it.
 */
export async function applyDelete(
  cids: readonly string[],
  ownerPub: string,
  deps: {
    ownersOf: (cid: string) => Promise<readonly OwnerRecord[]>;
    /** Remove `owner`'s claim on this CID; true when its bytes go (no claim left). Absent: they always go. */
    release?: (cid: string, owner: string) => Promise<boolean>;
    /** Delete this one CID — never a cascade, which is expanded and gated here. */
    deleteHeld: (cid: string) => Promise<unknown>;
    /** The CIDs a root's delete reaches (SmokeStore.cascadeOf); none when absent. */
    cascadeOf?: (cid: string) => Promise<readonly string[]>;
    staleReason?: (cid: string, record: OwnerRecord) => string | undefined;
    /** CIDs never deleted, named or reached by a cascade — a replace's new content listing the same bytes. */
    keep?: (cid: string) => boolean;
  },
): Promise<{ deleted: number; deletedCids: string[]; releasedCids: string[]; primaryOwned: boolean }> {
  const deletedCids: string[] = [];
  const releasedCids: string[] = [];
  const seen = new Set<string>();
  const tryDelete = async (cid: string): Promise<boolean> => {
    if (seen.has(cid)) return false;
    seen.add(cid);
    if (deps.keep?.(cid)) return false;
    const own = ownershipOf(await deps.ownersOf(cid), ownerPub, 'owner unknown here — left for the archive withdrawal sweep');
    const refusal = own.refusal ?? deps.staleReason?.(cid, own.record!);
    if (refusal) {
      console.warn(`[StorageManager] Rejected delete for ${cid.slice(0, 16)}: ` + refusal);
      return false;
    }
    // Read before the root's own index files go with it.
    const reached = await deps.cascadeOf?.(cid) ?? [];
    const bytesGo = deps.release ? await deps.release(cid, ownerPub) : true;
    releasedCids.push(cid);
    if (bytesGo) {
      await deps.deleteHeld(cid);
      deletedCids.push(cid);
    } else {
      console.log(`[StorageManager] Delete for ${cid.slice(0, 16)}…: released ${ownerPub.slice(0, 12)}…'s claim; `
        + `the copy stays for its other claimant(s) (DECISIONS.md D18)`);
    }
    for (const member of reached) await tryDelete(member);
    return true;
  };
  let primaryOwned = false;
  for (const [i, cid] of cids.entries()) {
    if (await tryDelete(cid) && i === 0) primaryOwned = true;
  }
  return { deleted: deletedCids.length, deletedCids, releasedCids, primaryOwned };
}

/**
 * The local account that held the old content of a replace, if any: it must
 * serve from THIS device (fails closed on a missing deviceId) and be registered
 * with capacity.
 */
export function pickReplaceHolder(
  localPubs: Iterable<string>,
  servesHere: (pub: string) => boolean,
  capacityGBOf: (pub: string) => number | undefined,
): string | undefined {
  return Array.from(localPubs).find(pub => servesHere(pub) && (capacityGBOf(pub) ?? 0) > 0);
}
