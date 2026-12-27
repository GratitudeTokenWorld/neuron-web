/**
 * A holder's own word that it is paused (DECISIONS.md D33.3): its download limit is used up, so it serves what is on
 * its disk and takes in nothing new. Self-declared, so it may only cost the one who says it: it keeps the holder out of
 * new placements and, once paused longer than a lease, out of the count. Nothing is granted on it.
 *
 * Carried as one more entry in the backings list the provider signs beside its beacon (holder-proof.ts), not as a new
 * field: the relays and browsers already running keep and serve that list exactly as signed, and drop any field they
 * do not know (relay/presence.ts → wellFormed), while a new field inside the v1 bytes would fail their signature check.
 * The entry names a group key nobody holds and a "signature" that is a number, so it never proves a group to them or
 * to us (provenGroups); a stranger cannot add it, move it to another beacon, or take one entry out of the list.
 */

import { hashHex, utf8ToBytes } from '../core/hash.js';
import { signedBackings, type Backing } from './holder-proof.js';
import type { SignedPresence } from './presence.js';

/** In the shape of a compressed key, as the deployed relays require of every entry (`signedBackings`); no key's. */
export const PAUSE_GROUP = '02' + hashHex(utf8ToBytes('neuron/presence-paused/v1'));

/** The entry a paused holder signs into its backings: `since`, on its own clock, in the slot a signature takes. */
export function pauseEntry(since: number): Backing {
  if (!Number.isSafeInteger(since) || since < 0) throw new Error('pause: since must be a whole number of ms, not negative');
  return { group: PAUSE_GROUP, sig: since.toString(16).padStart(128, '0') };
}

export const isPauseEntry = (b: Backing): boolean => b.group === PAUSE_GROUP;

/**
 * When the provider says it paused, on its own clock — only when it signed that beside this very beacon (network
 * included), and not after the beacon itself; undefined otherwise.
 */
export function pausedSinceOf(env: SignedPresence, network: string): number | undefined {
  if (!Array.isArray(env.backings) || !env.backings.some(b => b?.group === PAUSE_GROUP)) return undefined;
  const entries = signedBackings(env, network).filter(isPauseEntry);
  if (entries.length !== 1) return undefined;
  const since = parseInt(entries[0]!.sig, 16);
  return Number.isSafeInteger(since) && since <= env.beacon.ts ? since : undefined;
}

/**
 * - `serving`: counted and placed as before;
 * - `paused`: not offered new copies, still counted;
 * - `lapsed`: paused longer than `leaseMs` — not counted either, so repair replaces it; kept as a holder, so it counts
 *   again when it resumes, without the bytes being sent again.
 * The pause is measured between two times the HOLDER signed (beacon minus start), never against the reader's clock (T3).
 */
export type PauseStanding = 'serving' | 'paused' | 'lapsed';

export function pauseStanding(beaconTs: number, since: number | undefined, leaseMs: number): PauseStanding {
  if (since === undefined) return 'serving';
  return beaconTs - since > leaseMs ? 'lapsed' : 'paused';
}
