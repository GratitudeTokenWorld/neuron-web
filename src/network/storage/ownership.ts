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
 * Who uploaded this CID, as far as THIS node can prove: the owner of a CID we
 * track, or the uploader recorded at cache time (from a request it signed).
 * ⚠ `undefined` ⇒ may not delete or replace anything — fail closed. A valid
 * signature by a self-asserted `ownerPub` proves nothing (SCREENING.md §15).
 */
export async function provableOwnerOf(
  cid: string,
  trackedOwnerOf: (cid: string) => string | undefined,
  cachedMetaOf: (cid: string) => Promise<{ uploaderPub?: string } | null>,
): Promise<string | undefined> {
  const tracked = trackedOwnerOf(cid);
  if (tracked) return tracked;
  const meta = await cachedMetaOf(cid).catch(() => null);
  return meta?.uploaderPub || undefined;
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
 * is proven to be `ownerPub`. `primaryOwned` gates the bookkeeping: only a
 * proven owner of the FIRST cid may stop this node tracking the file, or a
 * stranger's delete would stop the owner's own node repairing it.
 */
export async function applyDelete(
  cids: readonly string[],
  ownerPub: string,
  deps: { ownerOf: (cid: string) => Promise<string | undefined>; deleteBlock: (cid: string) => Promise<unknown> },
): Promise<{ deleted: number; primaryOwned: boolean }> {
  let deleted = 0;
  let primaryOwned = false;
  for (const [i, cid] of cids.entries()) {
    const owner = await deps.ownerOf(cid);
    const refusal = ownershipRefusal(owner, ownerPub, 'owner unknown here — left for the archive withdrawal sweep');
    if (refusal) {
      console.warn(`[StorageManager] Rejected delete for ${cid.slice(0, 16)}: ` + refusal);
      continue;
    }
    await deps.deleteBlock(cid);
    deleted++;
    if (i === 0) primaryOwned = true;
  }
  return { deleted, primaryOwned };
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
