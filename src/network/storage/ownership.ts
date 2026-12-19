/**
 * Who may act on stored content — the decisions behind delete, replace and
 * custody claims, pure so they can be tested without a browser. Every rule
 * here fails CLOSED: unknown means no.
 */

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
 * else the uploader recorded at cache time (from a request it signed — never
 * from a push). ⚠ `undefined` ⇒ may not delete or replace anything — fail
 * closed. A valid signature by a self-asserted `ownerPub` proves nothing
 * (SCREENING.md §15).
 */
export async function provableOwnerOf(
  cid: string,
  trackedOf: (cid: string) => { ownerPub: string; publishedAt?: number } | undefined,
  cachedMetaOf: (cid: string) => Promise<{ uploaderPub?: string; publishedAt?: number } | null>,
): Promise<OwnerRecord | undefined> {
  const tracked = trackedOf(cid);
  if (tracked?.ownerPub) return { owner: tracked.ownerPub, publishedAt: tracked.publishedAt };
  const meta = await cachedMetaOf(cid).catch(() => null);
  return meta?.uploaderPub ? { owner: meta.uploaderPub, publishedAt: meta.publishedAt } : undefined;
}

/**
 * Why a (signature-verified) request by `claimedOwner` may not touch a CID
 * whose provable owner is `owner` — or `undefined` when it may.
 */
export function ownershipRefusal(
  owner: string | undefined,
  claimedOwner: string,
  unknownReason: string,
): string | undefined {
  if (owner === claimedOwner) return undefined;
  return owner ? 'ownerPub mismatch' : unknownReason;
}

/**
 * Apply a verified delete request CID by CID, deleting only those whose owner
 * is proven to be `ownerPub` and that `staleReason` (the replay guard,
 * withdrawal-clock.ts), given the proven owner's record, does not refuse.
 * A deleted root's cascade (its cache group / chunk index, `cascadeOf`) is
 * gated member by member the same way — a blind cascade let one owner's
 * delete, or a stale one, remove a copy the per-CID check would have kept.
 * `primaryOwned` gates the bookkeeping: only a proven, fresh delete of the
 * FIRST cid may stop this node tracking the file, or a stranger's delete — or a
 * replayed one — would stop the owner's own node repairing it.
 */
export async function applyDelete(
  cids: readonly string[],
  ownerPub: string,
  deps: {
    ownerOf: (cid: string) => Promise<OwnerRecord | undefined>;
    /** Delete this one CID — never a cascade, which is expanded and gated here. */
    deleteHeld: (cid: string) => Promise<unknown>;
    /** The CIDs a root's delete reaches (SmokeStore.cascadeOf); none when absent. */
    cascadeOf?: (cid: string) => Promise<readonly string[]>;
    staleReason?: (cid: string, record: OwnerRecord) => string | undefined;
    /** CIDs never deleted, named or reached by a cascade — a replace's new content listing the same bytes. */
    keep?: (cid: string) => boolean;
  },
): Promise<{ deleted: number; deletedCids: string[]; primaryOwned: boolean }> {
  const deletedCids: string[] = [];
  const seen = new Set<string>();
  const tryDelete = async (cid: string): Promise<boolean> => {
    if (seen.has(cid)) return false;
    seen.add(cid);
    if (deps.keep?.(cid)) return false;
    const record = await deps.ownerOf(cid);
    const refusal = ownershipRefusal(record?.owner, ownerPub, 'owner unknown here — left for the archive withdrawal sweep')
      ?? (record && deps.staleReason?.(cid, record));
    if (refusal) {
      console.warn(`[StorageManager] Rejected delete for ${cid.slice(0, 16)}: ` + refusal);
      return false;
    }
    // Read before the root's own index files go with it.
    const reached = await deps.cascadeOf?.(cid) ?? [];
    await deps.deleteHeld(cid);
    deletedCids.push(cid);
    for (const member of reached) await tryDelete(member);
    return true;
  };
  let primaryOwned = false;
  for (const [i, cid] of cids.entries()) {
    if (await tryDelete(cid) && i === 0) primaryOwned = true;
  }
  return { deleted: deletedCids.length, deletedCids, primaryOwned };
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
