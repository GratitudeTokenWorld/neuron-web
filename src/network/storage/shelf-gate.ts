/**
 * Whom this device answers a shelf question (smoke/shelf.ts): the owner that signed it, for this address, now, with a file
 * here; and whether its claim was shown to be a person's (claims.ts). Undefined: nobody it answers.
 */

import { SHELF_ROOTS, shelfPayload, type ShelfQuestion } from '../smoke/shelf';
import { verifyStorageMsg } from '../storage-signing';
import { claimOf, type ClaimSet } from './claims';

/** How far the asker's clock may be off. A question read off the wire is good for no other address, so this only bounds a repeat. */
export const SHELF_CLOCK_MS = 60 * 60 * 1000;

export async function mayAskShelf(
  q: ShelfQuestion, here: { address: string | undefined; claims: (cid: string) => Promise<ClaimSet | null>; now?: number },
): Promise<'human' | 'key' | undefined> {
  const { sig, ...signed } = q;
  if (!here.address || q.to !== here.address || Math.abs((here.now ?? Date.now()) - q.ts) > SHELF_CLOCK_MS) return undefined;
  if (!verifyStorageMsg(sig, shelfPayload(signed), q.owner)) return undefined;
  for (const cid of q.blocks.slice(0, SHELF_ROOTS)) {
    const set = await here.claims(cid).catch(() => null);
    const claim = set && claimOf(set, q.owner);
    if (claim) return claim.attested ? 'human' : 'key';
  }
  return undefined;
}
