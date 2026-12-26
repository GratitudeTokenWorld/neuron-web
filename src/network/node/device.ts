/**
 * Device-local hints a node reads about itself: a stable device id and a
 * region hint. Both are SELF-ASSERTED — they may inform placement, never
 * authorise anything.
 */

import { generateKeyPair, publicKeyFromPrivate, type KeyPair } from '../../engine/core/keys';
import { MAX_REGION_HINT_LENGTH } from '../../engine/content/presence';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';

/**
 * A stable per-device ID in localStorage (survives reloads, unlike the peerId).
 * ⚠ A HINT only — public and self-asserted, so it merges no failure domains
 * (storage/domains.ts): it keeps two holders naming it off one file, no more.
 */
export function getDeviceId(): string {
  try {
    let id = localStorage.getItem('neuronchain_device_id');
    if (!id) { id = crypto.randomUUID(); localStorage.setItem('neuronchain_device_id', id); }
    return id;
  } catch { return ''; }
}

/**
 * This device's backing key (engine/content/holder-proof.ts): it signs every
 * account that serves from here, so two of them count as one copy. Kept beside
 * the bytes it speaks for and never sent; whoever has it can only join this
 * device's group. Renewed every storage epoch, so one that leaked stops joining
 * this device's accounts a lease after the next renewal (S68); readers remember
 * the old one that long, so accounts that change over apart stay one copy.
 * Undefined without storage: no group is claimed.
 */
export function deviceGroupKey(): KeyPair | undefined {
  try {
    const priv = localStorage.getItem('neuronchain_device_group');
    const age = Date.now() - Number(localStorage.getItem('neuronchain_device_group_at') ?? NaN);
    if (priv && age >= 0 && age < STORAGE_EPOCH_MS) return { priv, pub: publicKeyFromPrivate(priv) };
    const key = generateKeyPair();
    localStorage.setItem('neuronchain_device_group', key.priv);
    localStorage.setItem('neuronchain_device_group_at', String(Date.now()));
    return key;
  } catch { return undefined; }
}

// Longest region hint we will put on the wire (rides the beacon's `countryCode`):
// the bound receivers enforce, one owner.
export { MAX_REGION_HINT_LENGTH };

/**
 * The bounds check behind getRegionHint, pure: a non-empty string of at most
 * MAX_REGION_HINT_LENGTH characters, or undefined. The value is local today,
 * but it leaves the device, so it is bounded like any outbound field.
 */
export function regionHintFrom(tz: unknown): string | undefined {
  return typeof tz === 'string' && tz.length > 0 && tz.length <= MAX_REGION_HINT_LENGTH ? tz : undefined;
}

/**
 * A self-reported region hint for replica diversity: the device's IANA time
 * zone (e.g. 'Europe/Bucharest'), read locally. It used to be a country code
 * from a third-party IP lookup, which sent every client's IP to that service at
 * startup. Rides the beacon's `countryCode` field; undefined when unavailable.
 */
export function getRegionHint(): string | undefined {
  try {
    return regionHintFrom(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch { return undefined; }
}
